// Torrent streaming sidecar for the Stremio addon.
//
// The engine that shipped with the stack never dialled a peer: every torrent it
// held sat at 0 sources and 0 connection attempts, so the panel had nothing to
// play and spun forever. This replaces it with one WebTorrent client, one
// torrent per infoHash, HTTP range serving, and a /ready endpoint the addon
// calls before it answers a stream: warm the swarm, select the episode, buffer
// the first megabytes, and report the throughput it actually achieved so the
// addon can refuse a source the swarm cannot feed.
const http = require('http');

let WebTorrent;

const PORT = Number(process.env.WT_PORT || 11471);
const TRACKERS = (process.env.WT_TRACKERS || [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'https://tracker.gbitt.info:443/announce',
].join(',')).split(',');

const VIDEO = /\.(mkv|mp4|avi|m4v|mov|webm|ts)$/i;

let client;
const torrents = new Map();
const pending = new Map();
// hash -> ms timestamp of the last range request. A torrent in this map recently
// is being watched, and dropping it is a 503 on the socket the player holds.
const lastServed = new Map();
// hash -> number of open HTTP responses. A player reading a range holds one; a
// background probe (the health canary asks /stream every 10 minutes) commits a
// different torrent, and dropping the one with an open reader stalls the show.
const active = new Map();
// hash -> ms of the last range request that ended with zero bytes served. A
// stalled source is the one the player errored on; the addon must not reuse it.
const stalls = new Map();
const started = Date.now();

// Trackers the addon puts in the stream URL (the Torrentio list, including
// the release's own tracker). They are the peers that actually hold the pack;
// the built-in list alone often finds two.
function requestTrackers(url) {
  const out = [];
  const raw = url && url.searchParams ? url.searchParams.getAll('tr') : [];
  for (const entry of raw) {
    for (const part of String(entry).split(',')) {
      const tracker = part.trim();
      if (/^(https?|udp|wss?):\/\//i.test(tracker)) out.push(tracker);
    }
  }
  return out;
}

function getTorrent(hash, budgetMs, extraTrackers) {
  const key = String(hash).toLowerCase();
  const cached = torrents.get(key);
  // fs-chunk-store destroys a torrent when a write fails (disk full, bad piece)
  // and _destroy empties torrent.files while the map still holds the object. A
  // dead torrent answers every request with 404 "no such file", so it must be
  // replaced instead of returned.
  if (cached && !cached.destroyed && cached.files && cached.files.length) return Promise.resolve(cached);
  if (cached) torrents.delete(key);
  if (pending.has(key)) return pending.get(key);
  // Any dead torrent of this hash left inside the client makes client.add
  // refuse the fresh one as a duplicate, so evict it before adding.
  for (const old of [...client.torrents]) {
    if (old.infoHash === key && (old.destroyed || !old.files || !old.files.length)) {
      try { client.remove(key, { destroyStore: true }); } catch (_) {}
    }
  }
  const budget = Math.max(1000, Math.min(Number(budgetMs) || 30000, 60000));
  const announce = [...new Set([...(extraTrackers || []), ...TRACKERS])];
  const promise = new Promise((resolve, reject) => {
    const torrent = client.add(key, { announce });
    let settled = false;
    let timer = null;
    const cleanup = () => { if (timer) clearTimeout(timer); pending.delete(key); };
    const drop = () => {
      if (torrents.get(key) === torrent) torrents.delete(key);
      try { client.remove(key, { destroyStore: true }); } catch (_) {}
    };
    const fail = (err) => {
      drop();
      if (settled) return;
      settled = true;
      if (String(err && err.message).includes('Cannot add duplicate torrent')) {
        // An older dead torrent of this hash is still in the client; evict it
        // and let the caller retry into a clean slot.
        try { client.remove(key, { destroyStore: true }); } catch (_) {}
      }
      cleanup();
      reject(err);
    };
    timer = setTimeout(() => fail(new Error('no metadata yet')), budget);
    torrent.on('metadata', () => {
      if (settled) return;
      settled = true;
      cleanup();
      torrents.set(key, torrent);
      console.log(`metadata ${key} files=${torrent.files.length} peers=${torrent.numPeers}`);
      resolve(torrent);
    });
    torrent.on('error', (err) => {
      console.log(`torrent error ${key.slice(0, 8)}: ${err && err.message}`);
      fail(err);
    });
    torrent.on('close', () => {
      if (torrents.get(key) === torrent) torrents.delete(key);
    });
  });
  pending.set(key, promise);
  return promise;
}

// Which file inside the pack is the one asked for: the episode by its SxxEyy
// name, else the biggest video (a film pack carries a sample beside it).
function pickIndex(torrent, idx, id) {
  const files = torrent.files || [];
  if (Number.isInteger(idx) && idx >= 0 && idx < files.length) return idx;
  const series = /:(\d+):(\d+)$/.exec(String(id || ''));
  if (series) {
    const season = Number(series[1]);
    const episode = Number(series[2]);
    const wanted = [
      new RegExp(`S0*${season}E0*${episode}\\b`, 'i'),
      new RegExp(`\\b${season}x0*${episode}\\b`, 'i'),
    ];
    const at = files.findIndex((file) => wanted.some((pattern) => pattern.test(String(file.name || ''))));
    if (at >= 0) return at;
  }
  let best = 0;
  let longest = -1;
  files.forEach((file, index) => {
    if (!VIDEO.test(String(file.name || ''))) return;
    const length = Number(file.length || 0);
    if (length > longest) {
      longest = length;
      best = index;
    }
  });
  return best;
}

function selectOnly(torrent, index) {
  const files = torrent.files || [];
  const want = files[index];
  // A fresh torrent is born with the whole pack selected at low priority. That
  // selection still pulls every other episode while one stream plays and takes
  // the peer slots the episode being read needs. Drop every low-priority
  // selection, keep the priority-1 read windows streams registered.
  for (const sel of [...(torrent._selections || [])]) {
    if (sel.priority !== 0) continue;
    try { torrent.deselect(sel.from, sel.to, sel.priority); } catch (_) {}
  }
  if (!want) return;
  try { want.select(); } catch (_) {}
}

function bufferedOf(torrent, index) {
  const file = torrent.files[index];
  if (!file) return 0;
  const length = Number(file.length || 0);
  if (typeof file.progress === 'number' && file.progress > 0) return file.progress * length;
  const overall = typeof torrent.progress === 'number' ? torrent.progress : 0;
  return overall * length;
}

function contentFor(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (['mp4', 'm4v'].includes(ext)) return 'video/mp4';
  if (ext === 'mkv') return 'video/x-matroska';
  if (ext === 'avi') return 'video/x-msvideo';
  if (ext === 'webm') return 'video/webm';
  return 'application/octet-stream';
}

function json(res, code, payload) {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(payload));
}

function statsShape() {
  const out = {};
  for (const [hash, torrent] of torrents) {
    out[hash] = {
      peers: torrent.numPeers,
      progress: Number(torrent.progress.toFixed(5)),
      downloaded: Number(torrent.downloaded || 0),
      stalledAt: Number(stalls.get(hash) || 0),
      wires: torrent.wires.map((wire) => ({ downSpeed: wire.downloadSpeed ? wire.downloadSpeed() : 0 })),
      files: torrent.files.map((file) => ({ name: file.name, length: file.length })),
    };
  }
  return out;
}

async function handleWarm(res, hash, budget) {
  try {
    const torrent = await getTorrent(hash, budget);
    json(res, 200, {
      ok: true,
      hash: String(hash).toLowerCase(),
      peers: torrent.numPeers,
      files: torrent.files.length,
      progress: Number(torrent.progress.toFixed(5)),
    });
  } catch (err) {
    json(res, 503, { ok: false, hash: String(hash).toLowerCase(), error: String(err.message || err) });
  }
}

// Warm, select the file, buffer the first megabytes, and measure what the swarm
// really delivers. A source that cannot beat the bitrate the file needs is a
// stream that stalls every few seconds, and the addon needs the number to know.
async function handleReady(res, hash, url) {
  const budget = Math.max(4000, Math.min(Number(url.searchParams.get('ms')) || 20000, 45000));
  const wantBytes = Math.max(1, Number(url.searchParams.get('mb')) || 6) * 1024 * 1024;
  const idxParam = url.searchParams.get('idx');
  const idx = idxParam === null || idxParam === '' ? null : Number(idxParam);
  const id = url.searchParams.get('id') || '';
  const began = Date.now();
  let torrent;
  try {
    torrent = await getTorrent(hash, budget, requestTrackers(url));
  } catch (err) {
    json(res, 503, { ok: false, hash: String(hash).toLowerCase(), error: String(err.message || err) });
    return;
  }
  const index = pickIndex(torrent, idx, id);
  selectOnly(torrent, index);
  // A commit is a promise: the player is about to ask for this hash, so it is
  // protected from the next commit even before the first range arrives.
  lastServed.set(String(hash).toLowerCase(), Date.now());
  const file = torrent.files[index];
  const sampleAt = Date.now();
  let speedSum = 0;
  let speedSamples = 0;
  while (Date.now() - began < budget) {
    speedSum += Number(torrent.downloadSpeed || 0);
    speedSamples += 1;
    if (bufferedOf(torrent, index) >= wantBytes) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  const seconds = Math.max(1, (Date.now() - sampleAt) / 1000);
  const averageSpeed = speedSamples ? speedSum / speedSamples : Number(torrent.downloadSpeed || 0);
  const mbps = (averageSpeed * 8) / 1e6;
  json(res, 200, {
    ok: true,
    hash: String(hash).toLowerCase(),
    idx: index,
    name: file ? file.name : null,
    length: file ? Number(file.length) : 0,
    buffered: Math.round(bufferedOf(torrent, index)),
    peers: torrent.numPeers,
    mbps: Number(mbps.toFixed(2)),
    waitedMs: Date.now() - began,
  });
}

// Warm a batch of candidates, select the right file in each, and measure what
// each swarm really delivers over a fixed window. Measuring them together is
// deliberate: the addon deselects the losers the moment playback starts, so the
// winner gets the whole pipe, and a shared measurement still ranks the cheap
// bitrates above the expensive ones.
async function handleProbe(res, url) {
  const hashes = String(url.searchParams.get('hashes') || '').split(',').filter(Boolean).slice(0, 8);
  const idxList = String(url.searchParams.get('idx') || '').split(',');
  const id = url.searchParams.get('id') || '';
  const budget = Math.max(6000, Math.min(Number(url.searchParams.get('ms')) || 14000, 30000));
  if (!hashes.length) {
    json(res, 200, { ok: true, rows: [] });
    return;
  }
  const began = Date.now();
  // A fresh torrent needs longer than the slice measurement itself to fetch its
  // metadata; timing it out here turns every candidate into a zero row.
  const loadBudget = Math.max(budget, 10000);
  const loaded = await Promise.all(hashes.map((hash) => getTorrent(hash, loadBudget).catch(() => null)));
  const indexFor = (torrent, k) => {
    const raw = idxList[k];
    const idx = raw === '' || raw === undefined ? null : Number(raw);
    return pickIndex(torrent, idx, id);
  };
  const indices = loaded.map((torrent, k) => (torrent ? indexFor(torrent, k) : null));
  loaded.forEach((torrent, k) => {
    if (!torrent) return;
    selectOnly(torrent, indices[k]);
  });
  await new Promise((resolve) => setTimeout(resolve, 600));

  // Read slices through the same HTTP handler the player hits. A swarm that
  // answers the header but cannot deliver a mid-file piece is exactly the
  // source that plays for ten seconds and stalls, so measure what the player
  // will read, not what the torrent counter happens to add.
  const fetchSlice = (hash, idx, start, length, timeoutMs) => new Promise((resolve) => {
    const t0 = Date.now();
    let bytes = 0;
    let firstByteMs = -1;
    let settled = false;
    const finish = (full) => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch (_) {}
      resolve({ bytes, firstByteMs, ms: Date.now() - t0, full });
    };
    const req = http.get({
      host: '127.0.0.1',
      port: PORT,
      path: `/${hash}/${idx}`,
      headers: { Range: `bytes=${start}-${start + length - 1}`, 'user-agent': 'wt-probe' },
      timeout: timeoutMs,
    }, (resp) => {
      if (resp.statusCode >= 400) { resp.resume(); finish(false); return; }
      resp.on('data', (chunk) => {
        if (firstByteMs < 0) firstByteMs = Date.now() - t0;
        bytes += chunk.length;
        if (bytes >= length) finish(true);
      });
      resp.on('end', () => finish(bytes >= length));
      resp.on('error', () => finish(false));
    });
    req.on('timeout', () => finish(false));
    req.on('error', () => finish(false));
    setTimeout(() => finish(false), timeoutMs + 200).unref();
  });

  const perCandidateMs = Math.max(1800, Math.min(4000, budget - (Date.now() - began) - 900));
  const rows = await Promise.all(loaded.map(async (torrent, k) => {
    const hash = hashes[k];
    if (!torrent) return { hash, ok: false, mbps: 0 };
    const index = indices[k];
    const file = torrent.files[index];
    const length = file ? Number(file.length) : 0;
    if (!file || !length) return { hash, ok: false, idx: index, mbps: 0 };
    const sliceLen = Math.min(512 * 1024, length);
    // A slice at the start plus one tens of megabytes in: the Fire TV buffers
    // and seeks at offsets like 62 MB, and that is where a starving swarm dies.
    const midStart = Math.min(Math.max(0, Math.floor(length * 0.1)), 64 * 1024 * 1024);
    const midLen = Math.max(1, Math.min(sliceLen, length - midStart));
    const tests = [fetchSlice(hash, index, 0, sliceLen, perCandidateMs)];
    if (midStart + midLen > sliceLen) tests.push(fetchSlice(hash, index, midStart, midLen, perCandidateMs));
    const results = await Promise.all(tests);
    const totalBytes = results.reduce((sum, r) => sum + r.bytes, 0);
    const elapsedMs = Math.max(1, ...results.map((r) => r.ms));
    const ok = results.every((r) => r.full) && totalBytes > 0;
    const mbps = Number((((totalBytes * 8) / (elapsedMs / 1000)) / 1e6).toFixed(2));
    return {
      hash,
      ok,
      idx: index,
      name: file.name,
      length,
      peers: torrent.numPeers,
      progress: Number(torrent.progress.toFixed(5)),
      mbps,
    };
  }));
  console.log(`probe ${rows.map((r) => `${String(r.hash).slice(0, 8)}/${r.idx} ${r.ok ? 'ok' : 'fail'} ${r.mbps}Mbps`).join(' ')}`);
  json(res, 200, { ok: true, seconds: Number(((Date.now() - began) / 1000).toFixed(1)), rows });
}

// Commit to one source: drop every other torrent so the whole pipe feeds this
// one, select only the episode, and buffer a real cushion before the player
// asks for its first byte. A stream that starts with a minute in hand does not
// stall on the five-second dips.
async function handleCommit(res, url, hash) {
  const budget = Math.max(6000, Math.min(Number(url.searchParams.get('ms')) || 30000, 60000));
  const wantBytes = Math.max(2, Number(url.searchParams.get('mb')) || 12) * 1024 * 1024;
  const idxParam = url.searchParams.get('idx');
  const idx = idxParam === null || idxParam === '' ? null : Number(idxParam);
  const id = url.searchParams.get('id') || '';
  const key = String(hash).toLowerCase();
  // A commit is a promise that the player is about to read this hash: pin it so
  // the idle sweep does not drop the freshly chosen torrent a minute later,
  // before the first range request arrives.
  lastServed.set(key, Date.now());
  const began = Date.now();
  let torrent;
  try {
    torrent = await getTorrent(key, budget);
  } catch (err) {
    json(res, 503, { ok: false, hash: key, error: String(err.message || err) });
    return;
  }
  // Everything else is competing for the same peers and the same pipe - except a
  // torrent the player is reading right now. Dropping that one is what turned a
  // range request into 503 "source unavailable" while the title was still on
  // screen, so anything served in the last two minutes stays.
  const IDLE_MS = 120000;
  for (const [other] of [...torrents.entries()]) {
    if (other === key) continue;
    if ((active.get(other) || 0) > 0) {
      console.log(`commit ${key.slice(0, 8)}: keeping ${other.slice(0, 8)} (active stream)`);
      continue;
    }
    const servedAt = lastServed.get(other) || 0;
    if (Date.now() - servedAt < IDLE_MS) {
      console.log(`commit ${key.slice(0, 8)}: keeping ${other.slice(0, 8)} (read ${Math.round((Date.now() - servedAt) / 1000)}s ago)`);
      continue;
    }
    try {
      // Keep the on-disk store: a swarm switch or an episode rewatch must not
      // wipe pieces that are already cached (the store is reused on re-add).
      client.remove(other, { destroyStore: false });
      torrents.delete(other);
      lastServed.delete(other);
      console.log(`commit ${key.slice(0, 8)}: dropped ${other.slice(0, 8)}`);
    } catch (err) {
      console.log(`commit drop failed ${other.slice(0, 8)}: ${err && err.message}`);
    }
  }
  const index = pickIndex(torrent, idx, id);
  selectOnly(torrent, index);
  const file = torrent.files[index];
  // `need` is the bitrate the file demands. A swarm that cannot reach it is not
  // going to buffer this file however long the wait, so the wait is cut short
  // and the addon moves to the next candidate instead of the player opening a
  // source that starves.
  const need = Number(url.searchParams.get('need')) || 0;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const sampleAt = Date.now();
  const base = Number(torrent.downloaded || 0);
  let best = 0;
  let gained = 0;
  let shortfall = 0;
  while (Date.now() - began < budget) {
    gained = Math.max(0, Number(torrent.downloaded || 0) - base);
    const seconds = Math.max(1, (Date.now() - sampleAt) / 1000);
    const rate = (gained * 8) / (seconds * 1e6);
    if (rate > best) best = rate;
    if (gained >= wantBytes) break;
    const elapsed = Date.now() - sampleAt;
    if (need > 0 && elapsed > 5000) {
      shortfall = rate < need * 0.9 ? shortfall + 1 : 0;
      if (shortfall >= 3) {
        console.log(`commit ${key.slice(0, 8)} giving up: ${rate.toFixed(2)}Mbps under ${need.toFixed(2)}Mbps needed`);
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  json(res, 200, {
    ok: true,
    hash: key,
    idx: index,
    name: file ? file.name : null,
    length: file ? Number(file.length) : 0,
    buffered: Math.round(gained),
    wanted: Math.round(wantBytes),
    peers: torrent.numPeers,
    mbps: Number(best.toFixed(2)),
    shortfall: shortfall >= 3,
    waitedMs: Date.now() - began,
  });
}

async function handleFile(req, res, hash, index, url) {
  const began = Date.now();
  const isProbe = String(req.headers['user-agent'] || '') === 'wt-probe';
  if (!isProbe) {
    console.log(`req ${String(hash).toLowerCase().slice(0, 8)}/${index} ${req.headers.range || 'full'} ua=${String(req.headers['user-agent'] || '').slice(0, 24)} ip=${String((req.socket && req.socket.remoteAddress) || '').replace('::ffff:', '')}`);
  }
  if (!isProbe) lastServed.set(String(hash).toLowerCase(), Date.now());
  let torrent;
  try {
    torrent = await getTorrent(hash, 30000, requestTrackers(url));
  } catch (err) {
    res.writeHead(503, { 'content-type': 'text/plain' }).end(String(err.message || err));
    return;
  }
  const file = torrent.files[index];
  if (!file) {
    res.writeHead(404).end('no such file');
    return;
  }
  selectOnly(torrent, index);
  const activeKey = String(hash).toLowerCase();
  active.set(activeKey, (active.get(activeKey) || 0) + 1);

  const headers = { 'content-type': contentFor(file.name), 'accept-ranges': 'bytes' };
  const range = req.headers.range;
  const total = file.length;
  let stream;
  if (range) {
    const [fromRaw, toRaw] = String(range).replace('bytes=', '').split('-');
    const suffix = !fromRaw && toRaw ? Number(toRaw) : 0;
    const from = suffix ? Math.max(0, total - suffix) : Number(fromRaw || 0);
    // The player asks with an open range (bytes=N-) and keeps reading until the
    // response ends. Cutting that response at a fixed 4 MB makes the client
    // stall at every boundary to open the next one, which is the 10-second
    // pause on a Fire TV. Serve the requested range to the end of the file and
    // let HTTP back-pressure pace the read stream.
    const to = toRaw ? Math.min(Number(toRaw), total - 1) : total - 1;
    headers['content-range'] = `bytes ${from}-${to}/${total}`;
    headers['content-length'] = to - from + 1;
    res.writeHead(206, headers);
    stream = file.createReadStream({ start: from, end: to });
  } else {
    headers['content-length'] = total;
    res.writeHead(200, headers);
    stream = file.createReadStream();
  }
  // A player that seeks away closes the socket mid-read, the stream errors with
  // PREMATURE_CLOSE, and an unhandled 'error' takes the whole process down:
  // systemd restarts it, every torrent is dropped, and the panel hangs again.
  stream.on('error', (err) => {
    console.log(`stream aborted ${hash}/${index}: ${err.code || err.message}`);
    try { res.destroy(); } catch (_) {}
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const n = (active.get(activeKey) || 1) - 1;
    if (n > 0) active.set(activeKey, n); else active.delete(activeKey);
  };
  // One journal line per request: which file, what slice, how long until the
  // first byte, and how many bytes actually made it to the player.
  let sent = 0;
  let firstByteMs = -1;
  stream.on('data', (chunk) => {
    if (firstByteMs < 0) firstByteMs = Date.now() - began;
    sent += chunk.length;
  });
  res.on('close', () => {
    release();
    try { stream.destroy(); } catch (_) {}
    if (!res.writableEnded) {
      if (sent === 0) stalls.set(activeKey, Date.now());
      if (!isProbe) console.log(`abort ${String(hash).toLowerCase().slice(0, 8)}/${index} ${range || 'full'} sent=${sent} ms=${Date.now() - began}`);
    }
  });
  res.on('finish', () => release());
  res.on('finish', () => {
    if (sent > 0) stalls.delete(activeKey);
    if (!isProbe) console.log(`serve ${String(hash).toLowerCase().slice(0, 8)}/${index} ${range || 'full'} bytes=${sent} firstByteMs=${firstByteMs} ms=${Date.now() - began} ip=${String(req.socket && req.socket.remoteAddress || '').replace('::ffff:', '')}`);
  });
  stream.pipe(res);
}

const IDLE_EVICT_MS = 10 * 60 * 1000;
const IDLE_SWEEP_MS = 60 * 1000;

function start() {
  client = new WebTorrent();
  // PICK_FAST never calls /commit, so eviction on commit alone lets every
  // streamed title sit in /tmp/webtorrent until the disk fills and every write
  // starts failing. Sweep idle torrents here and delete their store.
  setInterval(() => {
    for (const [hash, torrent] of [...torrents.entries()]) {
      if (pending.has(hash)) continue;
      if ((active.get(hash) || 0) > 0) continue;
      const servedAt = lastServed.get(hash) || 0;
      if (Date.now() - servedAt < IDLE_EVICT_MS) continue;
      try { client.remove(hash, { destroyStore: false }); } catch (_) {}
      torrents.delete(hash);
      lastServed.delete(hash);
      console.log(`idle ${hash.slice(0, 8)}: dropped`);
    }
  }, IDLE_SWEEP_MS).unref();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);

    if (url.pathname === '/healthz') {
      json(res, 200, {
        up: Math.round((Date.now() - started) / 1000),
        torrents: [...torrents.entries()].map(([hash, t]) => ({
          hash,
          peers: t.numPeers,
          downloaded: t.downloaded,
          files: t.files.length,
          progress: Number(t.progress.toFixed(5)),
        })),
      });
      return;
    }

    // The old engine's shape, which the addon reads to resolve an episode's file
    // index inside a season pack.
    if (url.pathname === '/stats.json') {
      json(res, 200, statsShape());
      return;
    }

    // The addon health-checks ${STREAMING}/settings, and STREAMING is this
    // sidecar when the browser path is in use. Answer it from the streaming
    // server so a healthy stack is not reported as down.
    if (url.pathname === '/settings') {
      const upstream = http.get({ host: '127.0.0.1', port: 11470, path: '/settings' }, (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      });
      upstream.on('error', () => { try { res.writeHead(502).end('upstream'); } catch (_) {} });
      return;
    }

    if (parts[0] === 'warm' && parts[1]) {
      await handleWarm(res, parts[1], url.searchParams.get('ms'));
      return;
    }

    if (parts[0] === 'commit' && parts[1]) {
      await handleCommit(res, url, parts[1]);
      return;
    }

    if (parts[0] === 'probe') {
      await handleProbe(res, url);
      return;
    }

    if (parts[0] === 'ready' && parts[1]) {
      await handleReady(res, parts[1], url);
      return;
    }

    const hash = parts[0];
    const index = Number(parts[1] || 0);
    if (!hash || !/^[0-9a-f]{40}$/i.test(hash)) {
      res.writeHead(400).end('bad hash');
      return;
    }
    await handleFile(req, res, hash.toLowerCase(), index, url);
  });

  server.listen(PORT, '0.0.0.0', () => console.log(`webtorrent streamer on :${PORT}`));
}

// Nothing a single stream does may kill the process.
process.on('uncaughtException', (err) => console.log('uncaught', err && err.code, err && err.message));
process.on('unhandledRejection', (err) => console.log('unhandled', err && err.message));

(async () => {
  const mod = await import('webtorrent');
  WebTorrent = mod.default || mod;
  start();
})().catch((err) => {
  console.error('webtorrent failed to load', err);
  process.exit(1);
});
