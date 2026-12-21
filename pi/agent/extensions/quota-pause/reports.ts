export type Window = { name: string; used: number; reset: number };

export const QUOTA_THRESHOLD = 97;
export const RESET_BUFFER_MS = 10 * 60_000;
const CLAUDE_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"];
const MAX_RESET_MS = 32 * 24 * 60 * 60_000;
const QUOTA_ERROR = /\b(?:subscription_sharing_usage_limit_exceeded|usage_limit_reached|usage_limit_exceeded|quota_exceeded|resource_exhausted|(?:chatgpt |subscription )?usage limit|(?:subscription |plan )quota)\b/i;

type Fields = Record<string, unknown>;

export function fields(value: unknown): Fields | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

export function resetTime(value: unknown): number | undefined {
	if (typeof value === "string") {
		if (/^\d{10}(?:\.\d+)?$|^\d{13}$/.test(value)) value = Number(value);
		else if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) value = Date.parse(value);
	}
	if (typeof value !== "number" || !Number.isFinite(value) || value < 1_000_000_000) return;
	return value < 100_000_000_000 ? value * 1000 : value;
}

export function windowReport(name: string, used: unknown, reset: unknown): Window | undefined {
	const time = resetTime(reset);
	if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || time === undefined) return;
	return { name, used, reset: time };
}

export function claudeUsage(payload: unknown): Window[] {
	const report = fields(payload);
	return CLAUDE_WINDOWS.flatMap((name) => {
		const data = fields(report?.[name]);
		const window = windowReport(name, data?.utilization, data?.resets_at);
		return window ? [window] : [];
	});
}

export function claudeDiagnostics(payload: unknown): Window[] {
	const report = fields(payload);
	return CLAUDE_WINDOWS.flatMap((name) => {
		const fraction = report?.[`${name}_utilization`];
		const window = typeof fraction === "number" && windowReport(name, fraction * 100, report?.[`${name}_resetsAt`]);
		return window ? [window] : [];
	});
}

export function applies(window: Window, model: string): boolean {
	if (window.name === "seven_day_opus") return /opus/i.test(model);
	if (window.name === "seven_day_sonnet") return /sonnet/i.test(model);
	return true;
}

export function blockingWindow(windows: Window[], model: string, now: number, buffer: number): Window | undefined {
	let latest: Window | undefined;
	for (const window of windows) {
		if (window.used < QUOTA_THRESHOLD || !applies(window, model) || window.reset + buffer <= now || window.reset > now + MAX_RESET_MS) continue;
		if (!latest || window.reset > latest.reset) latest = window;
	}
	return latest;
}

export function futureReset(value: unknown, now: number): number | undefined {
	const reset = resetTime(value);
	if (reset !== undefined && reset > now && reset <= now + MAX_RESET_MS) return reset;
}

export function quotaErrorReset(input: unknown, now: number): number | undefined {
	if (typeof input === "string") {
		if (!QUOTA_ERROR.test(input)) return;
		// Pi can wrap the provider JSON in a status line or append a help link.
		const match = /\b(?:resets?_at|resets?At)["']?\s*[:=]\s*["']?([\dT:.+Z-]+)/i.exec(input);
		return futureReset(match?.[1], now);
	}
	const root = fields(input);
	if (!root) return;
	const error = fields(root.error) ?? fields(fields(root.response)?.error) ?? root;
	if (![error.code, error.type, error.message].some((item) => typeof item === "string" && QUOTA_ERROR.test(item))) return;
	const metadata = fields(error.metadata);
	return futureReset(error.resets_at ?? error.reset_at ?? error.resetsAt ?? metadata?.resets_at, now);
}

export function quotaHeaderReset(headers: Record<string, string>, now: number): number | undefined {
	const unified = futureReset(headers["anthropic-ratelimit-unified-reset"], now);
	if (unified !== undefined) return unified;
	let latest: number | undefined;
	for (const window of ["primary", "secondary"]) {
		const used = Number(headers[`x-codex-${window}-used-percent`]);
		const reset = futureReset(headers[`x-codex-${window}-reset-at`], now);
		if (used >= 100 && reset !== undefined && (latest === undefined || reset > latest)) latest = reset;
	}
	return latest ?? futureReset(headers["x-quota-reset-at"], now);
}
