/**
 * later: send a prompt to this session at a scheduled time.
 *
 *   /later 30m Run the full test suite    in 30 minutes
 *   /later 14:30 /review src              today at 14:30, or tomorrow if that has passed
 *   /later today 14:30 /review src        today at 14:30, or an error if that has passed
 *   /later tomorrow 09:00 Check the CI    tomorrow at 09:00
 *   /later 2h                             asks for the prompt in an editor
 *   /later                                asks for the time, then the prompt
 *   /later list | /later cancel
 *
 * A session has at most one pending schedule, shown in the footer:
 *
 *   ⏰ 16:42 · in 1h 58m · Run the full test suite…
 *
 * The model can schedule too, with the schedule_prompt tool. It cannot replace a schedule
 * you made, must wait at least a minute, and may chain at most MAX_AGENT_CHAIN schedules
 * without input from you.
 *
 * A 30-second tick compares the wall clock to the due time, so a schedule still fires
 * after the machine wakes from suspend. A due prompt waits until Pi is idle, then is sent
 * as a user message; your own prompts expand slash commands and skills, the model's are
 * sent as plain text. If sending fails, Pi says so; the prompt is not retried.
 *
 * Schedules live in session entries, so they survive /reload and resume. Pi writes no
 * session file until the session has a message, so a schedule made before that is lost
 * if Pi closes; /later warns about this. A schedule belongs to the session that made it:
 * /fork and /clone copy the entry, but the prompt stays with the original session. A
 * schedule that fell due while the session was closed is not sent on its own: Pi asks
 * whether to send it now or drop it.
 */

import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TICK_MS = 30_000;
const MIN_AGENT_DELAY_MS = 60_000;
const MAX_AGENT_CHAIN = 5;

const STATUS_KEY = "later";
const ENTRY_TYPE = "later";
const USAGE = "Usage: /later <30m | 1h30m | 14:30 | today 14:30 | tomorrow 09:00> [prompt], /later list, /later cancel";
const UNSAVED =
	"This session is not saved yet, so the prompt is lost if Pi is closed or the session is left before it fires.";

type Author = "user" | "agent";
type Schedule = { id: string; due: number; prompt: string; author: Author };

/**
 * Persisted under ENTRY_TYPE. `chain` on a schedule is the agent chain after it was made;
 * `session` is the id of the session that made it.
 */
type LaterEntry =
	| ({ kind: "schedule"; chain: number; session: string } & Schedule)
	| { kind: "cancel" | "fire" | "drop"; id: string }
	| { kind: "chain"; chain: number };

/** A failure carries a `reason` when the input was understood but cannot be scheduled. */
export type When =
	| { ok: true; due: number; rest: string; kind: "duration" | "clock" }
	| { ok: false; reason?: string };

/**
 * Reads `30m`, `1h30m`, `1d`, `14:30`, `today 14:30` or `tomorrow 09:00` from the start of the
 * input. A bare clock time that has passed rolls to tomorrow; with `today` it fails instead.
 */
export function parseWhen(input: string, now: number): When {
	const text = input.trimStart();
	const clock = /^(?:(today|tomorrow)\s+)?(\d{1,2}):(\d{2})(?=\s|$)/i.exec(text);
	if (clock) {
		const hours = Number(clock[2]);
		const minutes = Number(clock[3]);
		if (hours > 23 || minutes > 59) return { ok: false };
		// Pick the day before the time, so a time missing today (a daylight-saving gap) is
		// not shifted by an hour before rolling over to tomorrow.
		const today = new Date(now);
		const on = (offset: number) =>
			new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, hours, minutes).getTime();
		const day = clock[1]?.toLowerCase();
		let due = on(day === "tomorrow" ? 1 : 0);
		if (due <= now) {
			if (day === "today") return { ok: false, reason: `${clock[2]}:${clock[3]} has already passed today.` };
			if (!day) due = on(1);
		}
		if (!isValidTime(due)) return { ok: false };
		return { ok: true, due, rest: text.slice(clock[0].length).trim(), kind: "clock" };
	}
	const duration = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?=\s|$)/i.exec(text);
	if (duration && duration[0]) {
		const [, d = "0", h = "0", m = "0"] = duration;
		const ms = ((Number(d) * 24 + Number(h)) * 60 + Number(m)) * 60_000;
		const due = now + ms;
		if (ms > 0 && isValidTime(due)) return { ok: true, due, rest: text.slice(duration[0].length).trim(), kind: "duration" };
	}
	return { ok: false };
}

const isValidTime = (ms: number) => Number.isFinite(new Date(ms).getTime());

/** 16:42 today, otherwise (or always with `withDate`) Tue, Nov 24 16:42. Always 24-hour. */
export function formatDue(due: number, now: number, withDate = false): string {
	const d = new Date(due);
	const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
	if (!withDate && d.toDateString() === new Date(now).toDateString()) return time;
	return `${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} ${time}`;
}

/** 45m, 1h 58m, 2d 3h; minutes round up so a schedule never reads as due early. */
export function formatSpan(ms: number): string {
	const m = Math.ceil(Math.max(0, ms) / 60_000);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
	return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}

export function preview(prompt: string, max = 24): string {
	const flat = prompt.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

type BranchEntry = { type?: string; customType?: string; data?: unknown };

const isChain = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

/**
 * The pending schedule and agent chain at the end of the branch. A schedule made by another
 * session (copied by /fork or /clone) is not pending here; it is returned as `elsewhere`.
 */
export function rebuild(
	entries: readonly BranchEntry[],
	sessionId: string,
): { pending?: Schedule; elsewhere?: Schedule; chain: number } {
	let pending: Schedule | undefined;
	let elsewhere: Schedule | undefined;
	let chain = 0;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE || !entry.data) continue;
		const data = entry.data as Record<string, unknown>;
		if (data.kind === "schedule") {
			const { id, due, prompt, author } = data;
			if (typeof id !== "string" || typeof prompt !== "string" || typeof due !== "number" || !isValidTime(due))
				continue;
			if (author !== "user" && author !== "agent") continue;
			const s: Schedule = { id, due, prompt, author };
			pending = data.session === sessionId ? s : undefined;
			elsewhere = data.session === sessionId ? undefined : s;
			if (isChain(data.chain)) chain = data.chain;
		} else if (data.kind === "chain") {
			if (isChain(data.chain)) chain = data.chain;
		} else if (data.kind === "cancel" || data.kind === "fire" || data.kind === "drop") {
			if (pending?.id === data.id) pending = undefined;
			if (elsewhere?.id === data.id) elsewhere = undefined;
		}
	}
	return { pending, elsewhere, chain };
}

export default function later(pi: ExtensionAPI) {
	let pending: Schedule | undefined;
	let chain = 0;
	let current: ExtensionContext | undefined;
	let sessionId = "";
	// Bumped whenever the session starts, stops or changes branch, so an answer to a dialog
	// opened before that is ignored.
	let generation = 0;
	// The overdue schedule Pi is asking about; the tick must not send it meanwhile.
	let held: string | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;

	const record = (data: LaterEntry) => pi.appendEntry(ENTRY_TYPE, data);

	/** Notifies, ignoring a failure: the usual cause is a replaced session. */
	const report = (ctx: ExtensionContext | undefined, message: string) => {
		try {
			ctx?.ui.notify(message, "error");
		} catch {
			// Nothing left to tell.
		}
	};
	const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

	/** True while the session file is not on disk, so a schedule would not survive closing Pi. */
	const unsaved = (ctx: ExtensionContext) => {
		const file = ctx.sessionManager.getSessionFile();
		return !file || !existsSync(file);
	};

	const render = () => {
		if (!current) return;
		try {
			const t = current.ui.theme;
			const now = Date.now();
			const text = pending
				? `${t.fg("accent", "⏰")} ${t.fg("dim", `${formatDue(pending.due, now)} · ${pending.due > now ? `in ${formatSpan(pending.due - now)}` : "due"} · ${preview(pending.prompt)}`)}`
				: undefined;
			current.ui.setStatus(STATUS_KEY, text);
		} catch {
			// The session was replaced between ticks; session_shutdown cleans up.
		}
	};

	/** Persists first, so a failed append leaves nothing live in memory. */
	const schedule = (s: Schedule, nextChain: number) => {
		record({ kind: "schedule", ...s, chain: nextChain, session: sessionId });
		pending = s;
		chain = nextChain;
		render();
	};

	const desktopNotify = (body: string) => {
		try {
			pi.exec("notify-send", ["-a", "pi", "pi: scheduled prompt sent", body]).catch(() => {});
		} catch {
			// notify-send is optional.
		}
	};

	/** Sends the pending schedule if it is due and Pi is idle. */
	const fire = (ctx: ExtensionContext) => {
		const s = pending;
		if (!s || s.id === held || s.due > Date.now() || !ctx.isIdle()) return;
		// Record and clear first, so a failure below can never send it twice.
		record({ kind: "fire", id: s.id });
		pending = undefined;
		render();
		try {
			pi.sendUserMessage(s.prompt, s.author === "user" ? { expandPromptTemplates: true } : undefined);
		} catch (error) {
			ctx.ui.notify(`The scheduled prompt was not sent (${errorText(error)}): ${preview(s.prompt, 60)}`, "error");
			return;
		}
		ctx.ui.notify(`Sent scheduled prompt: ${preview(s.prompt, 60)}`, "info");
		desktopNotify(preview(s.prompt, 120));
	};

	const askOverdue = async (ctx: ExtensionContext, s: Schedule) => {
		const gen = generation;
		held = s.id;
		const late = formatSpan(Date.now() - s.due);
		let send = false;
		try {
			send = (await ctx.ui.confirm(
				"Send overdue scheduled prompt?",
				`Due ${formatDue(s.due, Date.now(), true)}, ${late} ago:\n\n${s.prompt}`,
			)) === true;
		} catch {
			// A dismissed or failed dialog counts as no.
		}
		if (gen !== generation || pending?.id !== s.id) return;
		if (send) {
			held = undefined;
			try {
				fire(ctx);
			} catch (error) {
				report(ctx, `Could not send the overdue scheduled prompt: ${errorText(error)}`);
			}
			return;
		}
		try {
			record({ kind: "drop", id: s.id });
		} catch (error) {
			// Stay held, so the declined prompt is never sent by a later tick.
			report(ctx, `Could not drop the overdue scheduled prompt (${errorText(error)}). /later cancel removes it.`);
			return;
		}
		held = undefined;
		pending = undefined;
		render();
		ctx.ui.notify("Dropped the overdue scheduled prompt.", "info");
	};

	/** Rebuilds state from the branch; returns a schedule left pending by another session. */
	const restore = (ctx: ExtensionContext) => {
		const state = rebuild(ctx.sessionManager.getBranch() as BranchEntry[], sessionId);
		({ pending, chain } = state);
		// A schedule still held (its drop failed) stays held, so the tick never sends it.
		if (pending?.id !== held) held = undefined;
		return state.elsewhere;
	};

	const stop = () => {
		if (timer !== undefined) clearInterval(timer);
		timer = undefined;
		try {
			current?.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// Already torn down.
		}
		current = undefined;
		generation++;
	};

	pi.on("session_start", async (_event, ctx) => {
		stop();
		if (!ctx.hasUI) return;
		current = ctx;
		sessionId = ctx.sessionManager.getSessionId();
		const elsewhere = restore(ctx);
		render();
		if (elsewhere)
			ctx.ui.notify(
				`The prompt scheduled in the original session (${preview(elsewhere.prompt, 60)}) stays with that session and is not scheduled here.`,
				"info",
			);
		// The last error the tick reported, so a repeating failure is reported once.
		let lastError: string | undefined;
		timer = setInterval(() => {
			if (!current) return;
			render();
			try {
				fire(current);
				lastError = undefined;
			} catch (error) {
				// Often the session was replaced between ticks; session_shutdown cleans up.
				const message = `Scheduled prompt: ${errorText(error)}`;
				if (message !== lastError) report(current, message);
				lastError = message;
			}
		}, TICK_MS);
		timer.unref?.();
		// Do not block startup on the dialog.
		if (pending && pending.due <= Date.now()) void askOverdue(ctx, pending).catch(() => {});
	});
	pi.on("session_tree", async (_event, ctx) => {
		if (!current) return;
		generation++;
		restore(ctx);
		render();
	});
	pi.on("session_shutdown", async () => stop());

	pi.on("agent_settled", async (_event, ctx) => {
		if (current) fire(ctx);
	});

	pi.on("input", async (event) => {
		if (event.source === "extension" || chain === 0) return;
		record({ kind: "chain", chain: 0 });
		chain = 0;
	});

	pi.registerCommand("later", {
		description: "Send a prompt to this session later: /later <30m | 14:30 | tomorrow 09:00> [prompt], list, cancel",
		handler: async (args, ctx) => {
			if (!current) return;
			const gen = generation;
			let text = args.trim();
			if (text === "list") {
				if (!pending) return ctx.ui.notify("Nothing scheduled.", "info");
				const now = Date.now();
				const left = pending.due > now ? `in ${formatSpan(pending.due - now)}` : "due now";
				const text = `Due ${formatDue(pending.due, now, true)} (${left}), scheduled by ${pending.author}:\n${pending.prompt}`;
				return unsaved(ctx) ? ctx.ui.notify(`${text}\n${UNSAVED}`, "warning") : ctx.ui.notify(text, "info");
			}
			if (text === "cancel") {
				if (!pending) return ctx.ui.notify("Nothing scheduled.", "info");
				record({ kind: "cancel", id: pending.id });
				pending = undefined;
				render();
				return ctx.ui.notify("Cancelled the scheduled prompt.", "info");
			}
			if (!text) {
				text = (await ctx.ui.input("Send when?", "30m, 1h30m, 14:30 or tomorrow 09:00"))?.trim() ?? "";
				if (gen !== generation || !text) return;
			}
			const when = parseWhen(text, Date.now());
			if (!when.ok) return ctx.ui.notify(when.reason ?? USAGE, "warning");
			// The id of the schedule the user agreed to replace. A schedule can appear while a
			// dialog is open (the model may call schedule_prompt), so ask about each new one.
			// The loop awaits only to ask, and leaves with nothing left to ask, so no await separates
			// the last check from the commit below, and an inline prompt with nothing pending commits
			// before any other command runs.
			let agreed: string | undefined;
			let prompt = when.rest;
			for (;;) {
				if (gen !== generation) return;
				if (pending && pending.id !== agreed) {
					const s = pending;
					const replace = await ctx.ui.confirm(
						"Replace the scheduled prompt?",
						`Due ${formatDue(s.due, Date.now(), true)}, scheduled by ${s.author}:\n\n${s.prompt}`,
					);
					if (gen !== generation || !replace) return;
					agreed = s.id;
				} else if (!prompt) {
					const answer = await ctx.ui.editor("Prompt to send later:");
					if (gen !== generation) return;
					prompt = answer?.trim() ?? "";
					if (!prompt) return;
				} else break;
			}
			// Measure a duration from now, not from before the dialogs.
			const final = parseWhen(text, Date.now());
			// A `today` time can pass while a dialog is open.
			if (!final.ok) return ctx.ui.notify(final.reason ?? USAGE, "warning");
			schedule({ id: crypto.randomUUID(), due: final.due, prompt, author: "user" }, 0);
			const confirmation = `Scheduled for ${formatDue(final.due, Date.now(), true)} (in ${formatSpan(final.due - Date.now())}).`;
			if (unsaved(ctx)) ctx.ui.notify(`${confirmation} ${UNSAVED}`, "warning");
			else ctx.ui.notify(confirmation, "info");
		},
	});

	pi.registerTool({
		name: "schedule_prompt",
		label: "Schedule prompt",
		description:
			"Schedule a prompt to be sent to this session later. At the due time it arrives as a user message in this " +
			"conversation, so you can check back on something (a build, a deploy, a long job) without the user typing. " +
			"Give exactly one of `delay` (a duration such as 20m, 2h, 1h30m) or `at` (a 24-hour time such as 14:30 or " +
			"tomorrow 09:00). One schedule per session; a new call replaces your own pending schedule.",
		promptSnippet: "Schedule a prompt that arrives later as a user message in this session",
		promptGuidelines: [
			"Use schedule_prompt only when waiting is genuinely useful, such as checking on a long-running job, and say in the prompt what to check.",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "The message to send to this session at the due time" }),
			delay: Type.Optional(Type.String({ description: "How long to wait, e.g. 20m, 2h, 1h30m" })),
			at: Type.Optional(Type.String({ description: "When to send, e.g. 14:30 or tomorrow 09:00 (local time)" })),
		}),
		async execute(_toolCallId, params) {
			if (!current) throw new Error("schedule_prompt needs an interactive session; nothing would send the prompt here.");
			if (pending?.author === "user")
				throw new Error("The user has a prompt scheduled in this session; schedule_prompt must not replace it.");
			if (chain >= MAX_AGENT_CHAIN)
				throw new Error(
					`You have scheduled ${chain} prompts in a row without input from the user, the limit. Wait for the user to reply.`,
				);
			const prompt = params.prompt.trim();
			if (!prompt) throw new Error("`prompt` is empty.");
			const hasDelay = params.delay !== undefined && params.delay.trim() !== "";
			const hasAt = params.at !== undefined && params.at.trim() !== "";
			if (hasDelay === hasAt) throw new Error("Give exactly one of `delay` or `at`.");
			const now = Date.now();
			const when = parseWhen((hasDelay ? params.delay : params.at) ?? "", now);
			if (hasAt && !when.ok && when.reason) throw new Error(when.reason);
			if (!when.ok || when.rest || when.kind !== (hasDelay ? "duration" : "clock"))
				throw new Error(
					hasDelay
						? `Cannot read delay "${params.delay}". Use a duration such as 20m, 2h or 1h30m.`
						: `Cannot read at "${params.at}". Use a 24-hour time such as 14:30 or tomorrow 09:00.`,
				);
			if (when.due - now < MIN_AGENT_DELAY_MS)
				throw new Error("The due time is less than a minute away; schedule at least one minute ahead.");
			const id = crypto.randomUUID();
			schedule({ id, due: when.due, prompt, author: "agent" }, chain + 1);
			const due = formatDue(when.due, now, true);
			return {
				content: [{ type: "text", text: `Scheduled for ${due} (in ${formatSpan(when.due - now)}). It will arrive as a user message in this session.` }],
				details: { id, due: when.due },
			};
		},
	});
}
