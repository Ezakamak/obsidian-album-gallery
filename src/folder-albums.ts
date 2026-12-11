// Pure helpers for folder albums: every album is a vault folder and its
// order, cover, Study state and per-photo details live in that folder's
// album.md frontmatter. Nothing here touches the vault, so it can be tested
// in Node.

import { parseStudyMetadata, type GalleryAlbum, type GalleryAlbumKind, type GalleryStudyMetadata } from './model';

export const ALBUM_NOTE_NAME = 'album.md';
export const ALBUM_NOTE_MARKER = 'album-gallery';

const IMAGE_EXTENSIONS = ['avif', 'bmp', 'gif', 'heic', 'heif', 'jpeg', 'jpg', 'png', 'svg', 'tif', 'tiff', 'webp'];
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'webm'];
export const FOLDER_MEDIA_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS]);

/** A photo older than its file by more than this keeps its own date in album.md. */
const ADDED_DRIFT_MS = 5 * 60 * 1000;

export interface AlbumNotePhoto {
	added?: number;
	study?: GalleryStudyMetadata;
}

export interface AlbumNoteData {
	kind: GalleryAlbumKind;
	studyAccountId?: string;
	cover?: string;
	photos: Record<string, AlbumNotePhoto>;
}

export function isFolderMediaName(name: string): boolean {
	const dot = name.lastIndexOf('.');
	return dot > 0 && FOLDER_MEDIA_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/** Turns an album name into a safe single folder name. */
export function sanitizeFolderName(name: string): string {
	const cleaned = name
		.replace(/[\\/:*?"<>|#^[\]]/g, '-')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/^\.+/, '')
		.replace(/[. ]+$/, '');
	return cleaned.slice(0, 120) || 'Albüm';
}

/** Picks `name`, `name 1`, `name 2`… so it does not clash with `taken` (case-insensitive). */
export function uniqueChildName(name: string, taken: Iterable<string>): string {
	const used = new Set(Array.from(taken, (item) => item.toLowerCase()));
	const dot = name.lastIndexOf('.');
	const base = dot > 0 ? name.slice(0, dot) : name;
	const extension = dot > 0 ? name.slice(dot) : '';
	for (let index = 0; ; index += 1) {
		const candidate = index === 0 ? name : `${base} ${index}${extension}`;
		if (!used.has(candidate.toLowerCase())) return candidate;
	}
}

export function joinPath(folder: string, name: string): string {
	return folder === '' || folder === '/' ? name : `${folder}/${name}`;
}

export function baseName(path: string): string {
	return path.split('/').pop() ?? path;
}

export function parentPath(path: string): string {
	const index = path.lastIndexOf('/');
	return index < 0 ? '' : path.slice(0, index);
}

export function isInsideFolder(path: string, folder: string): boolean {
	return folder === '' || path === folder || path.startsWith(`${folder}/`);
}

export function parseAlbumNote(frontmatter: unknown): AlbumNoteData {
	const data: AlbumNoteData = { kind: 'standard', photos: {} };
	if (!isRecord(frontmatter)) return data;
	if (frontmatter.kind === 'ekatech-study-mistakes') data.kind = 'ekatech-study-mistakes';
	const account = readString(frontmatter['study-account']);
	if (account) data.studyAccountId = account;
	const cover = readString(frontmatter.cover);
	if (cover) data.cover = cover;
	if (isRecord(frontmatter.photos)) {
		for (const [name, value] of Object.entries(frontmatter.photos)) {
			if (!isRecord(value)) continue;
			const photo: AlbumNotePhoto = {};
			const added = readTimestamp(value.added);
			if (added !== null) photo.added = added;
			const study = parseStudyMetadata(value.study);
			if (study) photo.study = study;
			data.photos[name] = photo;
		}
	}
	return data;
}

/**
 * The frontmatter album.md should hold for this album. `fileCreated` gives a
 * photo file's creation time so ordinary photos need no entry at all.
 */
export function albumNoteFrontmatter(album: GalleryAlbum, fileCreated: (path: string) => number | null): Record<string, unknown> {
	const frontmatter: Record<string, unknown> = { [ALBUM_NOTE_MARKER]: 1 };
	if (album.kind === 'ekatech-study-mistakes') frontmatter.kind = album.kind;
	if (album.studyAccountId) frontmatter['study-account'] = album.studyAccountId;
	const cover = album.coverImageId ? album.images.find((image) => image.id === album.coverImageId) : undefined;
	if (cover) frontmatter.cover = baseName(cover.path);
	const photos: Record<string, Record<string, unknown>> = {};
	for (const image of [...album.images].sort((left, right) => left.addedAt - right.addedAt)) {
		const entry: Record<string, unknown> = {};
		const created = fileCreated(image.path);
		if (created === null || Math.abs(created - image.addedAt) > ADDED_DRIFT_MS) entry.added = new Date(image.addedAt).toISOString();
		if (image.study) entry.study = { ...image.study };
		if (Object.keys(entry).length > 0) photos[baseName(image.path)] = entry;
	}
	if (Object.keys(photos).length > 0) frontmatter.photos = photos;
	return frontmatter;
}

/** True when album.md would carry nothing beyond the marker. */
export function isTrivialAlbumNote(frontmatter: Record<string, unknown>): boolean {
	return Object.keys(frontmatter).every((key) => key === ALBUM_NOTE_MARKER);
}

export interface MigrationAlbumPlan {
	albumId: string;
	folder: string;
	moves: Array<{ imageId: string; from: string; to: string }>;
}

/**
 * Plans moving a version 2 gallery into `root/<album name>/`. `childrenOf`
 * lists the names already inside a folder. An album whose photos all sit in
 * one folder under `root` already (an interrupted run) keeps that folder.
 */
export function planFolderMigration(
	albums: GalleryAlbum[],
	root: string,
	childrenOf: (folder: string) => string[],
): MigrationAlbumPlan[] {
	const takenFolders = new Set(childrenOf(root));
	const plans: MigrationAlbumPlan[] = [];
	for (const album of albums) {
		const parents = new Set(album.images.map((image) => parentPath(image.path)));
		const [onlyParent] = parents;
		let folder: string;
		if (parents.size === 1 && onlyParent !== undefined && parentPath(onlyParent) === root) {
			folder = onlyParent;
		} else {
			const name = uniqueChildName(sanitizeFolderName(album.name), takenFolders);
			takenFolders.add(name);
			folder = joinPath(root, name);
		}
		const takenFiles = new Set(childrenOf(folder));
		const moves: MigrationAlbumPlan['moves'] = [];
		for (const image of album.images) {
			if (parentPath(image.path) === folder) continue;
			const name = uniqueChildName(baseName(image.path), takenFiles);
			takenFiles.add(name);
			moves.push({ imageId: image.id, from: image.path, to: joinPath(folder, name) });
		}
		plans.push({ albumId: album.id, folder, moves });
	}
	return plans;
}

function readString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readTimestamp(value: unknown): number | null {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string' || value instanceof Date) {
		const time = new Date(value).getTime();
		return Number.isFinite(time) ? time : null;
	}
	return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
