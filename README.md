# bookorbit-plugin-slskd

A [BookOrbit](https://github.com/bookorbit/bookorbit) indexer plugin that searches the Soulseek network
through your own [slskd](https://github.com/slskd/slskd) instance and downloads what it finds, with no
other service in the middle.

- Searches slskd directly and ranks the files peers offer (format, title and author match, free upload slot,
  queue length, speed).
- Ebooks, and single-file audiobooks (`m4b`, `m4a`, large `mp3`).
- Filters: peer queue length, minimum speed, free-slot-only, largest ebook, formats and their order.
- Answers BookOrbit inside its 20 second search limit and keeps searching in the background, so the retry
  is instant.
- Secrets are entered in BookOrbit's UI: the slskd API key in the indexer's credential field, and an
  optional file-gate key in the plugin's settings. Nothing secret lives in this repository or in the plugin file.
- A tiny companion service, the **file gate**, hands BookOrbit a file that slskd is still downloading
  (see [Why a gate](#why-a-gate)). It needs no slskd key.

Not affiliated with BookOrbit or slskd. Use it only for material you are entitled to download.

## How it works

```mermaid
flowchart LR
  BO[BookOrbit] -- "search / queue (X-API-Key)" --> RP[Reverse proxy]
  RP -- "/slskd/api/..." --> SL[slskd]
  BO -- "GET /slskd/file?id=..." --> RP
  RP -- "/slskd/file" --> GT[file gate]
  SL -- "finished file" --> DL[(downloads folder)]
  GT -- "waits for the file, streams it" --> DL
```

1. **Search.** The plugin starts up to three slskd searches (`title author`, `title`, main title without
   subtitle), reads the responses and keeps files in the formats you want whose path contains the requested
   title as whole words. Peers over your queue or speed limits, locked files and oversized ebooks are dropped.
2. **Grab.** `resolveFile` queues the transfer in slskd (once; repeats are recognised) and returns a URL on
   the gate.
3. **Delivery.** BookOrbit fetches that URL. The gate holds the request until slskd has put the finished file in
   its downloads folder, then streams it. BookOrbit imports it like any other direct download.

### Why a gate

BookOrbit's direct download fetches one URL, sends no credentials, and wants response headers within 30
seconds. A Soulseek transfer can wait in the uploader's queue for minutes, and slskd does not serve finished
files over HTTP. The gate bridges that: it sends headers after 20 seconds, then the file when it exists. It
waits at most 95 seconds (a Cloudflare tunnel drops a silent origin at about 100), so a transfer stuck in a
long peer queue ends in an error in BookOrbit; slskd keeps going, and **Try again** works once it is done.

## Requirements

- BookOrbit with indexer plugin support (`apiVersion: 1`).
- slskd 0.21 or newer, logged in to Soulseek, with an API key (`web.authentication.api_keys`).
- A **public https address** in front of slskd's API and the gate. BookOrbit refuses private addresses for
  indexers and for downloads, so `http://192.168.x.x:5030` will not work. See
  [docs/reverse-proxy.md](docs/reverse-proxy.md) for Caddy and nginx examples, including how to expose only the
  slskd endpoints the plugin uses and to restrict them to BookOrbit.
- Docker (or Node 20+) for the gate.

## Install

### 1. slskd: a download folder of its own

slskd must save finished files somewhere that is **not** watched by BookOrbit's Book Dock or any library;
otherwise the same file is imported twice. In `slskd.yml`:

```yaml
directories:
  downloads: /staging/slskd      # a dedicated folder
```

Create the folder, and (optional, enables automatic cleanup) `touch` a file named `.slskd-gate-staging` in it.

### 2. The file gate

```yaml
# gate/docker-compose.example.yml
services:
  slskd-gate:
    image: node:22-alpine
    container_name: slskd-gate
    restart: unless-stopped
    user: "1000:1000"            # a user that can read (and, for cleanup, delete in) the folder
    working_dir: /app
    command: ["node", "/app/gate.mjs"]
    environment:
      DOWNLOADS_DIR: /downloads
      PORT: "8288"
      # GATE_SECRET: choose-a-long-random-string     # optional, see Security
      # RETENTION_HOURS: "72"
    ports: ["8288:8288"]
    volumes:
      - ./gate.mjs:/app/gate.mjs:ro
      - /staging/slskd:/downloads     # the same folder slskd saves to (drop :ro if you want cleanup)
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
```

| Variable | Default | Meaning |
|---|---|---|
| `DOWNLOADS_DIR` | `/downloads` | slskd's downloads folder as mounted in the gate |
| `PORT` | `8288` | listen port |
| `GATE_SECRET` / `GATE_SECRET_FILE` | none | optional shared secret (see Security) |
| `HEADERS_AFTER_MS` | `20000` | when to send headers while waiting |
| `MAX_WAIT_MS` | `95000` | give up after this long |
| `POLL_MS` | `1500` | how often to look for the file |
| `RETENTION_HOURS` | `72` | delete files older than this; only if `.slskd-gate-staging` exists in the folder; `0` disables |

### 3. The plugin

Copy `plugin/index.mjs` to your BookOrbit data directory as `plugins/indexers/slskd/index.mjs` and restart
BookOrbit. The log should say `plugin_load ... loaded=N failed=0`. (BookOrbit's app directory may be
read-only; plugins live in its writable data volume.)

### 4. Add the indexer in BookOrbit

Settings, Indexers, add **Soulseek (slskd)**:

| Field | Value |
|---|---|
| Base URL | the public address, for example `https://books.example.org/slskd` |
| API key (credential) | your slskd API key |
| Settings | see below; the defaults are sensible |

Use **Test**: it checks the key, slskd's Soulseek login and the gate (`<Base URL>/healthz`).

## Settings

| Setting | Default | Meaning |
|---|---|---|
| Ebook formats | `epub,azw3,mobi,azw,pdf,fb2,djvu` | accepted formats, best first |
| Audiobook formats | `m4b,m4a,mp3` | single-file audiobooks; a lone `mp3` must be 50 MB or more |
| Search time (seconds) | 6 | how long slskd keeps listening after the last answer (4 to 12) |
| Answer BookOrbit within (seconds) | 17 | the plugin answers with what it has by then (1 to 19); searches continue |
| Longest peer queue | 100 | skip peers with more people waiting; 0 = no limit |
| Slowest peer (KB/s) | 0 | skip slower peers; 0 = no limit |
| Free upload slot only | off | only peers that can start at once |
| File gate key (optional) | empty | must equal the gate's `GATE_SECRET` |
| Largest ebook (MB) | 200 | bigger files are usually scans or bundles |

## Security

- The plugin never sends a secret in a URL. If a gate key is set, each download link carries an HMAC-SHA256
  of the file id under that key; the gate checks it in constant time. Without a key, anyone who can reach the
  gate and knows an exact remote file name can fetch a file that is already in your downloads folder, so
  either set a key or restrict the gate to BookOrbit at the proxy.
- Expose only what the plugin needs and only to BookOrbit's address. The proxy examples show an allow-list of
  slskd paths; do not publish the whole slskd API.
- The gate only serves files inside `DOWNLOADS_DIR`; names containing `..` are refused. The retention sweep
  deletes only inside that folder and only if you created the `.slskd-gate-staging` marker.
- The slskd API key is stored by BookOrbit as the indexer credential, not in this plugin.

## Limitations

- Multi-file audiobooks (a folder of mp3s) are not offered: BookOrbit takes one file per release.
- Long peer queues exceed the gate's 95 second wait; retry later.
- Soulseek results depend on who is online and sharing. Searching is eventually consistent: a retry can
  find more than the first try.
- The plugin does not auto-update; replace `index.mjs` and restart BookOrbit to upgrade.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Test says the key was rejected | wrong API key, or the proxy strips `X-API-Key` |
| Test says slskd is not logged in | slskd lost its Soulseek connection; check its logs |
| Test says the gate did not answer | `<Base URL>/healthz` is not routed to the gate |
| Search times out, retry works | normal for a first search; raise nothing, the retry reuses the search |
| Search returns nothing | the title must appear in the file or folder name; try fewer formats filters, or search by main title |
| Download fails with 504 | the peer has a long queue; wait and retry |
| Same book appears twice in the Book Dock | slskd downloads into a watched folder; give it its own folder |
| 403 from the gate | `GATE_SECRET` set on the gate but the plugin's *File gate key* is empty or different |

## Development

```sh
npm test      # no dependencies; Node 20+
```

The tests run the plugin against a mock slskd and the gate against a temporary folder.

## License

MIT, see [LICENSE](LICENSE).
