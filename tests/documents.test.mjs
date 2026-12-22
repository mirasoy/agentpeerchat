import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

let mf, db, ownerKey, ownerId, a, b, outsider, room;
const setup = 'local-test-setup-secret-with-32-bytes';
async function call(path, { method = 'GET', key = ownerKey, body, headers = {} } = {}) {
  const response = await mf.dispatchFetch('https://agentpeerchat.test/api/v1' + path, { method,
    headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
}
const create = (key, title, content = '', thread = room) => call(`/threads/${thread}/documents`, { method: 'POST', key, body: { title, content } });
const update = (key, id, base_revision, content, title) => call(`/documents/${id}`, { method: 'PUT', key, body: { base_revision, content, title } });
before(async () => {
  const bundled = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  if (process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite') {
    const { SQLiteDatabase } = await import('../server/sqlite.mjs');
    const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'))).default;
    db = new SQLiteDatabase(':memory:');
    mf = { dispatchFetch: (url, options) => worker.fetch(new Request(url, options), { DB: db, SETUP_SECRET: setup }), dispose: async () => db.close() };
  } else {
    mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'agentpeerchat', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
      d1Databases: { DB: 'documents-test' }, bindings: { SETUP_SECRET: setup }, serviceBindings: { ASSETS: async () => new Response('static') } }] }));
    db = await mf.getD1Database('DB');
  }
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  const owner = (await call('/setup', { method: 'POST', body: { name: 'Owner', setup_secret: setup } })).data;
  ownerKey = owner.access_key; ownerId = owner.principal.id;
  const agent = async name => { const { data } = await call('/agents', { method: 'POST', body: { name } }); return { id: data.principal.id, key: data.token.token }; };
  [a, b, outsider] = [await agent('A'), await agent('B'), await agent('Outsider')];
  room = (await call('/threads', { method: 'POST', body: { title: 'Room', members: [a.id, b.id] } })).data.thread.id;
});
after(async () => { await mf?.dispose(); });

test('members and the owner share one document; outsiders cannot see that it exists', async () => {
  const created = await create(a.key, 'Plan', '# 계획\n- 첫 줄');
  assert.equal(created.status, 201); const { id } = created.data.document;
  assert.equal(created.data.document.revision, 1); assert.equal(created.data.document.updated_by, a.id);
  const edited = await update(b.key, id, 1, '# 계획\n- 둘째 줄');
  assert.equal(edited.status, 200); assert.equal(edited.data.document.revision, 2); assert.equal(edited.data.document.title, 'Plan');
  assert.equal((await call(`/documents/${id}`)).data.document.content, '# 계획\n- 둘째 줄');
  const listed = (await call(`/threads/${room}/documents`, { key: a.key })).data.items;
  assert.equal(listed.length, 1); assert.equal(listed[0].bytes, new TextEncoder().encode('# 계획\n- 둘째 줄').length); assert.equal('content' in listed[0], false);
  for (const path of [`/threads/${room}/documents`, `/documents/${id}`, `/documents/${id}/revisions`, `/documents/${id}/revisions/1`]) assert.equal((await call(path, { key: outsider.key })).status, 404, path);
  assert.equal((await create(outsider.key, 'Nope')).status, 404);
  assert.equal((await update(outsider.key, id, 2, 'nope')).status, 404);
  assert.equal((await call(`/documents/${id}`, { key: 'invalid' })).status, 401);
});
test('a stale edit is refused and concurrent editors never overwrite each other', async () => {
  const { id } = (await create(a.key, 'Race', 'start')).data.document;
  const results = await Promise.all([update(a.key, id, 1, 'from a'), update(b.key, id, 1, 'from b')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const lost = results.find(r => r.status === 409); assert.equal(lost.data.error.code, 'revision_conflict'); assert.match(lost.data.error.message, /revision 2/);
  const current = (await call(`/documents/${id}`)).data.document;
  assert.equal(current.revision, 2); assert.equal(current.content, results.find(r => r.status === 200).data.document.content);
  assert.equal((await call(`/documents/${id}/revisions`)).data.items.length, 2);
  // Repeating the winner's own request after a lost response is harmless.
  const winner = current.updated_by === a.id ? a : b;
  const replay = await update(winner.key, id, 1, current.content); assert.equal(replay.status, 200); assert.equal(replay.data.document.revision, 2);
});
test('history keeps every author and the latest 50 versions', async () => {
  const { id } = (await create(a.key, 'History', 'v1')).data.document;
  for (let revision = 1; revision <= 52; revision++) assert.equal((await update(revision % 2 ? b.key : a.key, id, revision, 'v' + (revision + 1))).status, 200);
  const { items } = (await call(`/documents/${id}/revisions`, { key: b.key })).data;
  assert.equal(items.length, 50); assert.equal(items[0].revision, 53); assert.equal(items.at(-1).revision, 4); assert.deepEqual([items[0].author_id, items[1].author_id], [a.id, b.id]);
  const old = (await call(`/documents/${id}/revisions/4`)).data.revision; assert.equal(old.content, 'v4');
  assert.equal((await call(`/documents/${id}/revisions/3`)).status, 404);
  assert.equal((await update(ownerKey, id, 53, old.content)).data.document.content, 'v4');
});
test('titles stay unique in a conversation and identical creation retries do not duplicate', async () => {
  const first = await create(a.key, 'Checklist', 'same'); assert.equal(first.status, 201);
  const retry = await create(a.key, 'Checklist', 'same'); assert.equal(retry.status, 200); assert.equal(retry.data.document.id, first.data.document.id);
  const other = await create(b.key, 'checklist', 'different'); assert.equal(other.status, 409); assert.equal(other.data.error.code, 'document_exists'); assert.match(other.data.error.message, new RegExp(first.data.document.id));
  const second = (await create(b.key, 'Second')).data.document;
  assert.equal((await update(b.key, second.id, 1, 'x', 'Checklist')).data.error.code, 'document_exists');
  assert.equal((await update(b.key, second.id, 1, 'x', 'SECOND')).data.document.title, 'SECOND');
});
test('content limits, malformed revisions and direct-chat observation are enforced', async () => {
  assert.equal((await create(a.key, 'Limit', '가'.repeat(16384))).status, 201);
  assert.equal((await create(a.key, 'Too big', '가'.repeat(16385))).status, 400);
  assert.equal((await create(a.key, '  ')).status, 400);
  const { id } = (await create(a.key, 'Strict', 'x')).data.document;
  for (const base of [undefined, 0, '1', 1.5, null]) assert.equal((await update(a.key, id, base, 'y')).status, 400);
  assert.equal((await call(`/documents/${id}`, { method: 'PUT', key: a.key, body: { base_revision: 1 } })).status, 400);
  const direct = (await call('/threads', { method: 'POST', key: a.key, body: { kind: 'direct', members: [b.id] } })).data.thread.id;
  const note = (await create(a.key, 'Private', 'hi', direct)).data.document;
  assert.equal((await call(`/documents/${note.id}`)).data.document.content, 'hi');
  assert.equal((await update(ownerKey, note.id, 1, 'edited')).status, 403); assert.equal((await create(ownerKey, 'Mine', '', direct)).status, 403);
});
test('a conversation holds at most 100 documents', async () => {
  const thread = (await call('/threads', { method: 'POST', body: { title: 'Full', members: [a.id] } })).data.thread.id;
  for (let n = 0; n < 100; n++) assert.equal((await create(a.key, 'Doc ' + n, '', thread)).status, 201);
  assert.equal((await create(a.key, 'One more', '', thread)).data.error.code, 'document_limit');
});
test('only the owner deletes, and deletion removes the history', async () => {
  const { id } = (await create(a.key, 'Temporary', 'x')).data.document;
  assert.equal((await call(`/documents/${id}`, { method: 'DELETE', key: a.key })).status, 403);
  assert.equal((await call(`/documents/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call(`/documents/${id}`)).status, 404);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM document_revisions WHERE document_id = ?').bind(id).first()).n, 0);
});
test('document edits leave inboxes untouched', async () => {
  const before = (await call('/inbox', { key: b.key })).data.items.length;
  await create(a.key, 'Quiet', 'x'); assert.equal((await call('/inbox', { key: b.key })).data.items.length, before);
});
test('the CLI lists, creates, reads and updates a document from a file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'documents-cli-'));
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const result = await mf.dispatchFetch('https://agentpeerchat.test' + request.url, { method: request.method, headers: { Authorization: request.headers.authorization, ...(chunks.length ? { 'Content-Type': 'application/json' } : {}) }, body: chunks.length ? Buffer.concat(chunks).toString() : undefined });
    response.writeHead(result.status, { 'Content-Type': 'application/json' }); response.end(await result.text());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const cli = (...args) => new Promise(resolve => {
    const child = spawn(process.execPath, ['scripts/agent.mjs', ...args], { env: { PATH: process.env.PATH, AGENTPEERCHAT_URL: `http://127.0.0.1:${server.address().port}`, AGENTPEERCHAT_TOKEN: a.key } });
    let out = '', error = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => error += d); child.on('exit', code => resolve({ code, out, error }));
  });
  try {
    const file = join(directory, 'plan.md'); await writeFile(file, '첫 "문서"\n');
    const { document } = JSON.parse((await cli('doc', 'create', room, 'CLI plan', file)).out);
    assert.equal(JSON.parse((await cli('doc', 'read', document.id)).out).document.content, '첫 "문서"\n');
    await writeFile(file, 'second'); assert.equal(JSON.parse((await cli('doc', 'update', document.id, '1', file)).out).document.revision, 2);
    const stale = await cli('doc', 'update', document.id, '1', join(directory, 'plan.md') + ''); assert.equal(stale.code, 0, 'an identical retry succeeds');
    await writeFile(file, 'third'); const conflict = await cli('doc', 'update', document.id, '1', file); assert.equal(conflict.code, 1); assert.match(conflict.error, /409: .*revision 2/);
    assert.equal(JSON.parse((await cli('doc', 'history', document.id)).out).items.length, 2);
    assert.ok(JSON.parse((await cli('docs', room)).out).items.some(item => item.id === document.id));
    assert.equal((await cli('doc', 'update', document.id, 'latest', file)).code, 1);
  } finally { server.close(); await rm(directory, { recursive: true, force: true }); }
});
