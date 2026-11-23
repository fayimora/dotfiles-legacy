import { afterEach, expect, test } from "bun:test";
import lastReply from "../agent/extensions/last-reply";

type Handler = (...args: any[]) => any;
type Entry = { type: string; timestamp: string; message: { role: string; stopReason?: string } };
const shutdowns: Handler[] = [];

function runtime(branch: Entry[] = []) {
	const handlers = new Map<string, Handler>();
	lastReply({ on: (name: string, handler: Handler) => handlers.set(name, handler) } as never);
	let status: string | undefined;
	const ctx = {
		hasUI: true,
		ui: { theme: { fg: (_color: string, text: string) => text }, setStatus: (_key: string, text?: string) => (status = text) },
		sessionManager: { getBranch: () => branch },
	};
	const emit = (name: string, event: object = {}) => handlers.get(name)?.(event, ctx);
	shutdowns.push(() => emit("session_shutdown"));
	return { emit, status: () => status, branch };
}

const msg = (role: string, stopReason?: string, at = new Date().toISOString()): Entry => ({
	type: "message",
	timestamp: at,
	message: { role, stopReason },
});

afterEach(async () => {
	for (const shutdown of shutdowns.splice(0)) await shutdown();
});

test("a resumed session shows when its last run finished", async () => {
	const r = runtime([msg("user"), msg("assistant", "stop")]);
	await r.emit("session_start");
	expect(r.status()).toMatch(/^✓ .* · just now$/);
});

test("a resumed session that ended on a tool result or abort shows aborted", async () => {
	for (const last of [msg("toolResult"), msg("assistant", "aborted")]) {
		const r = runtime([msg("user"), last]);
		await r.emit("session_start");
		expect(r.status()).toStartWith("✗ aborted ");
	}
});

test("a branch ending on an unanswered prompt shows nothing", async () => {
	const r = runtime([msg("assistant", "stop"), msg("user")]);
	await r.emit("session_start");
	expect(r.status()).toBeUndefined();
});

test("a run moves through working, waiting and done", async () => {
	const r = runtime();
	await r.emit("session_start");
	await r.emit("agent_start");
	expect(r.status()).toStartWith("● working since ");
	await r.emit("ui_prompt_start");
	expect(r.status()).toStartWith("? waiting for you · ");
	await r.emit("ui_prompt_end");
	expect(r.status()).toStartWith("● working since ");
	r.branch.push(msg("assistant", "stop"));
	await r.emit("agent_settled", { aborted: false });
	expect(r.status()).toStartWith("✓ ");
});

test("a dialog opened while idle does not change the status", async () => {
	const r = runtime([msg("assistant", "stop")]);
	await r.emit("session_start");
	const before = r.status();
	await r.emit("ui_prompt_start");
	await r.emit("ui_prompt_end");
	expect(r.status()).toBe(before);
});

test("a run that ends in an API error shows failed", async () => {
	const r = runtime();
	await r.emit("session_start");
	await r.emit("agent_start");
	r.branch.push(msg("assistant", "error"));
	await r.emit("agent_settled", { aborted: false });
	expect(r.status()).toStartWith("✗ failed ");
});
