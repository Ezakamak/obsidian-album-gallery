// Runs the real folder album code (src/folder-albums.ts, src/folder-store.ts)
// against an in-memory vault: folder albums, album.md, linking existing
// folders, renames, and the version 2 → 3 migration.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const fake = resolve('scripts/fixtures/fake-obsidian.mjs');
const folder = await mkdtemp(join(tmpdir(), 'folder-albums-'));
try {
	const result = await build({
		stdin: { contents: "export * from './src/folder-store'; export * from './src/folder-albums'; export * from './src/model'; export { createFakeApp } from 'obsidian';", resolveDir: process.cwd(), loader: 'ts' },
		bundle: true, platform: 'node', format: 'esm', write: false, alias: { obsidian: fake },
		// The store schedules saves with window timers; Node has them on the global object.
		banner: { js: 'const window = globalThis;' },
	});
	const file = join(folder, 'bundle.mjs');
	await writeFile(file, result.outputFiles[0].text);
	// eslint-disable-next-line no-unsanitized/method -- Only our esbuild output in a fresh private temporary directory is imported.
	const api = await import(pathToFileURL(file).href);
	const wait = () => delay(450);

	// Pure helpers.
	assert.equal(api.sanitizeFolderName(' Yaz/Tatili: 2026? '), 'Yaz-Tatili- 2026-');
	assert.equal(api.sanitizeFolderName('...'), 'Albüm');
	assert.equal(api.uniqueChildName('Deniz', ['deniz', 'Deniz 1']), 'Deniz 2');
	assert.equal(api.uniqueChildName('a.jpg', ['A.jpg']), 'a 1.jpg');
	assert.ok(api.isFolderMediaName('x.HEIC') && api.isFolderMediaName('v.mov') && !api.isFolderMediaName('album.md'));
	const roundTrip = api.parseAlbumNote({ 'album-gallery': 1, kind: 'ekatech-study-mistakes', 'study-account': 'acc', cover: 'b.jpg', photos: { 'a.jpg': { added: '2026-01-02T00:00:00.000Z' } } });
	assert.equal(roundTrip.kind, 'ekatech-study-mistakes');
	assert.equal(roundTrip.photos['a.jpg'].added, Date.UTC(2026, 0, 2));

	// Serialization: version 3 keeps albums out of the file; version 2 keeps them in.
	const v3 = api.createFolderGalleryDocument('Galeri');
	v3.albums = [api.createGalleryAlbum('x')];
	const v3Text = JSON.parse(api.serializeGalleryDocument(v3));
	assert.equal(v3Text.version, 3);
	assert.equal(v3Text.root, 'Albümler');
	assert.equal('albums' in v3Text, false);
	const reparsed = api.parseGalleryDocument(api.serializeGalleryDocument({ ...v3, linkedFolders: ['Fotoğraflar', 'Fotoğraflar'] }), 'x');
	assert.deepEqual(reparsed.linkedFolders, ['Fotoğraflar']);
	assert.ok(api.isGalleryDocumentV2(api.serializeGalleryDocument(v3)));
	assert.ok('albums' in JSON.parse(api.serializeGalleryDocument(api.createGalleryDocument('eski'))));

	// Existing folders are albums as they are: nothing copied, nothing written.
	{
		const vault = api.createFakeApp();
		vault.addFolder('Albümler');
		vault.addFolder('Albümler/Deniz');
		vault.addFile('Albümler/Deniz/1.jpg');
		vault.addFile('Albümler/Deniz/2.mov');
		vault.addFile('Albümler/Deniz/not.md');
		vault.addFolder('Albümler/.gizli');
		vault.addFolder('Tatil');
		vault.addFile('Tatil/kum.png');
		const document = api.createFolderGalleryDocument('Galeri');
		const store = new api.FolderAlbumStore(vault.app, document);
		let albums = store.read();
		assert.deepEqual(albums.map((album) => album.name), ['Deniz']);
		assert.deepEqual(albums[0].images.map((image) => image.name), ['1.jpg', '2.mov']);
		store.scheduleSave(albums);
		await store.flush(albums);
		assert.equal(vault.app.vault.getFileByPath('Albümler/Deniz/album.md'), null, 'viewing must not write album.md');

		// Linking a folder outside the root shows it without copying.
		assert.equal(store.linkFolder(vault.app.vault.getFolderByPath('Tatil')), true);
		assert.equal(store.linkFolder(vault.app.vault.getFolderByPath('Tatil')), false);
		assert.equal(store.linkFolder(vault.app.vault.getFolderByPath('Albümler/Deniz')), false);
		albums = store.read();
		assert.deepEqual(albums.map((album) => album.id), ['Albümler/Deniz', 'Tatil']);
		assert.equal(albums[1].images[0].path, 'Tatil/kum.png');
		assert.equal(vault.app.vault.getFileByPath('Albümler/Tatil/kum.png'), null);

		// Cover choice is written to album.md; reading it back restores it.
		albums[0].coverImageId = albums[0].images[1].id;
		await store.saveAll(albums);
		assert.equal(vault.frontmatter.get('Albümler/Deniz/album.md').cover, '2.mov');
		const fresh = new api.FolderAlbumStore(vault.app, document).read();
		assert.equal(fresh[0].coverImageId, 'Albümler/Deniz/2.mov');

		// A linked folder is only unlinked; a root album is trashed.
		assert.equal(await store.removeAlbum(albums[1]), 'unlinked');
		assert.ok(vault.app.vault.getFileByPath('Tatil/kum.png'));
		assert.equal(await store.removeAlbum(albums[0]), 'trashed');
		assert.deepEqual(vault.trashed, ['Albümler/Deniz']);
	}

	// Create, import, study state, rename.
	{
		const vault = api.createFakeApp();
		const document = api.createFolderGalleryDocument('Galeri');
		const store = new api.FolderAlbumStore(vault.app, document);
		const id = await store.createAlbum('Yaz: 2026');
		assert.equal(id, 'Albümler/Yaz- 2026');
		assert.equal(vault.frontmatter.get(`${id}/album.md`)['album-gallery'], 1);
		assert.equal(await store.createAlbum('yaz: 2026'), 'Albümler/yaz- 2026 1');
		let albums = store.read();
		const album = albums.find((candidate) => candidate.id === id);
		// An import, as media-support does it.
		const target = await store.ensureFolder(album.id);
		const created = await vault.app.vault.createBinary(`${target.path}/soru.jpg`, new ArrayBuffer(8));
		const study = { accountId: 'acc', examType: 'TYT', subjectCode: 'mat', topicCode: 't1', mistakeType: 'islem', reviewIntervalDays: 7, sourceName: '', questionNote: '', solutionNote: '', syncState: 'pending' };
		album.images.push({ id: 'random-id', path: `${target.path}/soru.jpg`, name: 'soru.jpg', addedAt: created.stat.ctime + 1500, study });
		albums = store.read();
		const imported = albums.find((candidate) => candidate.id === id).images[0];
		assert.equal(imported.study.syncState, 'pending', 'in-memory study state survives a vault refresh');
		imported.study.syncState = 'synced';
		imported.study.remoteMistakeId = 'm1';
		await store.saveAll(albums);
		const note = vault.frontmatter.get(`${id}/album.md`);
		assert.equal(note.photos['soru.jpg'].study.syncState, 'synced');
		assert.equal(note.photos['soru.jpg'].study.remoteMistakeId, 'm1');
		assert.equal(note.photos['soru.jpg'].added, undefined, 'a fresh file needs no date');

		const renamed = await store.renameAlbum(album, 'Kış');
		assert.equal(renamed, 'Albümler/Kış');
		albums = store.read();
		const after = albums.find((candidate) => candidate.id === renamed);
		assert.equal(after.images[0].study.remoteMistakeId, 'm1');
		assert.equal(after.images[0].path, 'Albümler/Kış/soru.jpg');
		assert.equal(vault.frontmatter.get('Albümler/Kış/album.md').photos['soru.jpg'].study.syncState, 'synced');

		// A note the metadata cache has not indexed yet is never overwritten.
		vault.addFolder('Albümler/Yeni');
		const pendingNote = await vault.app.vault.create('Albümler/Yeni/album.md', '---\nkind: ekatech-study-mistakes\n---\n');
		pendingNote.indexed = false;
		const waiting = new api.FolderAlbumStore(vault.app, document);
		const waitingAlbums = waiting.read();
		await waiting.saveAll(waitingAlbums);
		assert.equal(vault.frontmatter.has('Albümler/Yeni/album.md'), false);
	}

	// The Study album is created on the next save when its folder is missing.
	{
		const vault = api.createFakeApp();
		const document = api.createFolderGalleryDocument('Galeri');
		const store = new api.FolderAlbumStore(vault.app, document);
		const album = store.addPendingAlbum('Hata Defteri', { kind: 'ekatech-study-mistakes', studyAccountId: 'acc' });
		assert.deepEqual(store.read().map((item) => item.id), ['Albümler/Hata Defteri']);
		store.scheduleSave([album]);
		await wait();
		await store.flush([album]);
		assert.equal(vault.frontmatter.get('Albümler/Hata Defteri/album.md').kind, 'ekatech-study-mistakes');
		const again = new api.FolderAlbumStore(vault.app, document).read();
		assert.equal(again[0].kind, 'ekatech-study-mistakes');
		assert.equal(again[0].studyAccountId, 'acc');
	}

	// Version 2 → 3: files are moved (not copied), metadata goes to album.md.
	{
		const vault = api.createFakeApp();
		vault.addFolder('Album Gallery Assets');
		vault.addFolder('Album Gallery Assets/galeri');
		vault.addFolder('Album Gallery Assets/galeri/a1');
		vault.addFolder('Album Gallery Assets/galeri/a2');
		vault.addFile('Album Gallery Assets/galeri/a1/foto.jpg', Date.UTC(2026, 5, 1));
		vault.addFile('Album Gallery Assets/galeri/a2/foto.jpg', Date.UTC(2026, 5, 1));
		vault.addFile('Album Gallery Assets/galeri/a2/soru.png', Date.UTC(2026, 5, 1));
		vault.addFolder('Albümler');
		vault.addFolder('Albümler/Aile');
		const document = api.createGalleryDocument('galeri');
		const family = api.createGalleryAlbum('Aile');
		family.id = 'a1';
		family.images = [{ id: 'i1', path: 'Album Gallery Assets/galeri/a1/foto.jpg', name: 'foto.jpg', addedAt: Date.UTC(2025, 0, 1) }];
		const study = api.createGalleryAlbum('Hata Defteri', 'ekatech-study-mistakes', 'acc');
		study.id = 'a2';
		const studyMeta = { accountId: 'acc', examType: 'TYT', subjectCode: 'mat', topicCode: 't1', mistakeType: 'islem', reviewIntervalDays: 7, sourceName: 'Kitap', questionNote: 'not', solutionNote: '', syncState: 'synced', remoteMistakeId: 'm9' };
		study.images = [
			{ id: 'i2', path: 'Album Gallery Assets/galeri/a2/foto.jpg', name: 'foto.jpg', addedAt: Date.UTC(2026, 5, 1) },
			{ id: 'i3', path: 'Album Gallery Assets/galeri/a2/soru.png', name: 'soru.png', addedAt: Date.UTC(2026, 5, 1), study: studyMeta },
			{ id: 'i4', path: 'Album Gallery Assets/galeri/a2/kayip.jpg', name: 'kayip.jpg', addedAt: 1 },
		];
		study.coverImageId = 'i3';
		document.albums = [family, study];
		let checkpoints = 0;
		const result = await api.migrateToFolderAlbums(vault.app, document, 'Albümler', async () => { checkpoints += 1; });
		assert.equal(result.moved, 3);
		assert.equal(result.missing, 1);
		assert.equal(checkpoints, 2);
		assert.deepEqual(vault.renames.map(([, to]) => to), ['Albümler/Aile 1/foto.jpg', 'Albümler/Hata Defteri/foto.jpg', 'Albümler/Hata Defteri/soru.png']);
		assert.equal(vault.app.vault.getFileByPath('Album Gallery Assets/galeri/a1/foto.jpg'), null, 'moved, not copied');
		assert.deepEqual(result.albums.map((album) => album.id), ['Albümler/Aile 1', 'Albümler/Hata Defteri']);
		const familyNote = vault.frontmatter.get('Albümler/Aile 1/album.md');
		assert.equal(familyNote.photos['foto.jpg'].added, '2025-01-01T00:00:00.000Z', 'original order kept');
		const studyNote = vault.frontmatter.get('Albümler/Hata Defteri/album.md');
		assert.equal(studyNote.kind, 'ekatech-study-mistakes');
		assert.equal(studyNote['study-account'], 'acc');
		assert.equal(studyNote.cover, 'soru.png');
		assert.equal(studyNote.photos['soru.png'].study.remoteMistakeId, 'm9');
		assert.equal(studyNote.photos['kayip.jpg'], undefined);
		assert.ok(result.oldParents.has('Album Gallery Assets/galeri/a1'));

		// Reading the migrated folders back gives the same albums.
		const v3doc = { ...document, version: 3, root: 'Albümler', linkedFolders: [] };
		const reread = new api.FolderAlbumStore(vault.app, v3doc).read();
		const studyAgain = reread.find((album) => album.kind === 'ekatech-study-mistakes');
		assert.equal(studyAgain.coverImageId, 'Albümler/Hata Defteri/soru.png');
		assert.equal(studyAgain.images.find((image) => image.name === 'soru.png').study.syncState, 'synced');
		assert.equal(reread.find((album) => album.id === 'Albümler/Aile 1').images[0].addedAt, Date.UTC(2025, 0, 1));

		// Running it again on the migrated paths moves nothing.
		const before = vault.renames.length;
		await api.migrateToFolderAlbums(vault.app, { ...document, albums: reread.map((album) => ({ ...album, images: [...album.images] })) }, 'Albümler', async () => {});
		assert.equal(vault.renames.length, before);
	}

	console.log('Folder album contract passed.');
} finally {
	await rm(folder, { recursive: true, force: true });
}
