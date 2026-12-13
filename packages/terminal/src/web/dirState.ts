// The panel's per-directory state (open or closed, height), kept as a bounded map in storage, plus the last-used values a
// directory without a record starts from. No DOM or web-package imports: tests pass an in-memory storage.

export interface DirState {
	open: boolean;
	height: number;
}

/** Directories remembered; the least recently used are dropped beyond this. */
export const MAX_DIRS = 100;

export interface DirStoreKeys {
	/** JSON map of cwd -> DirState; insertion order is recency (the last entry is the most recently used). */
	dirs: string;
	/** Last used open state: "open" or "closed". */
	open: string;
	/** Last used height, in pixels. */
	height: string;
}

export interface DirStore {
	/** The directory's record, else the last used values (also what `get()` with no directory returns). */
	get(cwd?: string): DirState;
	/** Saves `state` as the last used and, given a directory, as its most recent record. Re-reads first: other tabs write too. */
	set(cwd: string | undefined, state: DirState): void;
}

const valid = (v: unknown): v is DirState => {
	const r = v as Partial<DirState> | null;
	return typeof r === "object" && r !== null && typeof r.open === "boolean" && typeof r.height === "number" && Number.isFinite(r.height) && r.height > 0;
};

/** Missing, corrupt or malformed data (and entries) yield what is usable, never a throw. */
function parse(raw: string | null): Map<string, DirState> {
	const map = new Map<string, DirState>();
	let data: unknown;
	try {
		data = JSON.parse(raw ?? "null");
	} catch {
		return map;
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) return map;
	for (const [cwd, v] of Object.entries(data)) if (valid(v)) map.set(cwd, { open: v.open, height: v.height });
	return map;
}

export function createDirStore(storage: Pick<Storage, "getItem" | "setItem">, keys: DirStoreKeys, defaultHeight: number): DirStore {
	const lastUsed = (): DirState => {
		const h = Number(storage.getItem(keys.height));
		return { open: storage.getItem(keys.open) === "open", height: Number.isFinite(h) && h > 0 ? h : defaultHeight };
	};
	return {
		get: (cwd) => (cwd === undefined ? undefined : parse(storage.getItem(keys.dirs)).get(cwd)) ?? lastUsed(),
		set(cwd, { open, height }) {
			storage.setItem(keys.open, open ? "open" : "closed");
			storage.setItem(keys.height, String(height));
			if (cwd === undefined) return;
			const map = parse(storage.getItem(keys.dirs));
			map.delete(cwd);
			map.set(cwd, { open, height });
			while (map.size > MAX_DIRS) map.delete(map.keys().next().value!);
			storage.setItem(keys.dirs, JSON.stringify(Object.fromEntries(map)));
		},
	};
}
