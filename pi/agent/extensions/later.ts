/**
 * later: send a prompt to this session at a scheduled time.
 *
 *   /later 30m Run the full test suite    in 30 minutes
 *   /later 14:30 /review src              today at 14:30, or tomorrow if that has passed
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
 * sent as plain text. Schedules live in session entries, so they survive /reload and
 * resume. A schedule that fell due while the session was closed is not sent on its own:
 * Pi asks whether to send it now or drop it.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TICK_MS = 30_000;
const MIN_AGENT_DELAY_MS = 60_000;
const MAX_AGENT_CHAIN = 5;

const STATUS_KEY = "later";
const ENTRY_TYPE = "later";
const USAGE = "Usage: /later <30m | 1h30m | 14:30 | tomorrow 09:00> [prompt], /later list, /later cancel";

type Author = "user" | "agent";
type Schedule = { id: string; due: number; prompt: string; author: Author };

/** Persisted under ENTRY_TYPE. `chain` on a schedule is the agent chain after it was made. */
type LaterEntry =
	| ({ kind: "schedule"; chain: number } & Schedule)
	| { kind: "cancel" | "fire" | "drop"; id: string }
	| { kind: "chain"; chain: number };

export type When = { ok: true; due: number; rest: string; kind: "duration" | "clock" } | { ok: false };

/** Reads `30m`, `1h30m`, `1d`, `14:30` or `tomorrow 09:00` from the start of the input. */
export function parseWhen(input: string, now: number): When {
	const text = input.trimStart();
	const clock = /^(tomorrow\s+)?(\d{1,2}):(\d{2})(?=\s|$)/i.exec(text);
	if (clock) {
		const hours = Number(clock[2]);
		const minutes = Number(clock[3]);
		if (hours > 23 || minutes > 59) return { ok: false };
		const date = new Date(now);
		if (clock[1]) date.setDate(date.getDate() + 1);
		date.setHours(hours, minutes, 0, 0);
		if (!clock[1] && date.getTime() <= now) date.setDate(date.getDate() + 1);
		return { ok: true, due: date.getTime(), rest: text.slice(clock[0].length).trim(), kind: "clock" };
	}
	const duration = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?=\s|$)/i.exec(text);
	if (duration && duration[0]) {
		const [, d = "0", h = "0", m = "0"] = duration;
		const ms = ((Number(d) * 24 + Number(h)) * 60 + Number(m)) * 60_000;
		if (ms > 0) return { ok: true, due: now + ms, rest: text.slice(duration[0].length).trim(), kind: "duration" };
	}
	return { ok: false };
}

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

/** The pending schedule and agent chain at the end of the branch. */
export function rebuild(entries: readonly BranchEntry[]): { pending?: Schedule; chain: number } {
	let pending: Schedule | undefined;
	let chain = 0;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE || !entry.data) continue;
		const data = entry.data as LaterEntry;
		if (data.kind === "schedule") {
			pending = { id: data.id, due: data.due, prompt: data.prompt, author: data.author };
			chain = data.chain;
		} else if (data.kind === "chain") chain = data.chain;
		else if (pending?.id === data.id) pending = undefined;
	}
	return { pending, chain };
}

export default function later(pi: ExtensionAPI) {
	let pending: Schedule | undefined;
	let chain = 0;
	let current: ExtensionContext | undefined;
	// Bumped whenever the session starts or stops, so an answer to a dialog opened in an
	// earlier session is ignored.
	let generation = 0;
	// The overdue schedule Pi is asking about; the tick must not send it meanwhile.
	let held: string | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;

	const record = (data: LaterEntry) => pi.appendEntry(ENTRY_TYPE, data);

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

	const schedule = (s: Schedule) => {
		pending = s;
		record({ kind: "schedule", ...s, chain });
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
		pi.sendUserMessage(s.prompt, s.author === "user" ? { expandPromptTemplates: true } : undefined);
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
		held = undefined;
		if (send) return fire(ctx);
		record({ kind: "drop", id: s.id });
		pending = undefined;
		render();
		ctx.ui.notify("Dropped the overdue scheduled prompt.", "info");
	};

	const restore = (ctx: ExtensionContext) => {
		({ pending, chain } = rebuild(ctx.sessionManager.getBranch() as BranchEntry[]));
		held = undefined;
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
		restore(ctx);
		render();
		timer = setInterval(() => {
			if (!current) return;
			render();
			try {
				fire(current);
			} catch {
				// The session was replaced between ticks; session_shutdown cleans up.
			}
		}, TICK_MS);
		timer.unref?.();
		// Do not block startup on the dialog.
		if (pending && pending.due <= Date.now()) void askOverdue(ctx, pending);
	});
	pi.on("session_tree", async (_event, ctx) => {
		if (!current) return;
		restore(ctx);
		render();
	});
	pi.on("session_shutdown", async () => stop());

	pi.on("agent_settled", async (_event, ctx) => {
		if (current) fire(ctx);
	});

	pi.on("input", async (event) => {
		if (event.source === "extension" || chain === 0) return;
		chain = 0;
		record({ kind: "chain", chain: 0 });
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
				return ctx.ui.notify(
					`Due ${formatDue(pending.due, now, true)} (${left}), scheduled by ${pending.author}:\n${pending.prompt}`,
					"info",
				);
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
				if (!text || gen !== generation) return;
			}
			const when = parseWhen(text, Date.now());
			if (!when.ok) return ctx.ui.notify(USAGE, "warning");
			if (pending) {
				const replace = await ctx.ui.confirm(
					"Replace the scheduled prompt?",
					`Due ${formatDue(pending.due, Date.now(), true)}, scheduled by ${pending.author}:\n\n${pending.prompt}`,
				);
				if (!replace || gen !== generation) return;
			}
			const prompt = when.rest || (await ctx.ui.editor("Prompt to send later:"))?.trim();
			if (!prompt || gen !== generation) return;
			// Measure a duration from now, not from before the dialogs.
			const final = parseWhen(text, Date.now());
			if (!final.ok) return;
			chain = 0;
			schedule({ id: crypto.randomUUID(), due: final.due, prompt, author: "user" });
			ctx.ui.notify(`Scheduled for ${formatDue(final.due, Date.now(), true)} (in ${formatSpan(final.due - Date.now())}).`, "info");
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
			if (!when.ok || when.rest || when.kind !== (hasDelay ? "duration" : "clock"))
				throw new Error(
					hasDelay
						? `Cannot read delay "${params.delay}". Use a duration such as 20m, 2h or 1h30m.`
						: `Cannot read at "${params.at}". Use a 24-hour time such as 14:30 or tomorrow 09:00.`,
				);
			if (when.due - now < MIN_AGENT_DELAY_MS)
				throw new Error("The due time is less than a minute away; schedule at least one minute ahead.");
			chain++;
			const id = crypto.randomUUID();
			schedule({ id, due: when.due, prompt, author: "agent" });
			const due = formatDue(when.due, now, true);
			return {
				content: [{ type: "text", text: `Scheduled for ${due} (in ${formatSpan(when.due - now)}). It will arrive as a user message in this session.` }],
				details: { id, due: when.due },
			};
		},
	});
}
