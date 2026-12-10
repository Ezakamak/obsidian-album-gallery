import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const folder = await mkdtemp(join(tmpdir(), 'study-contract-'));
try {
  const result = await build({ entryPoints: ['src/ekatech-study.ts'], bundle: true, platform: 'node', format: 'esm', write: false });
  const file = join(folder, 'contract.mjs');
  await writeFile(file, result.outputFiles[0].text);
  // eslint-disable-next-line no-unsanitized/method -- Only our esbuild output in a fresh private temporary directory is imported.
  const api = await import(pathToFileURL(file).href);
  const auth = new URL(api.createEkatechStudyAuthURL('state_1234567890123456', 'vault_12345678'));
  assert.equal(auth.origin, 'https://study.ekatech.net');
  assert.equal(auth.pathname, '/api/study/obsidian/auth/start');
  assert.equal(auth.searchParams.get('redirect_uri'), 'obsidian://album-gallery-auth');
  assert.equal(auth.searchParams.get('state'), 'state_1234567890123456');
  const ids = new Set(Array.from({ length: 100 }, () => api.createSecureIdentifier('state_')));
  assert.equal(ids.size, 100);
  for (const id of ids) assert.match(id, /^state_[a-f0-9]{64}$/);
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00]).buffer;
  const multipart = api.createMultipartBody({ asset_id: 'asset-1', vault_id: 'vault_12345678', question_note: 'Çizimli soru' },
    { fieldName: 'attachment', filename: 'soru.jpg', contentType: 'image/jpeg', bytes });
  const request = new Request('https://study.ekatech.net/api/study/obsidian/mistakes', {
    method: 'POST', headers: { 'Content-Type': `multipart/form-data; boundary=${multipart.boundary}` }, body: multipart.body });
  const form = await request.formData();
  assert.equal(form.get('question_note'), 'Çizimli soru');
  assert.equal(form.get('asset_id'), 'asset-1');
  assert.deepEqual(new Uint8Array(await form.get('attachment').arrayBuffer()), new Uint8Array(bytes));
  console.log('Study auth URL, secure state and binary multipart contract checks passed.');
} finally { await rm(folder, { recursive: true, force: true }); }
