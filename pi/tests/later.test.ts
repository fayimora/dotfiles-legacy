import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";

mock.module("typebox", () => ({
	Type: {
		Object: (properties: object) => ({ type: "object", properties }),
		String: (options: object = {}) => ({ type: "string", ...options }),
		Optional: (schema: object) => ({ ...schema, optional: true }),
	},
}));

const { default: later, parseWhen } = await import("../agent/extensions/later");

type Handler = (...args: any[]) => any;
type Entry = { type: string; customType?: string; data?: any };
const shutdowns: (() => Promise<void>)[] = [];

// Fixed local time: Mon Nov 23 2026 10:00:00.
const T0 = new Date(2026, 10, 23, 10, 0, 0, 0).getTime();
const MIN = 60_000;
let ticks: (() => void)[] = [];

beforeEach(() => {
	setSystemTime(new Date(T0));
	ticks = [];
	spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
		ticks.push(callback);
		return ticks.length;
	}) as any);
	spyOn(globalThis, "clearInterval").mockImplementation(((id: number) => {
		ticks[id - 1] = () => {};
	}) as any);
});

afterEach(async () => {
	for (const shutdown of shutdowns.splice(0)) await shutdown();
	setSystemTime();
	mock.restore();
});

const tick = () => {
	for (const callback of ticks) callback();
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

function runtime(branch: Entry[] = [], options: { hasUI?: boolean; sessionId?: string; sessionFile?: string | null } = {}) {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, Handler>();
	const tools = new Map<string, any>();
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerCommand: (name: string, { handler }: { handler: Handler }) => commands.set(name, handler),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		appendEntry: mock((customType: string, data: unknown) => branch.push({ type: "custom", customType, data })),
		sendUserMessage: mock(() => {}),
		exec: mock(() => Promise.reject(new Error("notify-send: not found"))),
	};
	later(pi as never);
	let status: string | undefined;
	let idle = true;
	const ui = {
		theme: { fg: (_color: string, text: string) => text },
		setStatus: mock((_key: string, text?: string) => (status = text)),
		notify: mock(() => {}),
		confirm: mock(async () => true as boolean | undefined),
		input: mock(async () => undefined as string | undefined),
		editor: mock(async () => undefined as string | undefined),
	};
	const ctx = {
		hasUI: options.hasUI ?? true,
		ui,
		isIdle: () => idle,
		sessionManager: {
			getBranch: () => branch,
			getSessionId: () => options.sessionId ?? "s1",
			// An existing file stands in for a saved session; null means none yet.
			getSessionFile: () => (options.sessionFile === null ? undefined : (options.sessionFile ?? import.meta.path)),
		},
	};
	const emit = (name: string, event: object = {}) => handlers.get(name)?.(event, ctx);
	shutdowns.push(() => emit("session_shutdown"));
	return {
		pi,
		ui,
		branch,
		emit,
		start: () => emit("session_start", { reason: "startup" }),
		later: (args: string) => commands.get("later")!(args, ctx),
		tool: (params: object) => tools.get("schedule_prompt").execute("call-1", params, undefined, undefined, ctx),
		status: () => status,
		setIdle: (value: boolean) => (idle = value),
		entries: () => branch.filter((e) => e.customType === "later").map((e) => e.data),
	};
}

const at = (h: number, m: number, dayOffset = 0) => new Date(2026, 10, 23 + dayOffset, h, m, 0, 0).getTime();
const schedule = (id: string, due: number, prompt: string, author = "user", chain = 0, session = "s1"): Entry => ({
	type: "custom",
	customType: "later",
	data: { kind: "schedule", id, due, prompt, author, chain, session },
});
const custom = (data: object): Entry => ({ type: "custom", customType: "later", data });

// Parser

test("parseWhen reads durations", () => {
	expect(parseWhen("30m do it", T0)).toEqual({ ok: true, due: T0 + 30 * MIN, rest: "do it", kind: "duration" });
	expect(parseWhen("2h", T0)).toMatchObject({ ok: true, due: T0 + 120 * MIN, rest: "" });
	expect(parseWhen("1h30m x", T0)).toMatchObject({ ok: true, due: T0 + 90 * MIN, rest: "x" });
	expect(parseWhen("1d", T0)).toMatchObject({ ok: true, due: T0 + 24 * 60 * MIN });
});

test("parseWhen reads clock times, rolling a past time to tomorrow", () => {
	expect(parseWhen("14:30 later", T0)).toEqual({ ok: true, due: at(14, 30), rest: "later", kind: "clock" });
	expect(parseWhen("9:05", T0)).toMatchObject({ ok: true, due: at(9, 5, 1) });
	expect(parseWhen("10:00", T0)).toMatchObject({ ok: true, due: at(10, 0, 1) });
	expect(parseWhen("tomorrow 09:00 check", T0)).toEqual({ ok: true, due: at(9, 0, 1), rest: "check", kind: "clock" });
	expect(parseWhen("tomorrow 23:00", T0)).toMatchObject({ ok: true, due: at(23, 0, 1) });
});

test("parseWhen reads today HH:MM, and fails with a reason once that time has passed", () => {
	expect(parseWhen("today 17:41  Ping", T0)).toEqual({ ok: true, due: at(17, 41), rest: "Ping", kind: "clock" });
	expect(parseWhen("Today 10:01", T0)).toMatchObject({ ok: true, due: at(10, 1) });
	for (const input of ["today 10:00", "today 9:05 x"])
		expect(parseWhen(input, T0)).toEqual({ ok: false, reason: expect.stringContaining("already passed today") });
});

test("parseWhen rolls a clock time missing today (daylight saving) to that time tomorrow", () => {
	const saved = process.env.TZ;
	process.env.TZ = "America/New_York";
	try {
		// 8 Mar 2026: New York clocks jump from 02:00 to 03:00.
		const now = new Date(2026, 2, 8, 13, 0).getTime();
		expect(new Date(2026, 2, 8, 2, 30).getHours()).toBe(3); // The zone is in effect.
		expect(parseWhen("02:30 x", now)).toMatchObject({ ok: true, due: new Date(2026, 2, 9, 2, 30).getTime() });
		expect(new Date((parseWhen("02:30 x", now) as { due: number }).due).getHours()).toBe(2);
	} finally {
		if (saved === undefined) delete process.env.TZ;
		else process.env.TZ = saved;
	}
});

test("parseWhen rejects a duration too long to represent", () => {
	expect(parseWhen(`${"9".repeat(310)}d x`, T0)).toEqual({ ok: false });
	expect(parseWhen("999999999d x", T0)).toEqual({ ok: false });
});

test("parseWhen rejects anything else", () => {
	for (const input of ["", "soon", "0m", "0h0m", "25:00", "12:60", "tomorrow", "tomorrow 24:00", "today", "today 24:00", "today 30m", "30", "30s", "m", "1h30", "12:3", "30mins"])
		expect(parseWhen(input, T0)).toEqual({ ok: false });
});

// Command

test("/later 2h <prompt> sets the footer and persists the schedule", async () => {
	const r = runtime();
	await r.start();
	await r.later("2h Run the full test suite please");
	expect(r.status()).toBe("⏰ 12:00 · in 2h · Run the full test suite…");
	expect(r.entries()).toEqual([
		{
			kind: "schedule",
			id: expect.any(String),
			due: T0 + 120 * MIN,
			prompt: "Run the full test suite please",
			author: "user",
			chain: 0,
			session: "s1",
		},
	]);
	expect(r.ui.notify).toHaveBeenCalledWith(expect.stringContaining("12:00"), "info");
});

test("the footer shows the date when the schedule is not today", async () => {
	const r = runtime();
	await r.start();
	await r.later("tomorrow 09:00 Check CI");
	expect(r.status()).toMatch(/^⏰ .+ 09:00 · in 23h · Check CI$/);
});

test("/later <when> asks for the prompt; /later asks for the time first; cancelling schedules nothing", async () => {
	const r = runtime();
	await r.start();
	await r.later("30m");
	expect(r.ui.editor).toHaveBeenCalledTimes(1);
	expect(r.entries()).toEqual([]);

	r.ui.input.mockResolvedValueOnce("45m");
	r.ui.editor.mockResolvedValueOnce("Deploy");
	await r.later("");
	expect(r.entries()).toMatchObject([{ kind: "schedule", due: T0 + 45 * MIN, prompt: "Deploy" }]);

	r.ui.input.mockResolvedValueOnce("");
	await r.later("");
	expect(r.entries()).toHaveLength(1);
});

test("/later today HH:MM schedules for today; a passed time says why and schedules nothing", async () => {
	const r = runtime();
	await r.start();
	await r.later("today 09:30 Ping");
	expect(r.ui.notify).toHaveBeenCalledWith("09:30 has already passed today.", "warning");
	expect(r.entries()).toEqual([]);
	await r.later("today 17:41  Ping");
	expect(r.entries()).toHaveLength(1);
	expect(r.entries()[0]).toMatchObject({ kind: "schedule", due: at(17, 41), prompt: "Ping", author: "user" });
});

test("an unparseable time shows usage and schedules nothing", async () => {
	const r = runtime();
	await r.start();
	await r.later("whenever do it");
	expect(r.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Usage"), "warning");
	expect(r.entries()).toEqual([]);
	expect(r.status()).toBeUndefined();
});

test("/later list and /later cancel", async () => {
	const r = runtime();
	await r.start();
	await r.later("1h Ping me");
	await r.later("list");
	expect(r.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/in 1h.*by user:\nPing me$/s), "info");
	await r.later("cancel");
	expect(r.status()).toBeUndefined();
	expect(r.entries().at(-1)).toEqual({ kind: "cancel", id: r.entries()[0].id });
	setSystemTime(new Date(T0 + 61 * MIN));
	tick();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
});

test("replacing a pending schedule asks first", async () => {
	const r = runtime();
	await r.start();
	await r.later("1h First");
	r.ui.confirm.mockResolvedValueOnce(false);
	await r.later("2h Second");
	expect(r.status()).toContain("First");
	expect(r.entries()).toHaveLength(1);

	r.ui.confirm.mockResolvedValueOnce(true);
	await r.later("2h Third");
	expect(r.ui.confirm).toHaveBeenCalledTimes(2);
	expect(r.status()).toContain("Third");
	setSystemTime(new Date(T0 + 3 * 60 * MIN));
	tick();
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	expect(r.pi.sendUserMessage).toHaveBeenCalledWith("Third", { expandPromptTemplates: true });
});

// Firing

test("a due user schedule is sent exactly once, expanding templates", async () => {
	const r = runtime();
	await r.start();
	await r.later("30m /review src");
	setSystemTime(new Date(T0 + 29 * MIN));
	tick();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
	setSystemTime(new Date(T0 + 30 * MIN));
	tick();
	tick();
	await r.emit("agent_settled", { aborted: false });
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	expect(r.pi.sendUserMessage).toHaveBeenCalledWith("/review src", { expandPromptTemplates: true });
	expect(r.entries().at(-1)).toEqual({ kind: "fire", id: r.entries()[0].id });
	expect(r.status()).toBeUndefined();
	expect(r.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("/review src"), "info");
	expect(r.pi.exec).toHaveBeenCalledWith("notify-send", expect.any(Array));
	await flush(); // The rejected notify-send must not surface.
});

test("a due agent schedule is sent as plain text", async () => {
	const r = runtime();
	await r.start();
	await r.tool({ prompt: "Check the build", delay: "5m" });
	setSystemTime(new Date(T0 + 5 * MIN));
	tick();
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	expect(r.pi.sendUserMessage).toHaveBeenCalledWith("Check the build", undefined);
});

test("a due schedule waits while busy and is sent after agent_settled", async () => {
	const r = runtime();
	await r.start();
	await r.later("10m Next step");
	r.setIdle(false);
	setSystemTime(new Date(T0 + 11 * MIN));
	tick();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
	expect(r.status()).toContain("Next step");
	r.setIdle(true);
	await r.emit("agent_settled", { aborted: false });
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	tick();
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
});

// Persistence

test("session_start rebuilds the pending schedule from the branch", async () => {
	const r = runtime([schedule("a", at(11, 0), "Resume work")]);
	await r.start();
	expect(r.status()).toBe("⏰ 11:00 · in 1h · Resume work");
	setSystemTime(new Date(at(11, 0)));
	tick();
	expect(r.pi.sendUserMessage).toHaveBeenCalledWith("Resume work", { expandPromptTemplates: true });
	expect(r.ui.confirm).not.toHaveBeenCalled();
});

test("a schedule later cancelled, fired or dropped is not rebuilt", async () => {
	for (const kind of ["cancel", "fire", "drop"]) {
		const r = runtime([schedule("a", at(11, 0), "Old"), { type: "custom", customType: "later", data: { kind, id: "a" } }]);
		await r.start();
		expect(r.status()).toBeUndefined();
		setSystemTime(new Date(at(12, 0)));
		tick();
		expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
		setSystemTime(new Date(T0));
	}
});

test("session_tree rebuilds from the new branch", async () => {
	const branch: Entry[] = [];
	const r = runtime(branch);
	await r.start();
	await r.later("1h On this branch");
	branch.splice(0);
	await r.emit("session_tree", {});
	expect(r.status()).toBeUndefined();
});

test("an overdue schedule on start asks; yes sends it", async () => {
	const r = runtime([schedule("a", at(9, 0), "Late prompt")]);
	let answer!: (value: boolean) => void;
	r.ui.confirm.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
	await r.start(); // Does not wait for the dialog.
	expect(r.ui.confirm).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/1h ago.*Late prompt/s));
	tick();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
	answer(true);
	await flush();
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	expect(r.pi.sendUserMessage).toHaveBeenCalledWith("Late prompt", { expandPromptTemplates: true });
});

test("an overdue schedule on start asks; no or dismissed drops it", async () => {
	for (const answer of [false, undefined]) {
		const r = runtime([schedule("a", at(9, 0), "Late prompt")]);
		r.ui.confirm.mockResolvedValueOnce(answer);
		await r.start();
		await flush();
		expect(r.entries().at(-1)).toEqual({ kind: "drop", id: "a" });
		expect(r.status()).toBeUndefined();
		tick();
		expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
	}
});

test("without UI nothing starts, sends or shows", async () => {
	const r = runtime([schedule("a", at(9, 0), "Late")], { hasUI: false });
	await r.start();
	expect(ticks).toHaveLength(0);
	expect(r.ui.confirm).not.toHaveBeenCalled();
	expect(r.ui.setStatus).not.toHaveBeenCalled();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
});

// Tool

test("the tool schedules and reports the absolute due time", async () => {
	const r = runtime();
	await r.start();
	const result = await r.tool({ prompt: "Check deploy", at: "14:30" });
	expect(result.content[0].text).toContain("14:30");
	expect(r.entries()).toMatchObject([{ kind: "schedule", author: "agent", due: at(14, 30), chain: 1 }]);
	await r.tool({ prompt: "Replaced", delay: "20m" });
	expect(r.status()).toContain("Replaced");
});

test("the tool refuses over a user schedule", async () => {
	const r = runtime();
	await r.start();
	await r.later("1h Mine");
	await expect(r.tool({ prompt: "Theirs", delay: "20m" })).rejects.toThrow(/user/);
	expect(r.status()).toContain("Mine");
});

test("the tool refuses bad timing arguments", async () => {
	const r = runtime();
	await r.start();
	await expect(r.tool({ prompt: "x", delay: "30s" })).rejects.toThrow(/delay/);
	await expect(r.tool({ prompt: "x" })).rejects.toThrow(/exactly one/);
	await expect(r.tool({ prompt: "x", delay: "5m", at: "14:00" })).rejects.toThrow(/exactly one/);
	await expect(r.tool({ prompt: "x", at: "25:00" })).rejects.toThrow(/at/);
	await expect(r.tool({ prompt: "x", delay: "14:00" })).rejects.toThrow(/delay/);
	await expect(r.tool({ prompt: "x", at: "10:00" })).resolves.toBeDefined(); // tomorrow
	await expect(r.tool({ prompt: "x", at: "today 09:00" })).rejects.toThrow(/already passed today/);
});

test("the tool refuses a delay under one minute", async () => {
	setSystemTime(new Date(at(10, 0) + 30_000));
	const r = runtime();
	await r.start();
	await expect(r.tool({ prompt: "x", at: "10:01" })).rejects.toThrow(/minute/);
	expect(r.entries()).toEqual([]);
});

test("the agent chain is capped and survives a rebuild", async () => {
	const branch: Entry[] = [];
	const r = runtime(branch);
	await r.start();
	for (let i = 0; i < 5; i++) await r.tool({ prompt: `step ${i}`, delay: "5m" });
	await expect(r.tool({ prompt: "step 5", delay: "5m" })).rejects.toThrow(/in a row/);

	// Rebuilt after /reload, the chain is still at the limit.
	await r.emit("session_shutdown");
	const reloaded = runtime(branch);
	await reloaded.start();
	await expect(reloaded.tool({ prompt: "step 5", delay: "5m" })).rejects.toThrow(/in a row/);
});

test("interactive and rpc input each reset the agent chain, recorded once; extension input does not", async () => {
	for (const source of ["interactive", "rpc"]) {
		const r = runtime([schedule("a", at(11, 0), "Agent", "agent", 5)]);
		await r.start();
		await r.emit("input", { text: "fired", source: "extension" });
		await expect(r.tool({ prompt: "next", delay: "5m" })).rejects.toThrow(/in a row/);
		expect(r.entries().filter((e) => e.kind === "chain")).toEqual([]);

		await r.emit("input", { text: "go on", source });
		await r.emit("input", { text: "and more", source });
		expect(r.entries().filter((e) => e.kind === "chain")).toEqual([{ kind: "chain", chain: 0 }]);
		await r.tool({ prompt: "next", delay: "5m" });

		const again = runtime(r.branch);
		await again.start();
		expect(again.entries().at(-1)).toMatchObject({ kind: "schedule", chain: 1 });
	}
});

test("scheduling with /later resets the agent chain", async () => {
	const r = runtime();
	await r.start();
	for (let i = 0; i < 5; i++) await r.tool({ prompt: `step ${i}`, delay: "5m" });
	await r.later("1h Mine");
	await r.later("cancel");
	await expect(r.tool({ prompt: "fresh", delay: "5m" })).resolves.toBeDefined();
});

// Shutdown

test("session_shutdown clears the timer and the status", async () => {
	const r = runtime();
	await r.start();
	await r.later("10m Later");
	expect(r.status()).toContain("Later");
	await r.emit("session_shutdown", { reason: "quit" });
	expect(r.status()).toBeUndefined();
	expect(globalThis.clearInterval).toHaveBeenCalledWith(1);
	setSystemTime(new Date(T0 + 20 * MIN));
	tick();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
});

// Unsaved session

test("/later warns when the session file does not exist yet, and /later list repeats it", async () => {
	for (const sessionFile of [null, "/nonexistent/later-test/session.jsonl"]) {
		const r = runtime([], { sessionFile });
		await r.start();
		await r.later("2h Ping");
		expect(r.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/^Scheduled for .*not saved yet.*lost/s), "warning");
		expect(r.status()).toContain("Ping");
		await r.later("list");
		expect(r.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/Ping\n.*not saved yet/s), "warning");
	}
	const saved = runtime();
	await saved.start();
	await saved.later("2h Ping");
	await saved.later("list");
	expect(saved.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("not saved"), expect.anything());
});

// Fork and clone

test("a schedule copied from another session is not pending here, but its chain is inherited", async () => {
	const r = runtime([schedule("a", at(11, 0), "Original prompt", "agent", 5, "s0")]);
	await r.start();
	expect(r.status()).toBeUndefined();
	expect(r.ui.notify).toHaveBeenCalledTimes(1);
	expect(r.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/Original prompt.*stays with that session/), "info");
	await expect(r.tool({ prompt: "x", delay: "5m" })).rejects.toThrow(/in a row/);
	setSystemTime(new Date(at(12, 0)));
	tick();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();

	// The same entry in its own session is pending.
	const own = runtime([schedule("a", at(13, 0), "Original prompt", "agent", 5, "s0")], { sessionId: "s0" });
	await own.start();
	expect(own.status()).toContain("Original prompt");
});

test("no notice for a copied schedule that already ended or was replaced here", async () => {
	const ended = runtime([schedule("a", at(11, 0), "Old", "user", 0, "s0"), custom({ kind: "fire", id: "a" })]);
	await ended.start();
	expect(ended.ui.notify).not.toHaveBeenCalled();

	const replaced = runtime([schedule("a", at(11, 0), "Old", "user", 0, "s0"), schedule("b", at(12, 0), "Mine")]);
	await replaced.start();
	expect(replaced.ui.notify).not.toHaveBeenCalled();
	expect(replaced.status()).toContain("Mine");
});

// Failed appends

test("a failed append changes nothing in memory", async () => {
	const fail = () => {
		throw new Error("disk full");
	};
	const r = runtime([schedule("a", at(11, 0), "Agent", "agent", 4)]);
	await r.start();

	r.pi.appendEntry.mockImplementationOnce(fail);
	await expect(r.tool({ prompt: "Failed", delay: "5m" })).rejects.toThrow(/disk full/);
	expect(r.status()).toContain("Agent");
	await r.tool({ prompt: "Fifth", delay: "5m" }); // The chain did not move on the failure.
	await expect(r.tool({ prompt: "Sixth", delay: "5m" })).rejects.toThrow(/in a row/);

	r.pi.appendEntry.mockImplementationOnce(fail);
	await r.emit("input", { text: "hi", source: "interactive" }).catch(() => {});
	await expect(r.tool({ prompt: "Sixth", delay: "5m" })).rejects.toThrow(/in a row/);

	r.pi.appendEntry.mockImplementationOnce(fail);
	await expect(r.later("cancel")).rejects.toThrow(/disk full/);
	expect(r.status()).toContain("Fifth");

	r.pi.appendEntry.mockImplementationOnce(fail);
	r.ui.confirm.mockResolvedValueOnce(true);
	await expect(r.later("1h Mine")).rejects.toThrow(/disk full/);
	expect(r.status()).toContain("Fifth");
	await expect(r.tool({ prompt: "Sixth", delay: "5m" })).rejects.toThrow(/in a row/); // /later did not reset it.
	setSystemTime(new Date(T0 + 61 * MIN));
	tick();
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
	expect(r.pi.sendUserMessage).toHaveBeenCalledWith("Fifth", undefined);
});

test("a failed fire record keeps the schedule and the tick reports the error", async () => {
	const r = runtime();
	await r.start();
	await r.later("10m Next");
	r.pi.appendEntry.mockImplementationOnce(() => {
		throw new Error("disk full");
	});
	setSystemTime(new Date(T0 + 10 * MIN));
	tick();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
	expect(r.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("disk full"), "error");
	expect(r.status()).toContain("Next");

	// A failing report is ignored. A new error text, so the tick reports it.
	r.pi.appendEntry.mockImplementationOnce(() => {
		throw new Error("disk still full");
	});
	r.ui.notify.mockImplementationOnce(() => {
		throw new Error("stale ctx");
	});
	expect(() => tick()).not.toThrow();
	tick();
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
});

test("a failed drop keeps the overdue schedule held and says how to remove it", async () => {
	const r = runtime([schedule("a", at(9, 0), "Late prompt")]);
	r.ui.confirm.mockResolvedValueOnce(false);
	r.pi.appendEntry.mockImplementationOnce(() => {
		throw new Error("disk full");
	});
	await r.start();
	await flush();
	expect(r.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/Could not drop.*\/later cancel/), "error");
	expect(r.entries()).toHaveLength(1);
	tick();
	await r.emit("agent_settled", { aborted: false });
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
	await r.later("cancel");
	expect(r.status()).toBeUndefined();
});

test("a failed drop report never rejects", async () => {
	const r = runtime([schedule("a", at(9, 0), "Late prompt")]);
	r.ui.confirm.mockResolvedValueOnce(false);
	r.pi.appendEntry.mockImplementationOnce(() => {
		throw new Error("disk full");
	});
	r.ui.notify.mockImplementationOnce(() => {
		throw new Error("stale ctx");
	});
	await r.start();
	await flush(); // An unhandled rejection would fail the run.
	tick();
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
});

// Competing schedules

test("/later asks before replacing a schedule that appeared while a dialog was open", async () => {
	for (const replace of [false, true]) {
		const r = runtime();
		await r.start();
		r.ui.editor.mockImplementationOnce(async () => {
			await r.tool({ prompt: "Agent check", delay: "20m" });
			return "Mine";
		});
		r.ui.confirm.mockResolvedValueOnce(replace);
		await r.later("1h");
		expect(r.ui.confirm).toHaveBeenCalledTimes(1);
		expect(r.ui.confirm).toHaveBeenCalledWith("Replace the scheduled prompt?", expect.stringContaining("Agent check"));
		expect(r.status()).toContain(replace ? "Mine" : "Agent check");
	}
});

test("/later does not ask again about the schedule the user already agreed to replace", async () => {
	const r = runtime();
	await r.start();
	await r.tool({ prompt: "Agent check", delay: "20m" });
	r.ui.editor.mockResolvedValueOnce("Mine");
	await r.later("1h");
	expect(r.ui.confirm).toHaveBeenCalledTimes(1);
	expect(r.status()).toContain("Mine");
});

test("a /later dialog answered after a branch switch is ignored", async () => {
	const r = runtime();
	await r.start();
	r.ui.editor.mockImplementationOnce(async () => {
		await r.emit("session_tree", {});
		return "Mine";
	});
	await r.later("1h");
	expect(r.entries()).toEqual([]);
	expect(r.status()).toBeUndefined();
});

// Failed send

test("a failed send is reported and not retried", async () => {
	const r = runtime();
	await r.start();
	await r.later("10m Deploy the thing");
	r.pi.sendUserMessage.mockImplementationOnce(() => {
		throw new Error("agent gone");
	});
	setSystemTime(new Date(T0 + 10 * MIN));
	tick();
	expect(r.ui.notify).toHaveBeenLastCalledWith(expect.stringMatching(/not sent.*Deploy the thing/), "error");
	expect(r.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("Sent scheduled prompt"), "info");
	expect(r.pi.exec).not.toHaveBeenCalled();
	expect(r.entries().at(-1)).toEqual({ kind: "fire", id: r.entries()[0].id });
	expect(r.status()).toBeUndefined();
	tick();
	expect(r.pi.sendUserMessage).toHaveBeenCalledTimes(1);
});

// Defensive rebuild

test("malformed or unknown entries are ignored on rebuild", async () => {
	const r = runtime([
		schedule("a", at(11, 0), "Good", "agent", 2),
		custom({ kind: "schedule", id: "b", due: "soon", prompt: "Bad due", author: "user", chain: 0, session: "s1" }),
		custom({ kind: "schedule", id: "c", due: at(12, 0), prompt: "Bad author", author: "bot", chain: 0, session: "s1" }),
		custom({ kind: "schedule", id: 7, due: at(12, 0), prompt: "Bad id", author: "user", chain: 0, session: "s1" }),
		custom({ kind: "schedule", id: "d", due: at(12, 0), prompt: 42, author: "user", chain: 0, session: "s1" }),
		custom({ kind: "schedule", id: "e", due: null, prompt: "Null due", author: "user", chain: 0, session: "s1" }),
		custom({ kind: "chain", chain: -1 }),
		custom({ kind: "chain", chain: 1.5 }),
		custom({ kind: "chain", chain: "0" }),
		custom({ kind: "pause", id: "a" }),
	]);
	await r.start();
	expect(r.status()).toContain("Good");
	// Chain is still 2: three more allowed, then the limit.
	for (let i = 0; i < 3; i++) await r.tool({ prompt: `step ${i}`, delay: "5m" });
	await expect(r.tool({ prompt: "over", delay: "5m" })).rejects.toThrow(/in a row/);
});

// Verification round

test("two /later commands started together ask once before the second replaces the first", async () => {
	for (const replace of [false, true]) {
		const r = runtime();
		await r.start();
		r.ui.confirm.mockResolvedValueOnce(replace);
		const first = r.later("2h First");
		const second = r.later("2h Second");
		await Promise.all([first, second]);
		expect(r.ui.confirm).toHaveBeenCalledTimes(1);
		expect(r.ui.confirm).toHaveBeenCalledWith("Replace the scheduled prompt?", expect.stringContaining("First"));
		expect(r.status()).toContain(replace ? "Second" : "First");
		expect(r.entries().filter((e) => e.kind === "schedule")).toHaveLength(replace ? 2 : 1);
	}
});

test("a /later replace answer followed by a branch switch leaves nothing scheduled on the new branch", async () => {
	// The switch arrives during the dialog, or straight after the answer.
	for (const switchAfterAnswer of [false, true]) {
		const branch: Entry[] = [];
		const r = runtime(branch);
		await r.start();
		const switchBranch = () => {
			branch.splice(0);
			r.emit("session_tree", {});
		};
		r.ui.editor.mockImplementationOnce(async () => {
			await r.tool({ prompt: "Agent check", delay: "20m" });
			return "Mine";
		});
		// Not an async function: its extra promise would delay the answer past the switch.
		r.ui.confirm.mockImplementationOnce(() => {
			if (!switchAfterAnswer) switchBranch();
			const answer = Promise.resolve(true);
			// Runs right after the handler step that receives the answer, before any later step.
			if (switchAfterAnswer) answer.then(() => queueMicrotask(switchBranch));
			return answer;
		});
		await r.later("1h");
		await flush();
		expect(r.ui.confirm).toHaveBeenCalledTimes(1);
		expect(r.entries()).toEqual([]);
		expect(r.status()).toBeUndefined();
	}
});

test("a branch switch does not release an overdue schedule whose drop failed", async () => {
	const r = runtime([schedule("a", at(9, 0), "Late prompt")]);
	r.ui.confirm.mockResolvedValueOnce(false);
	r.pi.appendEntry.mockImplementationOnce(() => {
		throw new Error("disk full");
	});
	await r.start();
	await flush();
	await r.emit("session_tree", {}); // The branch still holds the schedule.
	expect(r.status()).toContain("Late prompt");
	tick();
	await r.emit("agent_settled", { aborted: false });
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
});

test("a failing notice after dropping an overdue schedule does not reject", async () => {
	const rejections: unknown[] = [];
	const onRejection = (reason: unknown) => rejections.push(reason);
	process.on("unhandledRejection", onRejection);
	try {
		const r = runtime([schedule("a", at(9, 0), "Late prompt")]);
		r.ui.confirm.mockResolvedValueOnce(false);
		r.ui.notify.mockImplementation(((message: string) => {
			if (message.startsWith("Dropped")) throw new Error("stale ctx");
		}) as any);
		await r.start();
		await flush();
		await flush();
		expect(r.entries().at(-1)).toEqual({ kind: "drop", id: "a" });
		expect(rejections).toEqual([]);
	} finally {
		process.off("unhandledRejection", onRejection);
	}
});

test("a replayed schedule with a due time that is not a valid date is ignored", async () => {
	const r = runtime([
		schedule("a", at(11, 0), "Good"),
		custom({ kind: "schedule", id: "b", due: 1e30, prompt: "Huge due", author: "user", chain: 0, session: "s1" }),
	]);
	await r.start();
	expect(r.status()).toBe("⏰ 11:00 · in 1h · Good");
});

test("the tick reports a repeating error once, and again after a tick without error", async () => {
	const r = runtime();
	await r.start();
	await r.later("10m Next");
	let failure = "disk full";
	r.pi.appendEntry.mockImplementation(() => {
		throw new Error(failure);
	});
	const errors = () => r.ui.notify.mock.calls.filter((call: unknown[]) => call[1] === "error").map((call: unknown[]) => call[0]);
	setSystemTime(new Date(T0 + 10 * MIN));
	tick();
	tick();
	tick();
	expect(errors()).toEqual(["Scheduled prompt: disk full"]);

	failure = "disk gone";
	tick();
	tick();
	expect(errors()).toEqual(["Scheduled prompt: disk full", "Scheduled prompt: disk gone"]);

	r.setIdle(false);
	tick(); // Nothing to send while busy: no error.
	r.setIdle(true);
	tick();
	expect(errors()).toEqual(["Scheduled prompt: disk full", "Scheduled prompt: disk gone", "Scheduled prompt: disk gone"]);
	expect(r.pi.sendUserMessage).not.toHaveBeenCalled();
});
