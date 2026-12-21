import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claudeAccount, ClaudeCache } from "./claude.ts";
import { applies, blockingWindow, claudeDiagnostics, fields, futureReset, quotaErrorReset, quotaHeaderReset, RESET_BUFFER_MS } from "./reports.ts";

const CLAUDE = "pi-claude-cli";
const STATUS = "quota-pause";
const TICK_MS = 30_000;

type Recovery = { entryId: string; provider: string; model: string; due: number };
type Dependencies = {
	cache: Pick<ClaudeCache, "read" | "refresh" | "record">;
	getAccount: typeof claudeAccount;
	now: () => number;
	sleep: (ms: number, signal: AbortSignal) => Promise<unknown>;
	buffer: number;
};

function date(time: number): string {
	return new Date(time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

export function registerQuotaPause(pi: ExtensionAPI, overrides: Partial<Dependencies> = {}): void {
	const deps: Dependencies = {
		cache: new ClaudeCache(join(getAgentDir(), "quota-pause-cache")),
		getAccount: claudeAccount,
		now: Date.now,
		sleep: (ms, signal) => sleep(ms, undefined, { signal }),
		buffer: RESET_BUFFER_MS,
		...overrides,
	};
	const session = new AbortController();
	let control = new AbortController();
	let accountKeyForTurn: string | undefined;
	let headerReset: number | undefined;
	let streamReset: { provider: string; model: string; reset: number } | undefined;
	let failed: Recovery | undefined;
	let pending: Recovery | undefined;
	let retried = false;

	function signalFor(ctx: ExtensionContext): AbortSignal {
		const active = ctx.signal;
		return active ? AbortSignal.any([active, session.signal]) : session.signal;
	}

	async function wait(ctx: ExtensionContext, why: string, due: number, signal: AbortSignal): Promise<void> {
		if (due <= deps.now() || signal.aborted) return;
		if (ctx.hasUI) ctx.ui.setStatus(STATUS, `Quota pause: ${why} · until ${date(due)} · Esc aborts turn`);
		try {
			while (!signal.aborted && due > deps.now()) {
				await deps.sleep(Math.min(TICK_MS, due - deps.now()), signal);
			}
		} finally {
			if (ctx.hasUI && !session.signal.aborted) ctx.ui.setStatus(STATUS, undefined);
		}
	}

	pi.on("session_shutdown", () => session.abort());
	pi.on("agent_settled", () => {
		pending = undefined;
		failed = undefined;
		retried = false;
	});
	pi.on("turn_start", () => {
		accountKeyForTurn = undefined;
		headerReset = undefined;
		streamReset = undefined;
		failed = undefined;
	});

	// This hook runs before both native requests and the Claude CLI stream, including turns after tools.
	pi.on("context", async (_event, ctx) => {
		const model = ctx.model;
		const retry = pending;
		pending = undefined;
		if (!model || control.signal.aborted) return;
		const signal = AbortSignal.any([signalFor(ctx), control.signal]);
		let freshAfter = 0;
		try {
			if (retry?.provider === model.provider && retry.model === model.id) {
				await wait(ctx, `${model.provider} limit reached`, retry.due, signal);
				freshAfter = retry.due;
			}
			if (signal.aborted || model.provider !== CLAUDE) return;
			let account = await deps.getAccount(ctx);
			if (!account || signal.aborted) return;
			accountKeyForTurn = account.cacheKey;

			let windows = deps.cache.read(account)?.windows ?? [];
			let held = blockingWindow(windows, model.id, deps.now(), deps.buffer);
			if (!held) {
				({ windows } = await deps.cache.refresh(account, signal, freshAfter));
				held = blockingWindow(windows, model.id, deps.now(), deps.buffer);
			}
			while (held && !signal.aborted) {
				const due = held.reset + deps.buffer;
				await wait(ctx, `${held.name.replaceAll("_", " ")} ${held.used}% used`, due, signal);
				if (signal.aborted) return;
				account = await deps.getAccount(ctx);
				if (!account || signal.aborted) return;
				accountKeyForTurn = account.cacheKey;
				({ windows } = await deps.cache.refresh(account, signal, due));
				held = blockingWindow(windows, model.id, deps.now(), deps.buffer);
			}
		} catch {
			// Cancellation already reached Pi through ctx.signal. Other lookup failures fail open.
		}
	});

	pi.on("after_provider_response", (event) => {
		headerReset = event.status === 429 ? quotaHeaderReset(event.headers, deps.now()) : undefined;
	});
	pi.on("provider_stream_event", (event) => {
		const reset = quotaErrorReset(event.data, deps.now());
		if (reset !== undefined) streamReset = { provider: event.provider, model: event.model, reset };
	});

	pi.on("turn_end", async (event, ctx) => {
		const message = event.message;
		const selected = ctx.model;
		if (control.signal.aborted || !selected || message.role !== "assistant") return;
		const now = deps.now();
		const diagnostic = message.provider === CLAUDE
			? message.diagnostics?.find((item) => item.type === "pi-claude-cli.rate-limit")
			: undefined;
		const details = fields(diagnostic?.details);
		if (diagnostic && accountKeyForTurn) {
			const windows = claudeDiagnostics(details);
			if (windows.length > 0) {
				const account = await deps.getAccount(ctx);
				if (account?.cacheKey === accountKeyForTurn) deps.cache.record(account, windows, diagnostic.timestamp);
			}
		}
		if (event.outcome === "completed") retried = false;
		if (event.outcome !== "error" || retried || event.toolResults.length > 0) return;

		const explicit = quotaErrorReset(message.errorMessage, now);
		const rejectedWindow = typeof details?.rateLimitType === "string" ? details[`${details.rateLimitType}_resetsAt`] : undefined;
		const claudeReset = details?.status === "rejected" ? futureReset(details.resetsAt ?? rejectedWindow, now) : undefined;
		const stream = streamReset?.provider === message.provider && streamReset.model === message.model ? streamReset.reset : undefined;
		const reset = Math.max(headerReset ?? 0, stream ?? 0, explicit ?? 0, claudeReset ?? 0);
		if (reset <= now) return;
		failed = { entryId: event.messageEntryId, provider: selected.provider, model: selected.id, due: reset + deps.buffer };
	});

	pi.on("agent_before_settle", (event, ctx) => {
		const retry = failed;
		failed = undefined;
		if (control.signal.aborted || !retry || event.outcome !== "error" || event.continue || event.context.pendingMessages.length > 0) return;
		if (retry.provider !== ctx.model?.provider || retry.model !== ctx.model.id) return;
		const tail = event.context.contextEntries.findLast((entry) => entry.messages.some((msg) => {
			return msg.role !== "system" && !(msg.role === "bashExecution" && msg.excludeFromContext);
		}));
		if (tail?.sourceEntry.id !== retry.entryId) return;
		const previous = event.context.llmMessages.filter((msg) => msg.role !== "system").at(-2);
		if (!previous || previous.role === "assistant") return;
		retried = true;
		pending = retry;
		return {
			// Keep the failed response in the transcript. Omit only that response from the retry's context.
			entries: [...event.entries, { type: "context_edit", targetId: retry.entryId, replacement: null }],
			continue: true,
		};
	});

	pi.registerCommand("quota-pause", {
		description: "Show quota readings or turn automatic pause on/off for this session",
		async handler(args, ctx) {
			const action = args.trim();
			if (action === "off" || action === "on") {
				if (action === "off") {
					control.abort();
					pending = undefined;
					failed = undefined;
				} else if (control.signal.aborted) {
					control = new AbortController();
				}
				ctx.ui.notify(`Quota pause is ${action} for this session.`, "info");
				return;
			}
			if (action) {
				ctx.ui.notify("Usage: /quota-pause [on|off]", "warning");
				return;
			}
			const model = ctx.model;
			if (model?.provider !== CLAUDE) {
				ctx.ui.notify("No percentage lookup for this provider. A quota error with a reset time can still be retried.", "info");
				return;
			}
			const account = await deps.getAccount(ctx);
			if (!account) {
				ctx.ui.notify("Claude Code usage is unavailable. No compatible local login was found.", "warning");
				return;
			}
			const reading = await deps.cache.refresh(account, signalFor(ctx));
			const windows = reading.windows.filter((window) => applies(window, model.id));
			const lines = windows.map((window) => `${window.name.replaceAll("_", " ")}: ${window.used}% used, resets ${date(window.reset)}`);
			if (reading.error) lines.unshift(`${reading.error}${lines.length ? " (showing last known readings)" : ""}`);
			ctx.ui.notify(lines.join("\n") || "No Claude Code quota windows reported.", reading.error ? "warning" : "info");
		},
	});
}

export default function quotaPause(pi: ExtensionAPI): void {
	if (process.env.PI_QUOTA_PAUSE !== "0") registerQuotaPause(pi);
}
