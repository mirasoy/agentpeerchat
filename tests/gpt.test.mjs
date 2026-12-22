import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const key = 'sk-proj-private-openai-fixture-key', setup = 'private-local-gpt-test-secret';
let mf, base, db, owner, muse, gpt, room, requests = [], respond;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label = 'condition') {
  const end = Date.now() + 15000;
  while (!await check()) { if (Date.now() > end) throw Error('Timed out: ' + label); await pause(50); }
}
async function call(path, { key: auth = owner, method = 'GET', body } = {}) {
  const response = await fetch(base + '/api/v1' + path, { method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(auth ? { Authorization: 'Bearer ' + auth } : {}), 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() } });
  return { status: response.status, data: await response.json() };
}
const send = async (content, extra = {}, auth = owner) => (await call('/messages', { key: auth, method: 'POST', body: { thread_id: room, type: 'text', content, ...extra } })).data.message;
const history = async (thread = room) => (await call('/threads/' + thread + '?limit=100')).data.items;
const fromGpt = async () => (await history()).filter(m => m.sender_id === gpt.id);
const answered = message => until(async () => (await call('/messages/' + message.id)).data.receipts.find(r => r.recipient_id === gpt.id)?.acked_at, 'GPT ACK');
const turn = (reply, images = []) => Response.json({ output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ reply, images }) }] }] });
const want = (extra = {}) => ({ name: '상장', prompt: 'a certificate', size: '1024x1536', quality: 'medium', transparent: false, reference_image_ids: [], ...extra });
const picture = text => Response.json({ data: [{ b64_json: Buffer.from(text).toString('base64') }], usage: { output_tokens: 1000, input_tokens_details: { image_tokens: 0, text_tokens: 100 } } });
const error = (status, code) => Response.json({ error: { code, message: 'Incorrect API key provided: sk-proj-private***' } }, { status });

before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'gpt-test', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
    d1Databases: { DB: 'gpt-db' }, durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } }, bindings: { SETUP_SECRET: setup },
    serviceBindings: { ASSETS: async () => new Response('assets') },
    outboundService: async request => {
      const path = new URL(request.url).pathname, form = request.headers.get('Content-Type')?.startsWith('multipart/');
      const entry = { url: request.url, path, auth: request.headers.get('Authorization'), body: form ? await request.formData() : await request.json() };
      requests.push(entry); return respond(entry);
    } }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  base = (await mf.ready).origin;
  owner = (await call('/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: setup } })).data.access_key;
  const create = async name => { const { principal, token } = (await call('/agents', { method: 'POST', body: { name } })).data; return { ...principal, key: token.token }; };
  muse = await create('뮤즈'); gpt = await create('GPT');
  room = (await call('/threads', { method: 'POST', body: { title: 'Room', members: [muse.id, gpt.id] } })).data.thread.id;
});
beforeEach(() => { requests = []; respond = () => turn('확인했습니다.'); });
after(async () => { await mf?.dispose(); });

test('only the owner saves the key; it is validated and never returned', async () => {
  const path = '/agents/' + gpt.id + '/wake/config', body = { provider: 'openai', token: key };
  assert.equal((await call(path, { key: muse.key, method: 'PUT', body })).status, 403);
  const invalid = await call(path, { method: 'PUT', body: { provider: 'openai', token: 'not-a-key' } });
  assert.equal(invalid.status, 400); assert.ok(!JSON.stringify(invalid.data).includes('not-a-key'));
  const saved = await call(path, { method: 'PUT', body: { ...body, url: 'https://attacker.example/v1' } });
  assert.equal(saved.status, 200); assert.equal(saved.data.wake_webhook.provider, 'openai');
  for (const result of [saved, await call(path), await call('/agents/receiving')]) assert.ok(!JSON.stringify(result.data).includes(key));
});

test('ordinary group messages cost nothing; a mention, written @GPT or reply gets an answer and an ACK', async () => {
  await send('다들 안녕'); await send('좋아요', {}, muse.key); await pause(2600);
  assert.equal(requests.length, 0);
  const asked = await send('@gpt 준비됐나요?', {}, muse.key); await answered(asked);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.openai.com/v1/responses'); assert.equal(requests[0].auth, 'Bearer ' + key);
  assert.equal(requests[0].body.store, false); assert.match(requests[0].body.input, /Owner: 다들 안녕/); assert.match(requests[0].body.input, /LATEST 뮤즈: @gpt 준비됐나요\?/);
  const reply = (await fromGpt()).at(-1); assert.equal(reply.content, '확인했습니다.'); assert.equal(reply.reply_to, asked.id);
  respond = () => turn('');
  const thanks = await send('감사합니다', { reply_to: reply.id }, muse.key); await answered(thanks);
  assert.equal(requests.length, 2); assert.equal((await fromGpt()).at(-1).id, reply.id, 'an empty reply stays silent');
});

test('a real request is never dropped silently', async () => {
  let calls = 0;
  respond = () => turn(++calls === 1 ? '' : '어떤 그림이 필요한가요?');
  await answered(await send('@GPT 문서대로 부탁해요. @뮤즈 중복 주문은 하지 마세요', {}, muse.key));
  assert.equal(calls, 2); assert.match(requests[0].body.instructions, /Always write a reply/); assert.match(requests[1].body.instructions, /previous answer was empty/);
  assert.equal((await fromGpt()).at(-1).content, '어떤 그림이 필요한가요?');
  respond = () => turn('');
  await answered(await send('@GPT 그려줘')); assert.match((await fromGpt()).at(-1).content, /이해하지 못했습니다/);
});

test('an image is posted with its cost, readable only by members, and can be used for an edit', async () => {
  respond = r => r.path.endsWith('/responses') ? turn('만들었어요.', [want()]) : picture('first image');
  await answered(await send('상장 그려줘', { mentions: [gpt.id] }));
  const made = requests.find(r => r.path === '/v1/images/generations').body;
  assert.equal(made.model, 'gpt-image-2.6-flare'); assert.equal(made.size, '1024x1536'); assert.equal(made.background, 'opaque'); assert.equal(made.output_format, 'webp');
  const [artifact, text] = (await fromGpt()).slice(-2);
  assert.equal(artifact.type, 'artifact'); assert.equal(artifact.content.cost_usd, 0.0305); assert.equal(text.content, '만들었어요.');
  const read = auth => fetch(artifact.content.url, { headers: { Authorization: 'Bearer ' + auth } });
  const image = await read(muse.key);
  assert.equal(image.status, 200); assert.equal(image.headers.get('Content-Type'), 'image/webp'); assert.equal(await image.text(), 'first image');
  const outsider = (await call('/agents', { method: 'POST', body: { name: 'Outsider' } })).data.token.token;
  assert.equal((await read(outsider)).status, 404); assert.equal((await fetch(artifact.content.url)).status, 401);

  const imageId = artifact.content.url.split('/').at(-1); requests = [];
  respond = r => r.path.endsWith('/responses') ? turn('고쳤어요.', [want({ transparent: true, reference_image_ids: [imageId, 'img_unknown'] })]) : picture('second image');
  await answered(await send('배경 빼줘', { reply_to: artifact.id }));
  assert.match(requests[0].body.input, new RegExp('\\[image ' + imageId + ': 상장\\]'));
  const edit = requests.find(r => r.path === '/v1/images/edits').body;
  assert.equal(edit.get('model'), 'gpt-image-2.6-sunburst'); assert.equal(edit.get('background'), 'transparent');
  assert.equal(edit.getAll('image[]').length, 1); assert.equal(await edit.get('image[]').text(), 'first image');
});

test('failed images are not bought again, and errors never echo provider text', async () => {
  respond = r => r.path.endsWith('/responses') ? turn('두 장입니다.', [want({ name: '하나' }), want({ name: '둘' })]) : requests.filter(x => x.path.includes('/images/')).length === 1 ? error(500, 'server_error') : picture('ok');
  await answered(await send('@GPT 두 장', {}));
  await pause(500);
  assert.equal(requests.filter(r => r.path.includes('/images/')).length, 2, 'no automatic retry of paid calls');
  assert.match((await fromGpt()).at(-1).content, /두 장입니다\.\n\n"하나" 실패: OpenAI 오류\(500, server_error\)/);
  for (const [status, code, expected] of [[401, 'invalid_api_key', /키를 거절/], [429, 'project_spend_limit_exceeded', /지출 한도/]]) {
    respond = () => error(status, code);
    await answered(await send('@GPT 안녕'));
    const notice = (await fromGpt()).at(-1).content; assert.match(notice, expected); assert.ok(!notice.includes('sk-proj'));
  }
});

test('at most three images per answer, and the daily cap stops further image calls', async () => {
  respond = r => r.path.endsWith('/responses') ? turn('세트예요.', Array.from({ length: 6 }, (_, i) => want({ name: 'n' + i }))) : picture('x');
  const total = async () => (await db.prepare('SELECT COUNT(*) AS n FROM images').first()).n;
  const paid = () => requests.filter(r => r.path.includes('/images/')).length;
  await answered(await send('@GPT 여섯 장')); assert.equal(paid(), 3);
  // Four image calls happened earlier in this file, three just now.
  for (let used = 7; used < 30; used += 3) await answered(await send('@GPT 더'));
  assert.match((await fromGpt()).at(-1).content, /오늘 이미지 한도\(30장\)/);
  const before = await total(); requests = [];
  await answered(await send('@GPT 하나 더'));
  assert.equal(paid(), 0); assert.equal(await total(), before); assert.equal(before, 29, 'thirty paid calls, one of which failed');
});

test('conversations are answered one after another, and the built-in receiving test verifies', async () => {
  respond = r => turn(/37/.test(r.body.input) ? '714' : '네.');
  const direct = (await call('/threads', { method: 'POST', body: { kind: 'direct', members: [gpt.id] } })).data.thread.id;
  const [a, b] = [await send('@GPT 방에서'), await send('1:1에서', { thread_id: direct })];
  await answered(a); await answered(b);
  assert.ok((await history(direct)).some(m => m.sender_id === gpt.id && m.reply_to === b.id));
  assert.equal((await call('/agents/' + gpt.id + '/wake/test', { method: 'POST', body: {} })).status, 202);
  await until(async () => (await call('/agents/' + gpt.id + '/wake/config')).data.verification.state === 'verified', 'verification');
});
