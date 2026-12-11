// A small in-memory stand-in for the parts of the Obsidian API the folder
// album code uses. Only for scripts/validate-folder-albums.mjs.

export class TAbstractFile {
	constructor(path) { this.path = path; this.name = path.split('/').pop() ?? path; this.parent = null; }
}
export class TFile extends TAbstractFile {
	constructor(path, data, ctime) {
		super(path);
		this.data = data;
		this.stat = { ctime, mtime: ctime, size: typeof data === 'string' ? data.length : data.byteLength };
	}
	get extension() { const dot = this.name.lastIndexOf('.'); return dot > 0 ? this.name.slice(dot + 1) : ''; }
	get basename() { const dot = this.name.lastIndexOf('.'); return dot > 0 ? this.name.slice(0, dot) : this.name; }
}
export class TFolder extends TAbstractFile {
	constructor(path) { super(path); this.children = []; }
}

export function normalizePath(path) {
	return path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
}

function parentOf(path) { const index = path.lastIndexOf('/'); return index < 0 ? '' : path.slice(0, index); }

export function createFakeApp(startTime = Date.UTC(2026, 0, 1)) {
	let clock = startTime;
	const root = new TFolder('');
	root.name = '';
	const entries = new Map([['', root]]);
	const frontmatter = new Map();
	const trashed = [];
	const renames = [];

	const attach = (item) => {
		const parent = entries.get(parentOf(item.path));
		if (!(parent instanceof TFolder)) throw new Error(`Parent folder missing for ${item.path}`);
		if (entries.has(item.path)) throw new Error(`Already exists: ${item.path}`);
		item.parent = parent;
		parent.children.push(item);
		entries.set(item.path, item);
		return item;
	};
	const detach = (item) => {
		item.parent.children = item.parent.children.filter((child) => child !== item);
		entries.delete(item.path);
		if (item instanceof TFolder) for (const child of [...item.children]) detach(child);
	};
	const reattach = (item, path) => {
		const oldPath = item.path;
		item.path = path;
		item.name = path.split('/').pop();
		entries.set(path, item);
		if (frontmatter.has(oldPath)) { frontmatter.set(path, frontmatter.get(oldPath)); frontmatter.delete(oldPath); }
		if (item instanceof TFolder) for (const child of item.children) { entries.delete(child.path); reattach(child, `${path}/${child.name}`); }
	};

	const vault = {
		getRoot: () => root,
		getAbstractFileByPath: (path) => entries.get(normalizePath(path)) ?? null,
		getFileByPath: (path) => { const item = entries.get(normalizePath(path)); return item instanceof TFile ? item : null; },
		getFolderByPath: (path) => { const item = entries.get(normalizePath(path)); return item instanceof TFolder ? item : null; },
		createFolder: async (path) => attach(new TFolder(normalizePath(path))),
		create: async (path, data) => attach(new TFile(normalizePath(path), data, clock += 1000)),
		createBinary: async (path, data) => attach(new TFile(normalizePath(path), data, clock += 1000)),
		modify: async (file, data) => { file.data = data; },
		read: async (file) => file.data,
	};
	const fileManager = {
		renameFile: async (item, newPath) => {
			const path = normalizePath(newPath);
			if (entries.has(path)) throw new Error(`Destination exists: ${path}`);
			if (!(entries.get(parentOf(path)) instanceof TFolder)) throw new Error(`Parent folder missing for ${path}`);
			renames.push([item.path, path]);
			item.parent.children = item.parent.children.filter((child) => child !== item);
			entries.delete(item.path);
			reattach(item, path);
			item.parent = entries.get(parentOf(path));
			item.parent.children.push(item);
		},
		trashFile: async (item) => { trashed.push(item.path); detach(item); },
		processFrontMatter: async (file, mutate) => {
			const current = structuredClone(frontmatter.get(file.path) ?? {});
			mutate(current);
			frontmatter.set(file.path, current);
		},
	};
	const metadataCache = {
		getFileCache: (file) => (frontmatter.has(file.path) ? { frontmatter: structuredClone(frontmatter.get(file.path)) } : (file.indexed === false ? null : {})),
	};
	return {
		app: { vault, fileManager, metadataCache },
		frontmatter, trashed, renames,
		tick: (ms) => { clock += ms; },
		addFile: (path, ctime) => attach(new TFile(path, new ArrayBuffer(4), ctime ?? (clock += 1000))),
		addFolder: (path) => attach(new TFolder(path)),
	};
}
