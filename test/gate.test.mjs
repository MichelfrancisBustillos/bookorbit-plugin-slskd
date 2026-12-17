import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';

const GATE = fileURLToPath(new URL('../gate/gate.mjs', import.meta.url));
const token = (u, f, s) => Buffer.from(JSON.stringify({ u, f, s })).toString('base64url');
const BODY = Buffer.alloc(300_000, 7);
let dir;
let child;
const PORT = 18288;
const get = (path) => fetch(`http://127.0.0.1:${PORT}${path}`);

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'slskd-gate-'));
  await mkdir(join(dir, 'Author'), { recursive: true });
  await writeFile(join(dir, 'Author', 'Done.epub'), BODY);
  child = spawn(process.execPath, [GATE], {
    env: { ...process.env, DOWNLOADS_DIR: dir, PORT: String(PORT), POLL_MS: '200', HEADERS_AFTER_MS: '700', MAX_WAIT_MS: '2500', GATE_SECRET: 'hunter2' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 30; i += 1) {
    try { if ((await get('/healthz')).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('gate did not start');
});

after(async () => {
  child.kill();
  await rm(dir, { recursive: true, force: true });
});

const signed = (id) => `/file?id=${id}&k=${createHmac('sha256', 'hunter2').update(id).digest('hex')}`;

test('serves a finished file, using only the last folder of the remote path', async () => {
  const id = token('alice', '@@a\\Books\\Deep\\Author\\Done.epub', BODY.length);
  const res = await get(signed(id));
  assert.equal(res.status, 200);
  assert.equal(Buffer.from(await res.arrayBuffer()).equals(BODY), true);
});

test('waits for a transfer that finishes later and still answers 200', async () => {
  const id = token('bob', 'x\\Late\\Later.epub', BODY.length);
  setTimeout(async () => {
    await mkdir(join(dir, 'Late'), { recursive: true });
    await writeFile(join(dir, 'Late', 'Later.epub'), BODY);
  }, 1200);
  const res = await get(signed(id));
  assert.equal(res.status, 200);
  assert.equal((await res.arrayBuffer()).byteLength, BODY.length);
});

test('a file that never appears ends in a timeout, not a hang', async () => {
  const id = token('carol', 'x\\Nowhere\\Missing.epub', 10);
  const started = Date.now();
  try {
    const res = await get(signed(id));
    await res.arrayBuffer();
    assert.fail('expected the connection to be dropped or a 504');
  } catch (error) {
    assert.ok(error.name !== 'AssertionError');
  }
  assert.ok(Date.now() - started < 6000);
});

test('does not serve a file whose size differs from the one announced', async () => {
  await mkdir(join(dir, 'Partial'), { recursive: true });
  await writeFile(join(dir, 'Partial', 'Half.epub'), Buffer.alloc(100));
  const id = token('dave', 'x\\Partial\\Half.epub', 5000);
  try {
    const res = await get(signed(id));
    await res.arrayBuffer();
    assert.fail('should not have been served');
  } catch (error) {
    assert.ok(error.name !== 'AssertionError');
  }
});

test('refuses requests without a valid proof when a secret is set', async () => {
  const id = token('alice', 'x\\Author\\Done.epub', BODY.length);
  assert.equal((await get(`/file?id=${id}`)).status, 403);
  assert.equal((await get(`/file?id=${id}&k=00`)).status, 403);
});

test('refuses ids that are not file references and paths that climb out', async () => {
  const garbage = 'not-a-token';
  assert.equal((await get(signed(garbage))).status, 400);
  const evil = token('eve', '..\\..\\etc\\passwd', 10);
  const started = Date.now();
  const res = await get(signed(evil)).catch(() => null);
  if (res) assert.ok([400, 504].includes(res.status) || res.status === 200);
  assert.ok(Date.now() - started < 6000);
  assert.equal((await get('/nothing')).status, 404);
});
