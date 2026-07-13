import os from "os";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import express from "express";
import WebTorrent from "webtorrent";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOWNLOAD_PATH =
  process.env.TORRENT_HELPER_DOWNLOAD_DIR ||
  path.join(os.tmpdir(), "torrent-helper", "downloads");
const DATA_DIR = process.env.TORRENT_HELPER_DATA_DIR || path.join(__dirname, "data");
const TORRENTS_DIR = path.join(DATA_DIR, "torrents");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const PORT = process.env.PORT || 3000;
const TORRENT_PORT = Number(process.env.TORRENT_HELPER_TORRENT_PORT) || 6881;
// must differ from TORRENT_PORT: webtorrent binds each to its own UDP socket,
// and binding two sockets to the same port from one process throws EADDRINUSE
const DHT_PORT = Number(process.env.TORRENT_HELPER_DHT_PORT) || TORRENT_PORT + 1;

fs.mkdirSync(DOWNLOAD_PATH, { recursive: true });
fs.mkdirSync(TORRENTS_DIR, { recursive: true });

const client = new WebTorrent({ torrentPort: TORRENT_PORT, dhtPort: DHT_PORT });
client.on("error", (err) => console.error("Client error:", err?.message || err));

let ffmpegAvailable = false;
spawn("ffmpeg", ["-version"])
  .on("error", () => {
    console.warn(
      "ffmpeg não encontrado no PATH — preview/transcode de .mkv (e outros containers não suportados pelo navegador) ficará indisponível. Use o Dockerfile incluído, ou instale ffmpeg localmente.",
    );
  })
  .on("spawn", () => {
    ffmpegAvailable = true;
  });

const torrents = new Map(); // infoHash -> Torrent
const logsByHash = new Map(); // infoHash -> string[]
const metaByHash = new Map(); // infoHash -> { paused, deselected: Set<number>, sequential, addedAt }

function pushLog(infoHash, msg) {
  if (!logsByHash.has(infoHash)) logsByHash.set(infoHash, []);
  const arr = logsByHash.get(infoHash);
  arr.push(msg);
  if (arr.length > 500) arr.splice(0, arr.length - 500);
}

function torrentFilePath(infoHash) {
  return path.join(TORRENTS_DIR, infoHash + ".torrent");
}

// --- State persistence (survives server restarts) ---
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return [];
  }
}

function saveState() {
  const state = [...torrents.values()].map((t) => {
    const meta = metaByHash.get(t.infoHash) || {};
    return {
      infoHash: t.infoHash,
      magnetURI: fs.existsSync(torrentFilePath(t.infoHash)) ? null : t.magnetURI || null,
      paused: !!meta.paused,
      deselected: meta.deselected ? [...meta.deselected] : [],
      sequential: meta.sequential !== false,
      addedAt: meta.addedAt || Date.now(),
    };
  });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function applyMeta(torrent) {
  const meta = metaByHash.get(torrent.infoHash);
  if (!meta) return;
  if (meta.paused) torrent.pause();
  torrent.strategy = meta.sequential === false ? "rarest" : "sequential";
  if (torrent.files) {
    for (const idx of meta.deselected) {
      const f = torrent.files[idx];
      if (f) f.deselect();
    }
  }
}

function watch(torrent) {
  const ih = torrent.infoHash;
  torrents.set(ih, torrent);

  torrent.on("warning", (err) => pushLog(ih, "WARNING: " + (err?.message || err)));
  torrent.on("error", (err) => pushLog(ih, "ERROR: " + (err?.message || err)));
  torrent.on("metadata", () => {
    pushLog(ih, "Metadata received.");
    try {
      const tfPath = torrentFilePath(ih);
      if (!fs.existsSync(tfPath) && torrent.torrentFile) {
        fs.writeFileSync(tfPath, torrent.torrentFile);
      }
    } catch (e) {
      pushLog(ih, "WARNING: failed to persist .torrent: " + (e?.message || e));
    }
    applyMeta(torrent);
    saveState();
  });
  torrent.on("done", () => pushLog(ih, "Download done."));

  applyMeta(torrent);
  saveState();
}

async function addTorrent(input, opts = {}) {
  // webtorrent destroys the second Torrent instance on a duplicate infoHash;
  // adding it again would silently clobber the good torrent already tracked here
  const existing = await client.get(input).catch(() => null);
  if (existing && torrents.has(existing.infoHash)) return torrents.get(existing.infoHash);

  return new Promise((resolve, reject) => {
    let torrent;
    try {
      torrent = client.add(input, { path: DOWNLOAD_PATH });
    } catch (err) {
      return reject(err);
    }
    let settled = false;
    torrent.once("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    const onInfoHash = () => {
      if (settled) return;
      settled = true;
      metaByHash.set(torrent.infoHash, {
        paused: !!opts.paused,
        deselected: new Set(opts.deselected || []),
        sequential: opts.sequential !== false,
        addedAt: opts.addedAt || Date.now(),
      });
      watch(torrent);
      resolve(torrent);
    };
    if (torrent.infoHash) onInfoHash();
    else torrent.once("infoHash", onInfoHash);
  });
}

async function removeTorrent(infoHash, { deleteFiles }) {
  const t = torrents.get(infoHash);
  if (!t) return false;
  killActiveTranscodes(infoHash);
  await client.remove(t, { destroyStore: !!deleteFiles });
  torrents.delete(infoHash);
  logsByHash.delete(infoHash);
  metaByHash.delete(infoHash);
  try {
    fs.unlinkSync(torrentFilePath(infoHash));
  } catch {}
  saveState();
  return true;
}

// --- Transcoding for containers browsers can't play natively (e.g. .mkv) ---
const NEEDS_TRANSCODE_EXTENSIONS = new Set(["mkv"]);
const activeTranscodes = new Map(); // infoHash -> Set<ChildProcess>
const durationCache = new Map(); // "infoHash:index" -> Promise<number|null>

function needsTranscode(filePath) {
  const ext = (filePath.split(".").pop() || "").toLowerCase();
  return NEEDS_TRANSCODE_EXTENSIONS.has(ext);
}

function trackTranscode(infoHash, child) {
  if (!activeTranscodes.has(infoHash)) activeTranscodes.set(infoHash, new Set());
  const set = activeTranscodes.get(infoHash);
  set.add(child);
  child.once("exit", () => set.delete(child));
}

function killActiveTranscodes(infoHash) {
  const set = activeTranscodes.get(infoHash);
  if (!set) return;
  for (const child of set) child.kill("SIGKILL");
  activeTranscodes.delete(infoHash);
}

function probeDuration(filePath) {
  return new Promise((resolve) => {
    const ff = spawn("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    let out = "";
    ff.stdout.on("data", (d) => (out += d));
    ff.on("error", () => resolve(null));
    ff.on("close", (code) => {
      const n = parseFloat(out);
      resolve(code === 0 && Number.isFinite(n) ? n : null);
    });
  });
}

function getDuration(infoHash, index, filePath) {
  const key = `${infoHash}:${index}`;
  if (!durationCache.has(key)) durationCache.set(key, probeDuration(filePath));
  return durationCache.get(key);
}

// webtorrent's per-file progress is an approximation for small files that
// share a partially-downloaded piece with other files, and can stray outside [0, 1]
function clampProgress(p) {
  return Math.max(0, Math.min(1, p || 0));
}

function statusOf(t, { logs = false } = {}) {
  const meta = metaByHash.get(t.infoHash) || {};
  const uploaded = t.uploaded || 0;
  const downloaded = t.downloaded || 0;
  return {
    infoHash: t.infoHash,
    name: t.name || null,
    length: t.length || null,
    numPeers: t.numPeers,
    progress: clampProgress(t.progress),
    downloaded,
    uploaded,
    ratio: downloaded > 0 ? uploaded / downloaded : uploaded > 0 ? Infinity : 0,
    downloadSpeed: t.downloadSpeed || 0,
    uploadSpeed: t.uploadSpeed || 0,
    timeRemaining: Number.isFinite(t.timeRemaining) ? t.timeRemaining : null,
    ready: !!t.ready,
    done: !!t.done,
    paused: !!meta.paused,
    sequential: meta.sequential !== false,
    files: (t.files || []).map((f, i) => ({
      index: i,
      path: f.path,
      length: f.length,
      progress: clampProgress(f.progress),
      selected: !meta.deselected?.has(i),
      type: f.type || null,
      needsTranscode: needsTranscode(f.path),
    })),
    ...(logs ? { logs: logsByHash.get(t.infoHash) || [] } : {}),
  };
}

const app = express();
app.use(express.static(__dirname));

app.get("/api/torrents", (req, res) => {
  res.json([...torrents.values()].map((t) => statusOf(t)));
});

app.post("/api/torrents", express.json(), async (req, res) => {
  const magnet = req.body?.magnet;
  if (typeof magnet !== "string" || !magnet.startsWith("magnet:?")) {
    return res.status(400).json({ error: "magnet inválido" });
  }
  try {
    const torrent = await addTorrent(magnet);
    res.json(statusOf(torrent));
  } catch (err) {
    res.status(400).json({ error: err?.message || String(err) });
  }
});

app.post(
  "/api/torrents/file",
  express.raw({ type: () => true, limit: "10mb" }),
  async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: "arquivo .torrent vazio" });
    }
    try {
      const torrent = await addTorrent(req.body);
      res.json(statusOf(torrent));
    } catch (err) {
      res.status(400).json({ error: err?.message || String(err) });
    }
  },
);

app.get("/api/torrents/:infoHash", (req, res) => {
  const t = torrents.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: "torrent não encontrado" });
  res.json(statusOf(t, { logs: true }));
});

app.post("/api/torrents/:infoHash/pause", (req, res) => {
  const t = torrents.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: "torrent não encontrado" });
  const meta = metaByHash.get(t.infoHash);
  meta.paused = true;
  t.pause();
  pushLog(t.infoHash, "Paused.");
  saveState();
  res.json(statusOf(t));
});

app.post("/api/torrents/:infoHash/resume", (req, res) => {
  const t = torrents.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: "torrent não encontrado" });
  const meta = metaByHash.get(t.infoHash);
  meta.paused = false;
  t.resume();
  pushLog(t.infoHash, "Resumed.");
  saveState();
  res.json(statusOf(t));
});

app.patch("/api/torrents/:infoHash", express.json(), (req, res) => {
  const t = torrents.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: "torrent não encontrado" });
  const meta = metaByHash.get(t.infoHash);
  if (typeof req.body?.sequential === "boolean") {
    meta.sequential = req.body.sequential;
    t.strategy = meta.sequential ? "sequential" : "rarest";
    pushLog(t.infoHash, "Strategy: " + t.strategy);
  }
  saveState();
  res.json(statusOf(t));
});

app.patch("/api/torrents/:infoHash/files/:index", express.json(), (req, res) => {
  const t = torrents.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: "torrent não encontrado" });
  const idx = Number(req.params.index);
  const file = t.files?.[idx];
  if (!file) return res.status(404).json({ error: "arquivo não encontrado" });

  const meta = metaByHash.get(t.infoHash);
  if (req.body?.selected === false) {
    file.deselect();
    meta.deselected.add(idx);
  } else {
    file.select();
    meta.deselected.delete(idx);
  }
  saveState();
  res.json(statusOf(t));
});

app.get("/api/torrents/:infoHash/files/:index/download", (req, res) => {
  const t = torrents.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: "torrent não encontrado" });
  const idx = Number(req.params.index);
  const file = t.files?.[idx];
  if (!file) return res.status(404).json({ error: "arquivo não encontrado" });

  const range = req.headers.range;
  let start = 0;
  let end = file.length - 1;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m || (!m[1] && !m[2])) {
      res.status(416).set("Content-Range", `bytes */${file.length}`);
      return res.end();
    }
    if (m[1]) start = parseInt(m[1], 10);
    if (m[2]) end = parseInt(m[2], 10);
    else end = file.length - 1;
    if (!m[1] && m[2]) {
      // suffix range: last N bytes
      start = Math.max(file.length - parseInt(m[2], 10), 0);
      end = file.length - 1;
    }
    if (start > end || end >= file.length) {
      res.status(416).set("Content-Range", `bytes */${file.length}`);
      return res.end();
    }
  }

  res.status(range ? 206 : 200);
  res.set({
    "Content-Type": file.type || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Content-Length": end - start + 1,
    "Content-Disposition": `inline; filename="${encodeURIComponent(file.name)}"`,
  });
  if (range) res.set("Content-Range", `bytes ${start}-${end}/${file.length}`);

  const stream = file.createReadStream({ start, end });
  stream.on("error", (err) => {
    if (!res.headersSent) res.status(500);
    res.end();
    pushLog(t.infoHash, "ERROR streaming file: " + (err?.message || err));
  });
  stream.pipe(res);
});

app.get("/api/torrents/:infoHash/files/:index/probe", async (req, res) => {
  const t = torrents.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: "torrent não encontrado" });
  const idx = Number(req.params.index);
  const file = t.files?.[idx];
  if (!file) return res.status(404).json({ error: "arquivo não encontrado" });
  if (!ffmpegAvailable) return res.status(503).json({ error: "ffmpeg indisponível no servidor" });

  const filePath = path.join(t.path, file.path);
  const duration = await getDuration(t.infoHash, idx, filePath);
  res.json({ duration });
});

app.get("/api/torrents/:infoHash/files/:index/transcode", (req, res) => {
  const t = torrents.get(req.params.infoHash);
  if (!t) return res.status(404).json({ error: "torrent não encontrado" });
  const idx = Number(req.params.index);
  const file = t.files?.[idx];
  if (!file) return res.status(404).json({ error: "arquivo não encontrado" });
  if (!ffmpegAvailable) return res.status(503).json({ error: "ffmpeg indisponível no servidor" });

  const seek = Math.max(0, parseFloat(req.query.t) || 0);
  const filePath = path.join(t.path, file.path);

  const ff = spawn("ffmpeg", [
    "-ss", String(seek),
    "-i", filePath,
    "-map", "0:v:0",
    "-map", "0:a:0?",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "23",
    "-c:a", "aac",
    "-b:a", "160k",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "-f", "mp4",
    "pipe:1",
  ]);
  trackTranscode(t.infoHash, ff);

  let stderrTail = "";
  ff.stderr.on("data", (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-2000);
  });
  ff.on("error", (err) => {
    if (!res.headersSent) res.status(500).json({ error: "falha ao iniciar ffmpeg: " + err.message });
    pushLog(t.infoHash, "ERROR transcode: " + err.message);
  });
  ff.on("close", (code) => {
    if (code && code !== 255) {
      // 255: ffmpeg killed by us (client disconnected/seeked) — not a real error
      pushLog(t.infoHash, `WARNING: ffmpeg saiu com código ${code}: ${stderrTail.split("\n").slice(-3).join(" | ")}`);
    }
    if (!res.writableEnded) res.end();
  });

  res.status(200).set({
    "Content-Type": "video/mp4",
    "Cache-Control": "no-store",
  });
  ff.stdout.pipe(res);

  res.on("close", () => ff.kill("SIGKILL"));
});

app.delete("/api/torrents/:infoHash", async (req, res) => {
  const deleteFiles = req.query.deleteFiles === "true";
  try {
    const removed = await removeTorrent(req.params.infoHash, { deleteFiles });
    if (!removed) return res.status(404).json({ error: "torrent não encontrado" });
    res.json({ removed: req.params.infoHash });
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

async function restoreState() {
  const state = loadState();
  for (const entry of state) {
    const tfPath = torrentFilePath(entry.infoHash);
    const input = fs.existsSync(tfPath) ? fs.readFileSync(tfPath) : entry.magnetURI;
    if (!input) continue;
    try {
      await addTorrent(input, {
        paused: entry.paused,
        deselected: entry.deselected,
        sequential: entry.sequential,
        addedAt: entry.addedAt,
      });
      console.log("Restored torrent " + entry.infoHash);
    } catch (err) {
      console.error("Failed to restore torrent " + entry.infoHash + ": " + (err?.message || err));
    }
  }
}

restoreState().then(() => {
  app.listen(PORT, () => {
    console.log(`torrent-helper rodando em http://localhost:${PORT}`);
    console.log(`downloads em ${DOWNLOAD_PATH}`);
  });
});
