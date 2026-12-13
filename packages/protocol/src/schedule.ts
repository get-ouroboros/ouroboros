// agy's `schedule` tool: parse its input and describe it in words. Pure, shared by the backend and the page.

type ScheduleBase = {
	/** What agy is sent when it fires. */
	prompt?: string;
	/** Input keys the chosen kind does not use (including fields of the other kind). */
	rest: Record<string, unknown>;
};
export type ScheduleCall =
	| (ScheduleBase & {
			kind: "timer";
			/** One-shot timer delay. */
			seconds: number;
			/** Cancel condition ("any" or a sender id); omitted for "never". */
			until?: string;
	  })
	| (ScheduleBase & {
			kind: "cron";
			/** Cron expression, as sent (with any CRON_TZ=/TZ= prefix). */
			cron: string;
			maxRuns?: number;
			daemon?: boolean;
			exact?: boolean;
	  });

const TIMER_KEYS = ["DurationSeconds", "TimerCondition"];
const CRON_KEYS = ["CronExpression", "MaxIterations", "IsDaemon", "ExactTiming"];

/** Models sometimes JSON-quote a string value ("\"timer check\""): unwrap it. */
function unquote(v: unknown): unknown {
	if (typeof v !== "string") return v;
	const t = v.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		try {
			const p: unknown = JSON.parse(t);
			if (typeof p === "string") return p;
		} catch {
			// not valid JSON: keep it as is
		}
	}
	return v;
}

function num(v: unknown): number | undefined {
	v = unquote(v);
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? n : undefined;
}

function bool(v: unknown): boolean | undefined {
	v = unquote(v);
	if (typeof v === "boolean") return v;
	if (typeof v === "string") {
		const t = v.trim().toLowerCase();
		if (t === "true") return true;
		if (t === "false") return false;
	}
	return undefined;
}

function text(v: unknown): string | undefined {
	v = unquote(v);
	return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** The schedule call behind a tool input; undefined unless it has a usable DurationSeconds or CronExpression. */
export function parseScheduleInput(input: unknown): ScheduleCall | undefined {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
	const o = input as Record<string, unknown>;
	const seconds = num(o.DurationSeconds);
	const cron = text(o.CronExpression)?.trim();
	const prompt = text(o.Prompt);
	const base = (consumed: string[]) => {
		const rest: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(o)) if (k !== "Prompt" && !consumed.includes(k)) rest[k] = v;
		return { rest, ...(prompt !== undefined ? { prompt } : {}) };
	};
	if (cron && !(seconds !== undefined && seconds > 0)) {
		// A zero DurationSeconds beside a cron is agy's "no timer" and is consumed silently.
		const call: ScheduleCall = { kind: "cron", cron, ...base(seconds === 0 ? [...CRON_KEYS, "DurationSeconds"] : CRON_KEYS) };
		const max = num(o.MaxIterations);
		if (max !== undefined && max > 0) call.maxRuns = Math.floor(max);
		const daemon = bool(o.IsDaemon);
		if (daemon !== undefined) call.daemon = daemon;
		const exact = bool(o.ExactTiming);
		if (exact !== undefined) call.exact = exact;
		return call;
	}
	if (seconds === undefined) return undefined;
	const call: ScheduleCall = { kind: "timer", seconds: Math.max(0, seconds), ...base(TIMER_KEYS) };
	const until = text(o.TimerCondition)?.trim();
	if (until && until.toLowerCase() !== "never") call.until = until.toLowerCase() === "any" ? "any" : until;
	return call;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (n: number) => String(n).padStart(2, "0");
const DESCRIPTORS: Record<string, string> = { "@hourly": "hourly", "@daily": "daily", "@midnight": "daily", "@weekly": "weekly", "@monthly": "monthly", "@yearly": "yearly", "@annually": "yearly" };

const int = (s: string, max: number) => (/^\d{1,2}$/.test(s) && Number(s) <= max ? Number(s) : undefined);

/** Lowercase words for common cron shapes ("every 5 minutes", "daily at 09:00"); undefined for anything else. */
export function describeCron(expr: string): string | undefined {
	let e = expr.trim();
	let zone = "";
	const tz = /^(?:CRON_TZ|TZ)=(\S+)\s+/.exec(e);
	if (tz) {
		zone = ` (${tz[1]})`;
		e = e.slice(tz[0].length).trim();
	}
	const every = /^@every\s+(\S+)$/i.exec(e);
	if (every) return `every ${every[1]}${zone}`;
	const desc = DESCRIPTORS[e.toLowerCase()];
	if (desc) return desc + zone;
	const f = e.split(/\s+/);
	if (f.length !== 5) return undefined;
	const [m, h, dom, mon, dow] = f;
	if (dom !== "*" || mon !== "*") return undefined;
	if (h === "*" && dow === "*") {
		if (m === "*") return `every minute${zone}`;
		const step = /^\*\/(\d+)$/.exec(m);
		if (step && Number(step[1]) > 0) return `${Number(step[1]) === 1 ? "every minute" : `every ${Number(step[1])} minutes`}${zone}`;
		const mm = int(m, 59);
		if (mm !== undefined) return `hourly at :${pad(mm)}${zone}`;
		return undefined;
	}
	const mm = int(m, 59);
	if (mm === undefined) return undefined;
	const hstep = /^\*\/(\d+)$/.exec(h);
	if (hstep && dow === "*" && mm === 0 && Number(hstep[1]) > 0) return `${Number(hstep[1]) === 1 ? "every hour" : `every ${Number(hstep[1])} hours`}${zone}`;
	const hh = int(h, 23);
	if (hh === undefined) return undefined;
	const at = `${pad(hh)}:${pad(mm)}`;
	if (dow === "*") return `daily at ${at}${zone}`;
	if (dow === "1-5") return `weekdays at ${at}${zone}`;
	const d = int(dow, 7);
	if (d !== undefined) return `every ${DAYS[d % 7]} at ${at}${zone}`;
	return undefined;
}

/** "8 s", "1 min 30 s", "10 min", "1 h 30 min", "2 h". */
export function formatSeconds(n: number): string {
	const t = Math.max(0, Math.round(n));
	const h = Math.floor(t / 3600);
	const m = Math.floor((t % 3600) / 60);
	const s = t % 60;
	if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
	if (m > 0) return s > 0 ? `${m} min ${s} s` : `${m} min`;
	return `${s} s`;
}

/** The one-line row summary of a schedule tool input, at most 100 characters; undefined if it is not a schedule. */
export function scheduleSummary(input: unknown): string | undefined {
	const call = parseScheduleInput(input);
	if (!call) return undefined;
	let head: string;
	if (call.kind === "timer") head = `In ${formatSeconds(call.seconds)}`;
	else {
		const d = describeCron(call.cron);
		head = d ? d[0].toUpperCase() + d.slice(1) : `Cron ${call.cron}`;
		if (call.maxRuns === 1) head += ", once";
		else if (call.maxRuns) head += `, ${call.maxRuns} times`;
	}
	const prompt = call.prompt?.replace(/\s+/g, " ").trim();
	const s = prompt ? `${head}: ${prompt}` : head;
	return s.length > 100 ? `${s.slice(0, 99)}…` : s;
}

/** "fires in 0:07", "fires in 12:05", "fires in 1:02:03" (with another prefix in place of "fires in"). */
export function countdownText(msLeft: number, prefix = "fires in"): string {
	const t = Math.max(0, Math.ceil(msLeft / 1000));
	const h = Math.floor(t / 3600);
	const m = Math.floor((t % 3600) / 60);
	const s = t % 60;
	return `${prefix} ${h > 0 ? `${h}:${pad(m)}` : String(m)}:${pad(s)}`;
}
