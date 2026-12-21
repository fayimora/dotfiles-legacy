import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claudeUsage, fields, futureReset, QUOTA_THRESHOLD, RESET_BUFFER_MS, windowReport, type Window } from "./reports.ts";

const SUCCESS_TTL_MS = 30_000;
const FAILURE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

export type ClaudeAccount = { token: string; expiresAt: number; cacheKey: string };
export type Reading = { windows: Window[]; error?: string };
type Snapshot = Reading & { checkedAt: number; observedAt: number };

export async function claudeAccount(ctx: ExtensionContext): Promise<ClaudeAccount | undefined> {
	try {
		const auth = await ctx.modelRegistry.getProviderAuth("pi-claude-cli");
		if (auth?.source !== "Claude Code CLI" || process.env.CLAUDE_CODE_OAUTH_TOKEN) return;
		// A custom launcher may select a different account than the one in this file.
		const executable = auth.env?.PI_CLAUDE_CLI_COMMAND ?? process.env.PI_CLAUDE_CLI_COMMAND;
		if (executable?.trim() && executable.trim() !== "claude") return;
		const override = auth.env?.PI_CLAUDE_CLI_CONFIG_DIR ?? process.env.PI_CLAUDE_CLI_CONFIG_DIR;
		const config = override?.trim() || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
		if (!isAbsolute(config)) return;
		const path = join(config, ".credentials.json");
		const oauth = fields(JSON.parse(readFileSync(path, "utf8"))?.claudeAiOauth);
		const token = oauth?.accessToken;
		if (typeof token !== "string" || !token || typeof oauth.expiresAt !== "number") return;
		// Do not let a cached quota follow a different login. Rotation starts a fresh cache.
		return { token, expiresAt: oauth.expiresAt, cacheKey: createHash("sha256").update(token).digest("hex") };
	} catch {
		return;
	}
}

export async function fetchClaude(account: ClaudeAccount, signal: AbortSignal): Promise<Reading> {
	if (account.expiresAt <= Date.now()) return { windows: [], error: "Claude Code's saved OAuth token expired" };
	try {
		const response = await fetch(USAGE_URL, {
			headers: { authorization: `Bearer ${account.token}`, "anthropic-beta": "oauth-2025-04-20", accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
		});
		if (!response.ok) return { windows: [], error: `Anthropic usage HTTP ${response.status}` };
		const windows = claudeUsage(await response.json());
		if (windows.length > 0) return { windows };
		return { windows: [], error: "Anthropic returned no quota windows" };
	} catch {
		return { windows: [], error: "Anthropic usage lookup failed" };
	}
}

export class ClaudeCache {
	constructor(private directory: string, private fetchUsage = fetchClaude, private now = Date.now) {}

	read(account: ClaudeAccount): Snapshot | undefined {
		try {
			const row = fields(JSON.parse(readFileSync(this.path(account), "utf8")));
			if (!row || typeof row.checkedAt !== "number" || typeof row.observedAt !== "number" || !Array.isArray(row.windows)) return;
			const windows = row.windows.flatMap((value: unknown) => {
				const window = fields(value);
				const parsed = typeof window?.name === "string" && windowReport(window.name, window.used, window.reset);
				return parsed ? [parsed] : [];
			});
			return { checkedAt: row.checkedAt, observedAt: row.observedAt, windows, error: typeof row.error === "string" ? row.error : undefined };
		} catch {
			return;
		}
	}

	record(account: ClaudeAccount, windows: Window[], observedAt: number): void {
		const cached = this.read(account);
		if (!windows.length || (cached && observedAt < cached.observedAt)) return;
		const updated = new Map(cached?.windows.map((window) => [window.name, window]));
		for (const window of windows) updated.set(window.name, window);
		this.write(account, {
			...cached,
			windows: this.keepCoolingDown(cached, [...updated.values()]),
			checkedAt: cached?.checkedAt ?? 0,
			observedAt,
		});
	}

	async refresh(account: ClaudeAccount, signal: AbortSignal, freshAfter = 0): Promise<Reading> {
		const reusable = (row: Snapshot | undefined) => row && row.checkedAt >= freshAfter
			&& this.now() - row.checkedAt < (row.error ? FAILURE_TTL_MS : SUCCESS_TTL_MS);
		let cached = this.read(account);
		if (cached && reusable(cached)) return cached;
		const lock = `${this.path(account)}.lock`;
		let locked = false;
		try {
			mkdirSync(this.directory, { recursive: true, mode: 0o700 });
			for (let attempt = 0; attempt < 27; attempt++) {
				if (signal.aborted) return { windows: [] };
				try {
					mkdirSync(lock, { mode: 0o700 });
					locked = true;
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					// The request is bounded to five seconds. Recover a lease left by an exited process.
					try { if (statSync(lock).mtimeMs + 30_000 < Date.now()) rmdirSync(lock); } catch { /* Gone or busy. */ }
				}
				await sleep(200, undefined, { signal });
				cached = this.read(account);
				if (cached && reusable(cached)) return cached;
			}
			if (!locked) return { windows: cached?.windows ?? [], error: "Claude Code usage refresh is busy" };
		} catch {
			// Sharing the cache is optional; it must never block a model request.
		}
		try {
			if (signal.aborted) return { windows: [] };
			cached = this.read(account);
			if (cached && reusable(cached)) return cached;
			const startedAt = this.now();
			const reading = await this.fetchUsage(account, signal);
			if (signal.aborted) return { windows: [] };
			cached = this.read(account);
			const newer = cached && cached.observedAt > startedAt;
			const windows = newer || reading.error ? cached?.windows ?? [] : this.keepCoolingDown(cached, reading.windows);
			const row = { windows, error: reading.error, checkedAt: startedAt, observedAt: newer || reading.error ? cached?.observedAt ?? 0 : startedAt };
			this.write(account, row);
			return row;
		} finally {
			if (locked) {
				try { rmdirSync(lock); } catch { /* Another process may have retired a stale lease. */ }
			}
		}
	}

	private keepCoolingDown(cached: Snapshot | undefined, windows: Window[]): Window[] {
		const now = this.now();
		const updated = new Map(windows.map((window) => [window.name, window]));
		for (const previous of cached?.windows ?? []) {
			if (previous.used < QUOTA_THRESHOLD || futureReset(previous.reset + RESET_BUFFER_MS, now) === undefined) continue;
			const next = updated.get(previous.name);
			if (!next || next.used < QUOTA_THRESHOLD || next.reset < previous.reset) updated.set(previous.name, previous);
		}
		return [...updated.values()];
	}

	private path(account: ClaudeAccount): string {
		return join(this.directory, `${account.cacheKey}.json`);
	}

	private write(account: ClaudeAccount, row: Snapshot): void {
		const path = this.path(account);
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			mkdirSync(this.directory, { recursive: true, mode: 0o700 });
			writeFileSync(temporary, JSON.stringify(row), { mode: 0o600, flag: "wx" });
			renameSync(temporary, path);
		} catch {
			try { unlinkSync(temporary); } catch { /* No temporary file. */ }
		}
	}
}
