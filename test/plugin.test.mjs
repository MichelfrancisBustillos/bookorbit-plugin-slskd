import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import plugin from '../plugin/index.mjs';

const F = (filename, size, extra = {}) => ({ filename, size, ...extra });
const RESPONSES = [
  { username: 'alice', hasFreeUploadSlot: true, uploadSpeed: 4_000_000, queueLength: 0, files: [
    F('@@a\\Books\\Rachel Gillig\\The Knave and the Moon - Rachel Gillig.epub', 900_000),
    F('@@a\\Books\\Rachel Gillig\\The Knave and the Moon - Rachel Gillig.pdf', 4_000_000),
    F('@@a\\Books\\Rachel Gillig\\Sunbirth.epub', 800_000),
    F('@@a\\Books\\The Knave and the Moon\\cover.jpg', 40_000)] },
  { username: 'bob', hasFreeUploadSlot: false, uploadSpeed: 100_000, queueLength: 300, files: [
    F('Library\\Gillig, Rachel\\The Knave and the Moon.epub', 700_000)] },
  { username: 'carol', hasFreeUploadSlot: false, uploadSpeed: 500_000, queueLength: 12, files: [
    F('Z\\Knave_and_the_Moon_Gillig\\the knave and the moon.mobi', 650_000),
    F('Z\\x\\The Knave and the Moon.epub', 900_000, { isLocked: true }),
    F('Z\\x\\The Knave and the Moon bundle.epub', 900_000_000)] },
  { username: 'dave', hasFreeUploadSlot: true, uploadSpeed: 1, queueLength: 0, files: [
    F('Kevin Hearne\\Iron Druid\\Hexed.epub', 1_000_000),
    F('Audio\\The Knave and the Moon\\chapter 01.mp3', 9_000_000),
    F('Audio\\The Knave and the Moon\\The Knave and the Moon.m4b', 300_000_000)] },
];

function makeHost({ searchMs = 50, responses = RESPONSES } = {}) {
  const state = { calls: [], queued: [], searches: {} };
  const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  return {
    state,
    fail: (code, message) => Object.assign(new Error(message), { code }),
    logger: { warn() {}, log() {} },
    fetch: async (url, options = {}) => {
      const path = new URL(url).pathname.replace(/^\/slskd/, '').replace(/^\/healthz$/, '/healthz');
      const key = `${options.method ?? 'GET'} ${path}`;
      state.calls.push(key);
      if (key === 'GET /healthz') return reply({});
      if (options.headers?.['X-API-Key'] !== 'secret') return reply({}, 401);
      if (key === 'POST /api/v0/searches') {
        const id = `s${Object.keys(state.searches).length}`;
        state.searches[id] = Date.now();
        return reply({ id });
      }
      let m;
      if ((m = key.match(/^GET \/api\/v0\/searches\/(\w+)$/))) return reply({ isComplete: Date.now() - state.searches[m[1]] > searchMs });
      if (/^GET \/api\/v0\/searches\/\w+\/responses$/.test(key)) return reply(responses);
      if (key.startsWith('DELETE ')) return reply({});
      if (key === 'GET /api/v0/application') return reply({ server: { state: 'Connected, LoggedIn' } });
      if (key.startsWith('GET /api/v0/transfers/downloads/')) return reply({ directories: state.queued.length ? [{ files: state.queued }] : [] });
      if (key.startsWith('POST /api/v0/transfers/downloads/')) {
        for (const f of JSON.parse(options.body)) state.queued.push({ filename: f.filename, state: 'Queued, Remotely' });
        return reply({}, 201);
      }
      return reply({}, 404);
    },
  };
}

const config = (settings = {}) => ({ id: 1, baseUrl: 'https://gate.example/slskd', credential: 'secret', settings });
const request = { title: 'The Knave and the Moon', author: 'Gillig, Rachel', mediaKind: 'ebook' };

test('declares the contract BookOrbit expects', () => {
  assert.equal(plugin.apiVersion, 1);
  assert.equal(plugin.type, 'slskd');
  assert.equal(plugin.requiresCredential, true);
  assert.deepEqual(plugin.mediaKinds, ['ebook', 'audiobook']);
  assert.equal(typeof plugin.search, 'function');
  assert.equal(typeof plugin.resolveFile, 'function');
  assert.equal(typeof plugin.test, 'function');
});

test('test() checks the key, the Soulseek login and the file gate', async () => {
  assert.equal((await plugin.test(config(), makeHost())).success, true);
  const bad = await plugin.test({ ...config(), credential: 'nope' }, makeHost());
  assert.equal(bad.success, false);
  assert.match(bad.error, /API key/);
});

test('ebook search keeps the right book and drops everything else', async () => {
  const releases = await plugin.search(request, config(), makeHost());
  const names = releases.map((r) => `${r.extra.username}:${r.format}`);
  assert.deepEqual(names.sort(), ['alice:epub', 'alice:pdf', 'carol:mobi'].sort());
  assert.ok(releases.every((r) => r.format !== 'jpg' && r.sizeBytes < 200 * 1024 * 1024));
  assert.equal(releases[0].extra.username, 'alice');
  assert.equal(releases[0].format, 'epub');
});

test('peer filters apply (free slot, queue length)', async () => {
  const free = await plugin.search(request, config({ requireFreeSlot: true }), makeHost());
  assert.deepEqual([...new Set(free.map((r) => r.extra.username))], ['alice']);
  const short = await plugin.search(request, config({ maxQueueLength: 5 }), makeHost());
  assert.ok(short.every((r) => r.extra.queueLength <= 5));
});

test('audiobook search returns single-file audiobooks only', async () => {
  const releases = await plugin.search({ ...request, mediaKind: 'audiobook' }, config(), makeHost());
  assert.deepEqual(releases.map((r) => r.format), ['m4b']);
});

test('a slow search throws a retryable timeout, and the retry is answered from the remembered search', async () => {
  const host = makeHost({ searchMs: 2500 });
  const slow = { ...config({ searchDeadlineSeconds: 1 }), baseUrl: 'https://isolated.example/slskd' };
  const slowRequest = { ...request, title: 'The Knave and the Moon', author: null };
  const started = Date.now();
  await assert.rejects(plugin.search(slowRequest, slow, host), (error) => error.code === 'timeout');
  assert.ok(Date.now() - started < 2000, 'must answer at the deadline, not wait for the search');
  const searchesStarted = host.state.calls.filter((c) => c === 'POST /api/v0/searches').length;
  await new Promise((r) => setTimeout(r, 2800));
  const releases = await plugin.search(slowRequest, slow, host);
  assert.ok(releases.length > 0);
  assert.equal(host.state.calls.filter((c) => c === 'POST /api/v0/searches').length, searchesStarted, 'the retry must reuse the first attempt\'s search');
});

test('resolveFile queues the transfer once and returns a gate URL', async () => {
  const host = makeHost();
  const [release] = await plugin.search(request, config(), host);
  const file = await plugin.resolveFile(release, config(), host);
  assert.match(file.url, /^https:\/\/gate\.example\/slskd\/file\?id=/);
  assert.match(file.fileName, /\.epub$/);
  assert.equal(host.state.queued.length, 1);
  await plugin.resolveFile(release, config(), host);
  assert.equal(host.state.queued.length, 1, 'a second resolve must not queue a duplicate');
});

test('resolveFile signs the link when a gate key is configured', async () => {
  const host = makeHost();
  const [release] = await plugin.search(request, config(), host);
  const file = await plugin.resolveFile(release, config({ gateKey: 'hunter2' }), host);
  const params = new URL(file.url).searchParams;
  const want = createHmac('sha256', 'hunter2').update(params.get('id')).digest('hex');
  assert.equal(params.get('k'), want);
  assert.equal(file.url.includes('hunter2'), false);
});

test('resolveFile rejects a release that is not a Soulseek file reference', async () => {
  await assert.rejects(plugin.resolveFile({ guid: 'garbage', title: 'x' }, config(), makeHost()), /Soulseek file reference/);
});
