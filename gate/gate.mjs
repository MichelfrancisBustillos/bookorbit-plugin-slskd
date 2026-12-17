// slskd-gate: hands BookOrbit a Soulseek file that slskd is still downloading.
//
// BookOrbit's direct download fetches a URL once, sends no credentials, and wants response headers
// within 30 s. A Soulseek transfer can wait in the uploader's queue for minutes. So the plugin
// queues the transfer in slskd and returns a URL on this service, which holds the request until the
// finished file shows up in slskd's downloads folder and then streams it.
//
//   GET /file?id=<token>[&k=<hmac>]   wait for the file, then stream it
//   GET /healthz                      liveness
//
// No slskd API key is needed: slskd writes a file to its downloads folder only when the transfer is
// complete (until then it lives in the incomplete folder), so the file appearing is the signal.
//
// Configuration, all through the environment:
//   DOWNLOADS_DIR      slskd's downloads folder as mounted here (default /downloads)
//   GATE_SECRET        optional shared secret; when set, requests must carry k = HMAC-SHA256(secret, id)
//   GATE_SECRET_FILE   same, read from a file (for Docker/Kubernetes secrets)
//   PORT               listen port (default 8288)
//   HEADERS_AFTER_MS   send response headers after this long, to satisfy the client's connect timer (20000)
//   MAX_WAIT_MS        give up after this long (95000; Cloudflare drops a silent origin at about 100 s)
//   POLL_MS            how often to look for the file (1500)
//   RETENTION_HOURS    delete files older than this from DOWNLOADS_DIR (default 72, 0 = never). Only
//                      runs when DOWNLOADS_DIR contains a file named .slskd-gate-staging.
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';

const ROOT = resolve(process.env.DOWNLOADS_DIR ?? '/downloads');
const PORT = Number(process.env.PORT ?? 8288);
const POLL_MS = Number(process.env.POLL_MS ?? 1500);
const HEADERS_AFTER_MS = Number(process.env.HEADERS_AFTER_MS ?? 20000);
const MAX_WAIT_MS = Number(process.env.MAX_WAIT_MS ?? 95000);
const RETENTION_HOURS = Number(process.env.RETENTION_HOURS ?? 72);
const MARKER = '.slskd-gate-staging';
const MAX_ID_CHARS = 3600;
const MAX_SCAN_DEPTH = 3;

const SECRET = process.env.GATE_SECRET_FILE
  ? (await readFile(process.env.GATE_SECRET_FILE, 'utf8')).trim()
  : (process.env.GATE_SECRET ?? '').trim();

const log = (fields) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...fields }));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The plugin's file reference: base64url of {"u": uploader, "f": remote file name, "s": size}. */
export function parseToken(id) {
  try {
    const padded = id.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(id.length / 4) * 4, '=');
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    if (typeof parsed?.u === 'string' && typeof parsed?.f === 'string' && parsed.f) {
      const size = Number(parsed.s);
      return { username: parsed.u, remote: parsed.f, size: Number.isFinite(size) && size > 0 ? size : null };
    }
  } catch {
    // fall through
  }
  return null;
}

export function proofFor(secret, id) {
  return createHmac('sha256', secret).update(id).digest('hex');
}

function proofMatches(secret, id, given) {
  const want = Buffer.from(proofFor(secret, id), 'hex');
  const got = Buffer.from(String(given ?? ''), 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Where slskd keeps a remote file: only the last folder of the remote path survives, so
 * "@@a\Books\Author\x.epub" lands in <downloads>/Author/x.epub. A peer chooses that name, so a
 * segment that could climb out of the folder is refused.
 */
export function expectedPath(root, remote) {
  const segments = remote.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..' || s.includes('\0'))) return null;
  const path = resolve(root, ...segments.slice(-2));
  return path.startsWith(root + sep) ? path : null;
}

/** The finished file, or null. Falls back to a shallow scan for slskd versions that nest differently. */
export async function findFile(root, remote, size) {
  const direct = expectedPath(root, remote);
  if (!direct) return null;
  const name = remote.split(/[\\/]+/).filter(Boolean).at(-1);
  const fits = async (path) => {
    try {
      const info = await stat(path);
      return info.isFile() && (size === null || info.size === size) ? { path, size: info.size } : null;
    } catch {
      return null;
    }
  };
  const hit = await fits(direct);
  if (hit) return hit;
  return scan(root, name, size, 0, fits);
}

async function scan(dir, name, size, depth, fits) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name === name) {
      const hit = await fits(path);
      if (hit) return hit;
    } else if (entry.isDirectory() && depth < MAX_SCAN_DEPTH) {
      const hit = await scan(path, name, size, depth + 1, fits);
      if (hit) return hit;
    }
  }
  return null;
}

function fail(res, status, message) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}

async function serve(url, res) {
  const id = url.searchParams.get('id') ?? '';
  const startedAt = Date.now();
  const closed = { value: false };
  res.on('close', () => { closed.value = true; });
  const done = (outcome, extra = {}) => log({ outcome, waitedMs: Date.now() - startedAt, ...extra });

  if (!id || id.length > MAX_ID_CHARS) return fail(res, 400, 'A valid id is required');
  if (SECRET && !proofMatches(SECRET, id, url.searchParams.get('k'))) {
    done('forbidden');
    return fail(res, 403, 'Forbidden');
  }
  const target = parseToken(id);
  if (!target) return fail(res, 400, 'A valid id is required');

  let found = null;
  for (;;) {
    if (closed.value) return done('client_gone', { file: basename(target.remote) });
    found = await findFile(ROOT, target.remote, target.size);
    if (found) break;
    const waited = Date.now() - startedAt;
    if (waited >= MAX_WAIT_MS) {
      done('wait_timeout', { file: basename(target.remote) });
      return fail(res, 504, 'slskd has not finished this transfer yet');
    }
    // Headers go out early so the client's connect timer is satisfied; after that, a failure can
    // only be reported by dropping the connection.
    if (waited >= HEADERS_AFTER_MS && !res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.flushHeaders();
    }
    await sleep(POLL_MS);
  }

  if (!res.headersSent) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': found.size });
  }
  const stream = createReadStream(found.path);
  stream.on('error', () => res.destroy());
  res.on('finish', () => done('served', { file: basename(found.path), bytes: found.size }));
  stream.pipe(res);
}

/** Removes old files from DOWNLOADS_DIR, but only a folder that has opted in with the marker file. */
async function sweep() {
  if (RETENTION_HOURS <= 0) return;
  try {
    await stat(join(ROOT, MARKER));
  } catch {
    return;
  }
  const cutoff = Date.now() - RETENTION_HOURS * 3600 * 1000;
  let removed = 0;
  const walk = async (dir, depth) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < MAX_SCAN_DEPTH) await walk(path, depth + 1);
      else if (entry.isFile() && entry.name !== MARKER && (await stat(path)).mtimeMs < cutoff) {
        await unlink(path);
        removed += 1;
      }
    }
  };
  await walk(ROOT, 0);
  if (removed > 0) log({ outcome: 'swept', removed, retentionHours: RETENTION_HOURS });
}

if (process.env.GATE_TEST !== '1') {
  http
    .createServer((req, res) => {
      const url = new URL(req.url, 'http://gate');
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('ok');
      }
      if (req.method !== 'GET' || url.pathname !== '/file') return fail(res, 404, 'Not found');
      serve(url, res).catch((err) => {
        log({ outcome: 'error', error: err.message });
        fail(res, 500, 'Internal error');
      });
    })
    .listen(PORT, () => log({ outcome: 'listening', port: PORT, downloads: ROOT, secret: Boolean(SECRET), retentionHours: RETENTION_HOURS }));
  setInterval(() => sweep().catch((err) => log({ outcome: 'sweep_error', error: err.message })), 3600 * 1000).unref();
  sweep().catch(() => {});
}

