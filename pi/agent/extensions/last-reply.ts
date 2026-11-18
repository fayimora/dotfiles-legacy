/**
 * last-reply: show in the footer when Pi last finished, so you can tell at a glance
 * how long a session has been sitting idle.
 *
 *   ✓ 14:32 · 18m ago           finished
 *   ✗ aborted 14:32 · 2m ago    aborted (or "failed" after an error)
 *   ● working since 14:30       running
 *   ? waiting for you · 14:31   a dialog is open
 *
 * "Finished" means agent_settled: Pi will not continue on its own (no retry, compaction
 * retry or queued follow-up pending). On startup and /resume the time is read from the
 * last message on the current branch, so it is right as soon as you reopen a session.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "last-reply";
const TICK_MS = 30_000;

type Phase =
	| { kind: "none" }
	| { kind: "done"; at: number; ending?: Ending }
	| { kind: "working"; since: number }
	| { kind: "waiting"; since: number; resume: Phase };

type Ending = "aborted" | "failed";

/** 14:32 today, Mon 14:32 within the last week, Nov 3 14:32 otherwise. Always 24-hour. */
export function formatClock(ms: number, now = Date.now()): string {
	const d = new Date(ms);
	const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
	if (d.toDateString() === new Date(now).toDateString()) return time;
	if (now - ms < 6 * 86_400_000) return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
	return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

export function formatAgo(ms: number, now = Date.now()): string {
	const m = Math.floor(Math.max(0, now - ms) / 60_000);
	if (m < 1) return "just now";
	if (m < 60) return `${m}m ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return m % 60 ? `${h}h ${m % 60}m ago` : `${h}h ago`;
	return `${Math.floor(h / 24)}d ago`;
}

type Entry = { type?: string; timestamp?: string; message?: { role?: string; stopReason?: string } };

/** The end of the last agent run on the branch, or none if the branch ends with an unanswered prompt. */
function lastRun(entries: readonly Entry[]): Phase {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		const role = entry.type === "message" ? entry.message?.role : undefined;
		if (role === "user") return { kind: "none" };
		if (role !== "assistant" && role !== "toolResult") continue;
		const at = Date.parse(entry.timestamp ?? "");
		if (Number.isNaN(at)) return { kind: "none" };
		const stop = entry.message?.stopReason;
		// A run that ends on a tool result was cut off before the model answered.
		const ending: Ending | undefined =
			stop === "error" ? "failed" : role === "toolResult" || stop === "aborted" ? "aborted" : undefined;
		return { kind: "done", at, ending };
	}
	return { kind: "none" };
}

export default function lastReply(pi: ExtensionAPI) {
	let phase: Phase = { kind: "none" };
	let ui: ExtensionContext["ui"] | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;

	const render = () => {
		if (!ui) return;
		const t = ui.theme;
		let text: string | undefined;
		switch (phase.kind) {
			case "done":
				text = phase.ending
					? `${t.fg("error", "✗")} ${t.fg("dim", `${phase.ending} ${formatClock(phase.at)} · ${formatAgo(phase.at)}`)}`
					: `${t.fg("success", "✓")} ${t.fg("dim", `${formatClock(phase.at)} · ${formatAgo(phase.at)}`)}`;
				break;
			case "working":
				text = `${t.fg("accent", "●")} ${t.fg("dim", `working since ${formatClock(phase.since)}`)}`;
				break;
			case "waiting":
				text = `${t.fg("warning", "?")} ${t.fg("dim", `waiting for you · ${formatClock(phase.since)}`)}`;
				break;
		}
		try {
			ui.setStatus(STATUS_KEY, text);
		} catch {
			// The session was replaced between ticks; session_shutdown cleans up.
		}
	};

	const stop = () => {
		if (timer !== undefined) clearInterval(timer);
		timer = undefined;
		ui = undefined;
	};

	pi.on("session_start", async (_event, ctx) => {
		stop();
		if (!ctx.hasUI) return;
		ui = ctx.ui;
		phase = lastRun(ctx.sessionManager.getBranch() as Entry[]);
		render();
		timer = setInterval(render, TICK_MS);
		timer.unref?.();
	});
	pi.on("session_shutdown", async () => stop());

	pi.on("agent_start", async () => {
		// Retries and follow-ups inside one run keep the original start time.
		if (phase.kind === "working" || phase.kind === "waiting") return;
		phase = { kind: "working", since: Date.now() };
		render();
	});
	// Only dialogs during a run mean Pi is blocked on you; a picker you opened yourself is not news.
	pi.on("ui_prompt_start", async () => {
		if (phase.kind !== "working") return;
		phase = { kind: "waiting", since: Date.now(), resume: phase };
		render();
	});
	pi.on("ui_prompt_end", async () => {
		if (phase.kind !== "waiting") return;
		phase = phase.resume;
		render();
	});
	pi.on("agent_settled", async (event, ctx) => {
		// The event only reports aborts; an API error shows up on the last message.
		const last = lastRun(ctx.sessionManager.getBranch() as Entry[]);
		const ending = event.aborted ? "aborted" : last.kind === "done" && last.ending === "failed" ? "failed" : undefined;
		phase = { kind: "done", at: Date.now(), ending };
		render();
	});
}
