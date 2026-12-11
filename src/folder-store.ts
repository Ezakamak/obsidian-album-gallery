import { App, TFile, TFolder, normalizePath } from 'obsidian';
import {
	ALBUM_NOTE_NAME,
	albumNoteFrontmatter,
	baseName,
	isFolderMediaName,
	isInsideFolder,
	isTrivialAlbumNote,
	joinPath,
	parentPath,
	parseAlbumNote,
	planFolderMigration,
	sanitizeFolderName,
	uniqueChildName,
	type AlbumNoteData,
} from './folder-albums';
import { DEFAULT_ALBUM_ROOT, type GalleryAlbum, type GalleryDocument, type GalleryImage } from './model';

/**
 * Albums of a version 3 gallery, read from the vault. Objects are kept
 * between reads so work in progress (an upload, an import) is never lost when
 * the vault changes underneath; album.md is written only when its content
 * really changes.
 */
export class FolderAlbumStore {
	private readonly albums = new Map<string, GalleryAlbum>();
	private readonly images = new Map<string, GalleryImage>();
	/** Notes whose frontmatter has been read (or that did not exist yet). */
	private readonly loadedNotes = new Set<string>();
	/** Folders the plugin owns: their album.md is written even when it is trivial. */
	private readonly ownedFolders = new Set<string>();
	/** Albums created in memory whose folder is not in the vault yet. */
	private readonly pending = new Map<string, GalleryAlbum>();
	private readonly written = new Map<string, string>();
	private saveTimer: number | null = null;
	private saving: Promise<void> = Promise.resolve();

	constructor(private readonly app: App, private readonly document: GalleryDocument) {}

	get root(): string {
		return normalizePath(this.document.root ?? DEFAULT_ALBUM_ROOT);
	}

	isLinked(album: GalleryAlbum): boolean {
		return (this.document.linkedFolders ?? []).includes(album.id);
	}

	/** Current albums: subfolders of the root, then linked folders. */
	read(): GalleryAlbum[] {
		const folders: TFolder[] = [];
		const root = this.app.vault.getFolderByPath(this.root);
		if (root) {
			for (const child of root.children) {
				if (child instanceof TFolder && !child.name.startsWith('.')) folders.push(child);
			}
			folders.sort((left, right) => left.name.localeCompare(right.name));
		}
		for (const path of this.document.linkedFolders ?? []) {
			const folder = this.app.vault.getFolderByPath(path);
			if (folder && !folders.includes(folder)) folders.push(folder);
		}

		const result: GalleryAlbum[] = [];
		const seen = new Set<string>();
		for (const folder of folders) {
			result.push(this.readFolder(folder));
			seen.add(folder.path);
			this.pending.delete(folder.path);
		}
		for (const [path, album] of this.pending) {
			if (!seen.has(path)) result.push(album);
		}
		for (const path of Array.from(this.albums.keys())) {
			if (!seen.has(path) && !this.pending.has(path)) this.albums.delete(path);
		}
		return result;
	}

	private readFolder(folder: TFolder): GalleryAlbum {
		const notePath = joinPath(folder.path, ALBUM_NOTE_NAME);
		const noteFile = this.app.vault.getFileByPath(notePath);
		const cache = noteFile ? this.app.metadataCache.getFileCache(noteFile) : null;
		// A note the metadata cache has not indexed yet must not be overwritten.
		const noteReady = !noteFile || cache !== null;
		const note: AlbumNoteData = parseAlbumNote(cache?.frontmatter);
		const firstRead = noteReady && !this.loadedNotes.has(notePath);

		let album = this.albums.get(folder.path);
		if (!album) {
			const created = noteFile?.stat.ctime ?? Date.now();
			album = { id: folder.path, name: folder.name, images: [], createdAt: created, updatedAt: created };
			this.albums.set(folder.path, album);
		}
		album.name = folder.name;
		// Images added in memory (an import) are adopted by path.
		for (const image of album.images) if (!this.images.has(image.path)) this.images.set(image.path, image);

		const files = folder.children
			.filter((child): child is TFile => child instanceof TFile && isFolderMediaName(child.name))
			.sort((left, right) => left.name.localeCompare(right.name));
		album.images = files.map((file) => {
			let image = this.images.get(file.path);
			if (!image) {
				image = { id: file.path, path: file.path, name: file.name, addedAt: file.stat.ctime };
				this.images.set(file.path, image);
			}
			image.name = file.name;
			if (firstRead) {
				const photo = note.photos[file.name];
				if (photo?.added !== undefined) image.addedAt = photo.added;
				if (photo?.study && !image.study) image.study = photo.study;
			}
			return image;
		});

		if (firstRead) {
			if (note.kind !== 'standard') album.kind = note.kind;
			if (note.studyAccountId) album.studyAccountId = note.studyAccountId;
			if (note.cover) {
				const cover = album.images.find((image) => image.name === note.cover);
				if (cover) album.coverImageId = cover.id;
			}
			this.loadedNotes.add(notePath);
			if (noteFile) this.written.set(notePath, this.noteKey(album));
		}
		return album;
	}

	/** Creates `root/<name>` with its album.md and returns the album's id (its path). */
	async createAlbum(name: string, extra: Partial<GalleryAlbum> = {}): Promise<string> {
		await this.ensureFolder(this.root);
		const folderName = uniqueChildName(sanitizeFolderName(name), this.childNames(this.root));
		const path = joinPath(this.root, folderName);
		await this.ensureFolder(path);
		const now = Date.now();
		const album: GalleryAlbum = { id: path, name: folderName, images: [], createdAt: now, updatedAt: now, ...extra };
		this.albums.set(path, album);
		this.ownedFolders.add(path);
		this.loadedNotes.add(joinPath(path, ALBUM_NOTE_NAME));
		await this.writeNote(album);
		return path;
	}

	/**
	 * An album that exists only in memory until the next save creates its
	 * folder. Used where the caller cannot wait (the Study album).
	 */
	addPendingAlbum(name: string, extra: Partial<GalleryAlbum>): GalleryAlbum {
		const path = joinPath(this.root, sanitizeFolderName(name));
		const existing = this.albums.get(path);
		if (existing) {
			Object.assign(existing, extra);
			this.ownedFolders.add(path);
			return existing;
		}
		const now = Date.now();
		const album: GalleryAlbum = { id: path, name: baseName(path), images: [], createdAt: now, updatedAt: now, ...extra };
		this.albums.set(path, album);
		this.pending.set(path, album);
		this.ownedFolders.add(path);
		if (!this.app.vault.getFileByPath(joinPath(path, ALBUM_NOTE_NAME))) this.loadedNotes.add(joinPath(path, ALBUM_NOTE_NAME));
		return album;
	}

	/** Puts albums prepared elsewhere (a migration) under the store's care. */
	adopt(albums: GalleryAlbum[]): void {
		for (const album of albums) {
			this.albums.set(album.id, album);
			this.ownedFolders.add(album.id);
			this.loadedNotes.add(joinPath(album.id, ALBUM_NOTE_NAME));
			for (const image of album.images) this.images.set(image.path, image);
		}
	}

	async renameAlbum(album: GalleryAlbum, name: string): Promise<string> {
		const folder = this.app.vault.getFolderByPath(album.id);
		if (!folder) throw new Error('Albüm klasörü bulunamadı.');
		const parent = parentPath(folder.path);
		const siblings = this.childNames(parent).filter((child) => child !== folder.name);
		const nextName = uniqueChildName(sanitizeFolderName(name), siblings);
		const nextPath = joinPath(parent, nextName);
		if (nextPath === folder.path) return folder.path;
		await this.flush();
		await this.app.fileManager.renameFile(folder, nextPath);
		this.moveKeys(folder.path, nextPath);
		const linked = this.document.linkedFolders ?? [];
		const index = linked.indexOf(folder.path);
		if (index >= 0) linked[index] = nextPath;
		return nextPath;
	}

	/** Trashes an album folder under the root; a linked folder is only unlinked. */
	async removeAlbum(album: GalleryAlbum): Promise<'unlinked' | 'trashed'> {
		if (this.isLinked(album)) {
			this.document.linkedFolders = (this.document.linkedFolders ?? []).filter((path) => path !== album.id);
			this.albums.delete(album.id);
			return 'unlinked';
		}
		const folder = this.app.vault.getFolderByPath(album.id);
		if (folder) await this.app.fileManager.trashFile(folder);
		this.albums.delete(album.id);
		this.pending.delete(album.id);
		return 'trashed';
	}

	linkFolder(folder: TFolder): boolean {
		if (isInsideFolder(folder.path, this.root) && parentPath(folder.path) === this.root) return false;
		const linked = this.document.linkedFolders ?? [];
		if (linked.includes(folder.path)) return false;
		this.document.linkedFolders = [...linked, folder.path];
		return true;
	}

	forgetImage(path: string): void {
		this.images.delete(path);
	}

	async ensureFolder(path: string): Promise<TFolder> {
		const normalized = normalizePath(path);
		let current = '';
		for (const segment of normalized.split('/')) {
			current = current ? `${current}/${segment}` : segment;
			if (!this.app.vault.getAbstractFileByPath(current)) await this.app.vault.createFolder(current);
		}
		const folder = this.app.vault.getFolderByPath(normalized);
		if (!folder) throw new Error('Albüm klasörü oluşturulamadı.');
		return folder;
	}

	/** Writes changed album.md notes a moment later, coalescing bursts. */
	scheduleSave(albums: GalleryAlbum[]): void {
		if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			this.saving = this.saving.then(() => this.saveAll(albums)).catch((error) => console.error('Album Gallery could not save album.md', error));
		}, 400);
	}

	async flush(albums?: GalleryAlbum[]): Promise<void> {
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
			this.saving = this.saving.then(() => this.saveAll(albums ?? Array.from(this.albums.values())));
		}
		await this.saving;
	}

	async saveAll(albums: GalleryAlbum[]): Promise<void> {
		for (const album of albums) await this.writeNote(album);
	}

	private async writeNote(album: GalleryAlbum): Promise<void> {
		const notePath = joinPath(album.id, ALBUM_NOTE_NAME);
		if (!this.loadedNotes.has(notePath)) return;
		const frontmatter = albumNoteFrontmatter(album, (path) => this.app.vault.getFileByPath(path)?.stat.ctime ?? null);
		const key = JSON.stringify(frontmatter);
		if (this.written.get(notePath) === key) return;
		let note = this.app.vault.getFileByPath(notePath);
		if (!note && isTrivialAlbumNote(frontmatter) && !this.ownedFolders.has(album.id)) return;
		if (!note) {
			await this.ensureFolder(album.id);
			note = await this.app.vault.create(notePath, `---\n---\n\n# ${album.name}\n\nAlbum Gallery bu klasörü albüm olarak gösterir. Fotoğrafları bu klasöre koyabilirsin.\n`);
		}
		await this.app.fileManager.processFrontMatter(note, (current: Record<string, unknown>) => {
			for (const key of ['album-gallery', 'kind', 'study-account', 'cover', 'photos']) delete current[key];
			Object.assign(current, frontmatter);
		});
		this.written.set(notePath, key);
		this.pending.delete(album.id);
	}

	private noteKey(album: GalleryAlbum): string {
		return JSON.stringify(albumNoteFrontmatter(album, (path) => this.app.vault.getFileByPath(path)?.stat.ctime ?? null));
	}

	private childNames(path: string): string[] {
		const folder = path === '' ? this.app.vault.getRoot() : this.app.vault.getFolderByPath(path);
		return folder ? folder.children.map((child) => child.name) : [];
	}

	private moveKeys(from: string, to: string): void {
		const album = this.albums.get(from);
		if (album) {
			this.albums.delete(from);
			album.id = to;
			album.name = baseName(to);
			this.albums.set(to, album);
		}
		for (const [path, image] of Array.from(this.images)) {
			if (!isInsideFolder(path, from)) continue;
			this.images.delete(path);
			const nextPath = `${to}${path.slice(from.length)}`;
			const wasCover = album?.coverImageId === image.id;
			image.path = nextPath;
			if (image.id === path) image.id = nextPath;
			if (wasCover && album) album.coverImageId = image.id;
			this.images.set(nextPath, image);
		}
		for (const set of [this.loadedNotes, this.ownedFolders]) {
			for (const path of Array.from(set)) {
				if (!isInsideFolder(path, from)) continue;
				set.delete(path);
				set.add(`${to}${path.slice(from.length)}`);
			}
		}
		for (const [path, key] of Array.from(this.written)) {
			if (!isInsideFolder(path, from)) continue;
			this.written.delete(path);
			this.written.set(`${to}${path.slice(from.length)}`, key);
		}
	}
}

export interface FolderMigrationResult {
	albums: GalleryAlbum[];
	moved: number;
	missing: number;
	oldParents: Set<string>;
}

/**
 * Moves every photo of a version 2 gallery into `root/<album name>/` with the
 * file manager (so links in notes follow) and writes each album.md. The
 * document's image paths are updated as files move, and `checkpoint` runs
 * after each album so the caller can save a consistent version 2 file.
 * Photos whose file is missing are left out and counted.
 */
export async function migrateToFolderAlbums(
	app: App,
	document: GalleryDocument,
	root: string,
	checkpoint: () => Promise<void>,
): Promise<FolderMigrationResult> {
	const store = new FolderAlbumStore(app, { ...document, version: 3, root, linkedFolders: [] });
	await store.ensureFolder(root);
	const childrenOf = (path: string): string[] => app.vault.getFolderByPath(path)?.children.map((child) => child.name) ?? [];
	const plans = planFolderMigration(document.albums, root, childrenOf);
	const oldParents = new Set<string>();
	let moved = 0;
	let missing = 0;
	for (const plan of plans) {
		const album = document.albums.find((candidate) => candidate.id === plan.albumId);
		if (!album) continue;
		await store.ensureFolder(plan.folder);
		for (const move of plan.moves) {
			const image = album.images.find((candidate) => candidate.id === move.imageId);
			const file = app.vault.getFileByPath(move.from);
			if (!image || !file) { missing += 1; continue; }
			oldParents.add(parentPath(move.from));
			await app.fileManager.renameFile(file, move.to);
			image.path = move.to;
			image.name = baseName(move.to);
			moved += 1;
		}
		await checkpoint();
	}

	const albums: GalleryAlbum[] = [];
	for (const plan of plans) {
		const album = document.albums.find((candidate) => candidate.id === plan.albumId);
		if (!album) continue;
		album.images = album.images.filter((image) => app.vault.getFileByPath(image.path) !== null);
		album.id = plan.folder;
		album.name = baseName(plan.folder);
		for (const image of album.images) {
			const wasCover = album.coverImageId === image.id;
			image.id = image.path;
			if (wasCover) album.coverImageId = image.id;
		}
		albums.push(album);
	}
	store.adopt(albums);
	await store.saveAll(albums);
	return { albums, moved, missing, oldParents };
}
