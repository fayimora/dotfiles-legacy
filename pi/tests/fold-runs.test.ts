import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

class AssistantMessageComponent {
	lastMessage = { content: [{ type: "thinking", thinking: "Working" }], timestamp: 1 };
	contentContainer = {};
	updateContent(message: typeof this.lastMessage) {
		this.lastMessage = message;
	}
	render(_width: number) {
		return ["original assistant"];
	}
	handleMouse() {}
}
class ToolExecutionComponent {
	render() {
		return ["original tool"];
	}
	handleMouse() {}
}
class UserMessageComponent {}

mock.module("@earendil-works/pi-coding-agent", () => ({
	AssistantMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	getAgentDir: () => "/nonexistent/fold-runs-test",
}));
mock.module("@earendil-works/pi-tui", () => ({
	truncateToWidth: (text: string, width: number) => text.slice(0, width),
	visibleWidth: (text: string) => text.length,
}));

const { default: foldRuns } = await import("../agent/extensions/fold-runs");
type Handler = (...args: any[]) => any;
const shutdowns: (() => Promise<void>)[] = [];

function runtime(mode = "tui") {
	const handlers = new Map<string, Handler>();
	foldRuns({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerShortcut() {},
		registerCommand() {},
	} as any);
	const assistant = new AssistantMessageComponent();
	const tui = {
		children: [assistant],
		invalidate: mock(() => {}),
		requestRender: mock(() => {}),
	};
	const ui = {
		theme: { fg: (_color: string, text: string) => text },
		notify: mock(() => {}),
		setStatus: mock(() => {}),
		addAutocompleteProvider() {},
		setWidget: (_key: string, factory?: Handler) => factory?.(tui),
	};
	let stale = false;
	const ctx = {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		get ui() {
			if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
			return ui;
		},
	};
	const shutdown = async (reason = "reload") => {
		if (stale) return;
		await handlers.get("session_shutdown")?.({ reason }, ctx);
		stale = true;
	};
	shutdowns.push(shutdown);
	return {
		assistant,
		tui,
		ui,
		start: () => handlers.get("session_start")?.({}, ctx),
		shutdown,
	};
}

// Run deferred warnings explicitly, so an uncaught timer exception becomes a test failure.
function timers() {
	const pending = new Map<number, () => void>();
	let id = 0;
	spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
		pending.set(++id, callback);
		return id;
	}) as any);
	spyOn(globalThis, "clearTimeout").mockImplementation(((timer: number) => pending.delete(timer)) as any);
	return {
		flush() {
			for (const [id, callback] of pending) {
				pending.delete(id);
				callback();
			}
		},
	};
}

// Isolate the process-wide singleton without relying on the cleanup under test.
// Keep its identity: the imported module and prototype patches hold this object.
beforeEach(() => {
	Object.assign((globalThis as any).__foldRunsState, {
		level: "folded",
		busy: false,
		broken: undefined,
		overrides: new Map(),
		promptedCalls: new Set(),
		tui: undefined,
		getTheme: undefined,
		warn: undefined,
		warningTimer: undefined,
	});
});

afterEach(async () => {
	for (const shutdown of shutdowns.splice(0)) await shutdown();
	mock.restore();
});

test.each(["quit", "reload", "new", "resume", "fork"])("rendering after %s never accesses the stale context or warns", async (reason) => {
	const clock = timers();
	const old = runtime();
	await old.start();
	expect(old.assistant.render(100).join("\n")).toContain("reasoning");
	await old.shutdown(reason);
	expect(old.assistant.render(100)).toEqual(["original assistant"]);
	expect(() => clock.flush()).not.toThrow();
	expect(old.ui.notify).not.toHaveBeenCalled();
});

test("a queued failure warning is cancelled when the session shuts down", async () => {
	const clock = timers();
	const old = runtime();
	await old.start();
	old.assistant.contentContainer = undefined as any;
	expect(old.assistant.render(100)).toEqual(["original assistant"]);
	expect(old.ui.notify).not.toHaveBeenCalled();
	await old.shutdown();
	expect(() => clock.flush()).not.toThrow();
	expect(old.ui.notify).not.toHaveBeenCalled();
});

test("replacement captures its own TUI without receiving the old warning", async () => {
	const clock = timers();
	const old = runtime();
	await old.start();
	old.assistant.contentContainer = undefined as any;
	old.assistant.render(100);
	await old.shutdown();

	const next = runtime();
	await next.start();
	const oldRenderCount = old.tui.requestRender.mock.calls.length;
	clock.flush();
	expect(next.ui.notify).not.toHaveBeenCalled();
	expect(old.tui.requestRender).toHaveBeenCalledTimes(oldRenderCount);
	expect(next.tui.requestRender).toHaveBeenCalled();
	expect(next.assistant.render(100).join("\n")).toContain("reasoning");
});

test.each(["print", "json", "rpc"])("a %s replacement leaves rendering unpatched in effect", async (mode) => {
	const clock = timers();
	const old = runtime();
	await old.start();
	await old.shutdown();
	const next = runtime(mode);
	await next.start();
	expect(old.assistant.render(100)).toEqual(["original assistant"]);
	expect(next.assistant.render(100)).toEqual(["original assistant"]);
	expect(() => clock.flush()).not.toThrow();
	expect(next.tui.requestRender).not.toHaveBeenCalled();
});

test("an active session still warns once and falls back if component internals change", async () => {
	const clock = timers();
	const current = runtime();
	await current.start();
	current.assistant.contentContainer = undefined as any;
	expect(current.assistant.render(100)).toEqual(["original assistant"]);
	clock.flush();
	expect(current.ui.notify).toHaveBeenCalledWith(
		"fold-runs disabled (AssistantMessageComponent internals changed). Pi's internals may have changed; see fold-runs.ts.",
		"warning",
	);
	expect(current.assistant.render(100)).toEqual(["original assistant"]);
	clock.flush();
	expect(current.ui.notify).toHaveBeenCalledTimes(1);
});
