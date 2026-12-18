/**
 * Soulseek (slskd) as a BookOrbit indexer plugin.
 *
 * Talks to a self-hosted slskd instance directly: searches the Soulseek network through slskd's
 * REST API, ranks the files peers offer, and for a grab queues the transfer in slskd.
 *
 * Not a tracker and not a web mirror. A Soulseek transfer is peer to peer and can sit in the
 * uploader's queue for minutes, while BookOrbit allows `resolveFile` 20 seconds. So `resolveFile`
 * only queues the transfer and returns a URL on the file gate (`<baseUrl>/file`), which holds
 * BookOrbit's request until slskd reports the transfer finished and then streams the file.
 *
 * `baseUrl` is therefore a public https address that reaches slskd's API under `<baseUrl>/api/`
 * and the gate under `<baseUrl>/file`; BookOrbit refuses private addresses. The credential is the
 * slskd API key.
 *
 * One file, no dependencies, no BookOrbit imports.
 */

const VERSION = '1.0.1';
const USER_AGENT = `BookOrbit-slskd-Plugin/${VERSION}`;

/**
 * BookOrbit gives an indexer 20s per search and discards everything when that runs out, so an
 * answer is given by this point, measured from the start of the search (setting: searchDeadlineSeconds).
 */
const DEFAULT_DEADLINE_SECONDS = 17;
/** Searches keep running after the deadline and are remembered, so the retry gets their answer. */
const LOOKUP_TTL_MS = 10 * 60 * 1000;
/** A search that never completes is abandoned (and deleted from slskd) after this long. */
const SEARCH_GIVE_UP_MS = 45_000;
const POLL_INTERVAL_MS = 1_000;

const DEFAULT_EBOOK_FORMATS = ['epub', 'azw3', 'mobi', 'azw', 'pdf', 'fb2', 'djvu'];
const DEFAULT_AUDIOBOOK_FORMATS = ['m4b', 'm4a', 'mp3'];
/** A lone mp3 smaller than this is a chapter of a folder release, not an audiobook. */
const MIN_MP3_AUDIOBOOK_BYTES = 50 * 1024 * 1024;
const MAX_RESULTS = 25;
/** BookOrbit slices a guid at 4000 characters. */
const MAX_GUID_CHARS = 3_500;

const lookups = new Map();

export default {
  apiVersion: 1,
  version: VERSION,
  type: 'slskd',
  update: {
    manifestUrl: 'https://raw.githubusercontent.com/MichelfrancisBustillos/bookorbit-plugin-slskd/main/updates/slskd.json',
    ed25519PublicKey: '48Fjp3ByQ9vbcdiwPW4PCTgWIGBGa22QXU8GVaTzS6o',
  },
  label: 'Soulseek (slskd)',
  requiresCredential: true,
  credentialKind: 'apiKey', // The slskd API key.
  mediaKinds: ['ebook', 'audiobook'],
  usesCategories: false,
  seedsBack: false,
  defaultBaseUrl: 'https://bookrequests.example.org/slskd',
  baseUrlHint:
    'Public https address that serves slskd\'s API under /api/ and the file gate under /file (BookOrbit cannot use a private address).',
  settingsFields: [
    {
      key: 'ebookFormats',
      type: 'string',
      label: 'Ebook formats',
      hint: 'Formats to look for, best first.',
      default: DEFAULT_EBOOK_FORMATS.join(','),
      format: 'list',
      options: DEFAULT_EBOOK_FORMATS,
      minItems: 1,
    },
    {
      key: 'audiobookFormats',
      type: 'string',
      label: 'Audiobook formats',
      hint: 'Single-file audiobooks only. A lone mp3 must be at least 50 MB to count as an audiobook.',
      default: DEFAULT_AUDIOBOOK_FORMATS.join(','),
      format: 'list',
      options: DEFAULT_AUDIOBOOK_FORMATS,
      minItems: 1,
    },
    {
      key: 'searchTimeoutSeconds',
      type: 'number',
      label: 'Search time (seconds)',
      hint: 'How long slskd listens for peers after the last answer. 4 to 12; the search is always cut off for BookOrbit at 17 seconds.',
      default: 6,
    },
    {
      key: 'searchDeadlineSeconds',
      type: 'number',
      label: 'Answer BookOrbit within (seconds)',
      hint: 'BookOrbit discards a search after 20 seconds, so the plugin answers with what it has by this point (default 17). Searches keep running and the retry gets their results.',
      default: 17,
    },
    {
      key: 'maxQueueLength',
      type: 'number',
      label: 'Longest peer queue',
      hint: 'Skip peers with more than this many people waiting. 0 means no limit.',
      default: 100,
    },
    {
      key: 'minUploadSpeedKBps',
      type: 'number',
      label: 'Slowest peer (KB/s)',
      hint: 'Skip peers slower than this. 0 means no limit.',
      default: 0,
    },
    {
      key: 'requireFreeSlot',
      type: 'boolean',
      label: 'Free upload slot only',
      hint: 'Only offer peers that can start sending straight away.',
      default: false,
    },
    {
      key: 'gateKey',
      type: 'string',
      label: 'File gate key (optional)',
      hint: 'Shared secret that the file gate was started with (GATE_SECRET). The key itself is never sent: each download link carries an HMAC of it. Leave empty if the gate has no secret.',
      default: '',
    },
    {
      key: 'maxEbookSizeMB',
      type: 'number',
      label: 'Largest ebook (MB)',
      hint: 'Anything bigger is more likely a scan or a bundle than a book.',
      default: 200,
    },
  ],

  /** Connectivity test used by BookOrbit's UI. */
  async test(config, host) {
    try {
      const base = baseOf(config);
      const res = await api(host, config, '/api/v0/application');
      if (res.status === 401 || res.status === 403) {
        return { success: false, error: 'slskd rejected the API key.' };
      }
      if (!res.ok) return { success: false, error: `slskd answered with HTTP ${res.status}.` };
      const app = await res.json().catch(() => ({}));
      const state = String(app?.server?.state ?? '');
      if (state && !/loggedin/i.test(state)) {
        return { success: false, error: `slskd is not logged in to Soulseek (${state}).` };
      }
      const gate = await host.fetch(`${base}/healthz`, { method: 'GET', headers: { 'User-Agent': USER_AGENT } }).catch(() => null);
      if (!gate?.ok) {
        return { success: false, error: 'slskd is reachable, but the file gate did not answer at <base>/healthz. Downloads would fail.' };
      }
      return { success: true, indexerName: 'Soulseek (slskd)' };
    } catch (err) {
      return { success: false, error: `Could not reach slskd: ${err?.message ?? 'unknown error'}` };
    }
  },

  async search(query, config, host, signal) {
    const mediaKind = query.mediaKind === 'audiobook' ? 'audiobook' : 'ebook';
    const formats = configuredFormats(config, mediaKind);
    if (formats.length === 0) {
      throw host.fail('unsupportedMedium', `no ${mediaKind} formats are configured for this indexer`);
    }
    if (signal?.aborted) return [];

    const title = String(query.title || '').trim();
    const author = normalizeAuthor(query.author);
    const texts = searchTexts(title, author);
    if (texts.length === 0) return [];

    const deadlineMs = clamp(toNumber(config.settings?.searchDeadlineSeconds) ?? DEFAULT_DEADLINE_SECONDS, 1, 19) * 1000;
    const startedAt = Date.now();
    const tasks = texts.map((text) => lookup(`search|${baseOf(config)}|${text}`, () => runSearch(text, config, host)));
    const settled = await settleWithin(tasks, Math.max(500, deadlineMs - (Date.now() - startedAt)));
    const unfinished = tasks.length - settled.length;
    if (unfinished > 0) {
      host.logger?.warn?.(`slskd: ${unfinished} of ${tasks.length} searches still running at the soft deadline; returning partial results`);
    }

    const failures = settled.filter((outcome) => outcome.status === 'rejected');
    const unauthorized = failures.find((outcome) => outcome.reason?.code === 'unauthorized');
    if (unauthorized) throw unauthorized.reason;

    const responses = settled.filter((outcome) => outcome.status === 'fulfilled').flatMap((outcome) => outcome.value);
    const releases = toReleases(responses, { title, author, mediaKind, formats, config, limit: query.limit || MAX_RESULTS });

    if (releases.length === 0 && unfinished > 0) {
      throw host.fail('timeout', 'slskd searches did not finish in time');
    }
    if (releases.length === 0 && failures.length === tasks.length) {
      throw host.fail(failures[0].reason?.code ?? 'error', `slskd search failed: ${failures[0].reason?.message ?? 'unknown error'}`);
    }
    host.logger?.log?.(`[slskd.search] queries=${texts.length} peers=${responses.length} releases=${releases.length}`);
    return releases;
  },

  async resolveFile(release, config, host, signal) {
    const target = readToken(release.guid);
    if (!target) throw host.fail('error', 'that release does not carry a Soulseek file reference');
    const format = (release.format || extensionOf(target.f) || '').toLowerCase();
    if (!format) throw host.fail('error', `"${release.title}" states no format, so there is no way to name the file`);

    // Queue the transfer unless slskd already has one that is waiting, running or finished.
    const existing = await transferOf(host, config, target, signal).catch(() => null);
    if (!existing || isFailed(existing.state)) {
      const res = await api(host, config, `/api/v0/transfers/downloads/${encodeURIComponent(target.u)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ filename: target.f, size: target.s }]),
        signal,
      }).catch((err) => {
        if (signal?.aborted) throw host.fail('timeout', 'Queueing the Soulseek transfer was cancelled.');
        throw host.fail('unreachable', `Could not reach slskd: ${err?.message ?? 'unknown error'}`);
      });
      if (res.status === 401 || res.status === 403) throw host.fail('unauthorized', 'slskd rejected the API key.');
      if (!res.ok && res.status !== 409) {
        const body = (await res.text().catch(() => '')).slice(0, 200);
        throw host.fail('error', `slskd refused to queue the transfer (HTTP ${res.status})${body ? `: ${body}` : ''}`);
      }
    }

    const authorInTitle = release.author && titleWords(release.title).includes(titleWords(release.author).split(' ').at(-1));
    const name = `${sanitizeFilename(release.author && !authorInTitle ? `${release.author} - ${release.title}` : release.title)}.${format}`;
    const proof = await gateProof(host, config, release.guid);
    return {
      url: `${fileBaseOf(config)}/file?id=${encodeURIComponent(release.guid)}${proof ? `&k=${proof}` : ''}`,
      fileName: name,
      sizeBytes: release.sizeBytes ?? target.s ?? null,
      format,
    };
  },
};

// ── search ────────────────────────────────────────────────────────────────────────────────────

/** "title author" first, then the bare title, then the main title without its subtitle. */
function searchTexts(title, author) {
  const main = title.split(/[:(—]| - /)[0];
  const variants = [[title, author], [title], [main]]
    .map((parts) => queryWords(parts.filter(Boolean).join(' ')))
    .filter(Boolean);
  return [...new Set(variants)].slice(0, 3);
}

/** Soulseek matches every word, so punctuation and one-letter noise only lose results. */
function queryWords(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 1 || /\d/.test(word))
    .join(' ');
}

/** Runs one slskd search to completion and returns the peers' responses. Never tied to BookOrbit's signal. */
async function runSearch(text, config, host) {
  const timeoutMs = clamp(toNumber(config.settings?.searchTimeoutSeconds) ?? 6, 4, 12) * 1000;
  const started = await api(host, config, '/api/v0/searches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      searchText: text,
      searchTimeout: timeoutMs,
      filterResponses: true,
      minimumResponseFileCount: 1,
      responseLimit: 100,
      fileLimit: 10000,
    }),
  });
  if (started.status === 401 || started.status === 403) throw failure('unauthorized', 'slskd rejected the API key.');
  if (started.status === 429) throw failure('throttled', 'slskd is rate limiting searches.');
  if (!started.ok) throw failure('error', `slskd refused the search (HTTP ${started.status}).`);
  const search = await started.json().catch(() => ({}));
  const id = search?.id;
  if (!id) throw failure('error', 'slskd did not return a search id.');

  try {
    const giveUp = Date.now() + SEARCH_GIVE_UP_MS;
    for (;;) {
      const state = await api(host, config, `/api/v0/searches/${encodeURIComponent(id)}`);
      if (state.ok) {
        const body = await state.json().catch(() => ({}));
        if (body?.isComplete || /completed/i.test(String(body?.state ?? ''))) break;
      }
      if (Date.now() > giveUp) break;
      await sleep(POLL_INTERVAL_MS);
    }
    const res = await api(host, config, `/api/v0/searches/${encodeURIComponent(id)}/responses`);
    if (!res.ok) throw failure('error', `slskd would not list the search responses (HTTP ${res.status}).`);
    const responses = await res.json().catch(() => []);
    return Array.isArray(responses) ? responses : [];
  } finally {
    api(host, config, `/api/v0/searches/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  }
}

function toReleases(responses, { title, author, mediaKind, formats, config, limit }) {
  const settings = config.settings ?? {};
  const maxQueue = toNumber(settings.maxQueueLength) ?? 100;
  const minSpeed = (toNumber(settings.minUploadSpeedKBps) ?? 0) * 1024;
  const requireFree = settings.requireFreeSlot === true || settings.requireFreeSlot === 'true';
  const maxBytes = (toNumber(settings.maxEbookSizeMB) ?? 200) * 1024 * 1024;

  const wanted = titleWords(title.split(/[:(—]| - /)[0]);
  const authorTokens = titleWords(author).split(' ').filter((word) => word.length > 1);
  const authorLast = authorTokens.at(-1) ?? '';

  const seen = new Set();
  const candidates = [];
  for (const response of responses) {
    const username = String(response?.username ?? '');
    if (!username) continue;
    const queueLength = toNumber(response.queueLength) ?? 0;
    const speed = toNumber(response.uploadSpeed) ?? 0;
    const freeSlot = response.hasFreeUploadSlot === true;
    if (requireFree && !freeSlot) continue;
    if (maxQueue > 0 && queueLength > maxQueue) continue;
    if (minSpeed > 0 && speed < minSpeed) continue;

    for (const file of Array.isArray(response.files) ? response.files : []) {
      const filename = String(file?.filename ?? '');
      const size = toNumber(file?.size);
      const ext = extensionOf(filename);
      if (!filename || !ext || file.isLocked === true || !formats.includes(ext)) continue;
      if (size === null || size <= 0) continue;
      if (mediaKind === 'ebook' && size > maxBytes) continue;
      if (mediaKind === 'audiobook' && ext === 'mp3' && size < MIN_MP3_AUDIOBOOK_BYTES) continue;

      // The title has to appear in the path: the file name, or the folder that holds it.
      const segments = filename.split(/[\\/]+/).filter(Boolean);
      const haystack = ` ${titleWords(segments.slice(-3).join(' '))} `;
      if (wanted && !haystack.includes(` ${wanted} `)) continue;
      const authorMatch = authorLast ? haystack.includes(` ${authorLast} `) : false;

      const key = `${username}\u0000${filename}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const token = makeToken(username, filename, size);
      if (token.length > MAX_GUID_CHARS) continue;
      candidates.push({
        token,
        score: scoreOf({ ext, formats, freeSlot, queueLength, speed, authorMatch, exactName: ` ${titleWords(baseName(filename))} `.includes(` ${wanted} `) }),
        release: {
          guid: token,
          title: displayTitle(segments, wanted),
          ...(title ? { bookTitle: title } : {}),
          ...(authorMatch && author ? { author } : {}),
          format: ext,
          sizeBytes: size,
          seeders: null,
          leechers: null,
          primaryFileCount: 1,
          extra: { username, queueLength, uploadSpeed: speed, freeUploadSlot: freeSlot },
        },
      });
    }
  }

  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((candidate) => candidate.release);
}

/** Higher is better: the format wanted most, a name that is the title, a peer that sends now. */
function scoreOf({ ext, formats, freeSlot, queueLength, speed, authorMatch, exactName }) {
  const formatRank = formats.indexOf(ext);
  return (
    (formats.length - formatRank) * 10 +
    (exactName ? 25 : 0) +
    (authorMatch ? 15 : 0) +
    (freeSlot ? 20 : 0) -
    Math.min(queueLength, 200) * 0.2 +
    Math.min(speed / (1024 * 1024), 10)
  );
}

/** Reads like a book: the file name, with the folder in front when the file name alone lacks the title. */
function displayTitle(segments, wanted) {
  const name = cleanName(baseName(segments.at(-1) ?? ''));
  const folder = cleanName(segments.at(-2) ?? '');
  if (wanted && !` ${titleWords(name)} `.includes(` ${wanted} `) && folder) return `${folder} - ${name}`.slice(0, 200);
  return name.slice(0, 200) || 'Untitled';
}

function cleanName(text) {
  return String(text).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// ── resolve ───────────────────────────────────────────────────────────────────────────────────

/** slskd's own record of one queued file, or null. */
async function transferOf(host, config, target, signal) {
  const res = await api(host, config, `/api/v0/transfers/downloads/${encodeURIComponent(target.u)}`, { signal });
  if (!res.ok) return null;
  const body = await res.json().catch(() => null);
  for (const directory of Array.isArray(body?.directories) ? body.directories : []) {
    for (const file of Array.isArray(directory.files) ? directory.files : []) {
      if (file.filename === target.f && !file.removed) return file;
    }
  }
  return null;
}

function isFailed(state) {
  const text = String(state ?? '');
  return /^completed/i.test(text) && !/succeeded/i.test(text);
}

// ── helpers ───────────────────────────────────────────────────────────────────────────────────

function api(host, config, path, options = {}) {
  const { headers = {}, signal, ...rest } = options;
  return host.fetch(`${baseOf(config)}${path}`, {
    method: 'GET',
    ...rest,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', 'X-API-Key': String(config.credential ?? ''), ...headers },
    ...(signal ? { signal } : {}),
  });
}

function baseOf(config) {
  return String(config.baseUrl ?? '').trim().replace(/\/+$/, '');
}

/** HMAC-SHA256 of the file id under the gate key, hex; '' when no key is configured. */
async function gateProof(host, config, id) {
  const key = String(config.settings?.gateKey ?? '').trim();
  if (!key) return '';
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw host.fail('error', 'A file gate key is set, but this host offers no Web Crypto to sign download links with.');
  const encoder = new TextEncoder();
  const cryptoKey = await subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await subtle.sign('HMAC', cryptoKey, encoder.encode(id)));
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fileBaseOf(config) {
  return baseOf(config);
}

function configuredFormats(config, mediaKind) {
  const key = mediaKind === 'audiobook' ? 'audiobookFormats' : 'ebookFormats';
  const fallback = mediaKind === 'audiobook' ? DEFAULT_AUDIOBOOK_FORMATS : DEFAULT_EBOOK_FORMATS;
  const raw = config.settings?.[key];
  const list = (Array.isArray(raw) ? raw : String(raw ?? fallback.join(',')).split(','))
    .map((value) => String(value).trim().toLowerCase())
    .filter((value) => fallback.includes(value));
  return [...new Set(list)];
}

/** Results are remembered, and a failure is forgotten so the next call tries again. */
function lookup(key, factory) {
  const now = Date.now();
  for (const [k, entry] of lookups) {
    if (now - entry.at > LOOKUP_TTL_MS) lookups.delete(k);
  }
  const hit = lookups.get(key);
  if (hit) return hit.promise;
  const promise = factory();
  lookups.set(key, { at: now, promise });
  promise.catch(() => lookups.delete(key));
  return promise;
}

/** Resolves with the outcomes that have settled within `ms`; slower promises are left out. */
async function settleWithin(promises, ms) {
  const outcomes = new Array(promises.length).fill(null);
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  const tracked = promises.map((promise, index) =>
    promise.then(
      (value) => { outcomes[index] = { status: 'fulfilled', value }; },
      (reason) => { outcomes[index] = { status: 'rejected', reason }; }
    )
  );
  await Promise.race([Promise.all(tracked), deadline]);
  clearTimeout(timer);
  return outcomes.filter(Boolean);
}

/** An error carrying a BookOrbit failure code, for use where `host` is not in scope. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function makeToken(username, filename, size) {
  return toBase64Url(JSON.stringify({ u: username, f: filename, s: size }));
}

function readToken(guid) {
  try {
    const parsed = JSON.parse(fromBase64Url(String(guid)));
    if (typeof parsed?.u === 'string' && typeof parsed?.f === 'string' && parsed.u && parsed.f) {
      return { u: parsed.u, f: parsed.f, s: toNumber(parsed.s) };
    }
  } catch {
    // Not one of ours.
  }
  return null;
}

function toBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(token) {
  const padded = token.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(token.length / 4) * 4, '=');
  const binary = atob(padded);
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

function extensionOf(filename) {
  const name = String(filename).split(/[\\/]+/).filter(Boolean).at(-1) ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function baseName(filename) {
  const name = String(filename).split(/[\\/]+/).filter(Boolean).at(-1) ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

function titleWords(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeAuthor(author) {
  if (!author) return '';
  let cleaned = String(author)
    .replace(/,\s*(?:\d{4}\s*-\s*(?:\d{4})?|(?:b\.|d\.|ca\.|fl\.)\s*\d{4})\s*\.?$/i, '')
    .trim();
  const parts = cleaned.split(',');
  if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
    cleaned = `${parts[1].trim()} ${parts[0].trim()}`;
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

function sanitizeFilename(title) {
  return (
    String(title || 'book')
      .replace(/[^\p{L}\p{N}\s._-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'book'
  );
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
