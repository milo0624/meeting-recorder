"use strict";

/* ── 設定與用量：存在 localStorage（單一裝置使用，跟原 Windows 版
   用同一台電腦的 SQLite 概念相同，只是換成瀏覽器儲存）───────────── */
const STORAGE_KEY = "meeting_recorder_settings_v1";
const USAGE_KEY = "meeting_recorder_usage_v1";

const MODEL_LIMITS = {
  "gemini-flash-latest": { rpm: 10, rpd: 250, tpm: 250000 },
  "gemini-flash-lite-latest": { rpm: 15, rpd: 1000, tpm: 250000 },
  "gemini-pro-latest": { rpm: 5, rpd: 100, tpm: 250000 },
};

// Worker 的 /upload 會把整個音檔先上傳到 Gemini File API，但這一步本身
// 還是有大小上限——實測大約 14MB 原始檔案左右就容易被拒絕或逾時。
// 這裡在送出前先擋掉超過上限的檔案，避免使用者等了老半天才收到失敗訊息。
// 外部錄的大檔案（例如 1 小時 40MB 的會議錄音）現在不用再手動轉檔：
// 下面的 compressAudio() 會在瀏覽器裡自動壓成小 MP3 再送出，見 processAudio()。
const MAX_UPLOAD_BYTES = 14 * 1024 * 1024;

/* ── 瀏覽器內壓縮：解碼 → 單聲道 16kHz → MP3（lamejs，在背景執行緒編碼）──
   語音辨識不需要高音質：16kHz 單聲道 24kbps，1 小時約 10.8MB，
   剛好能塞進上面 14MB 的上限。超過約 70 分鐘就自動降到 16kbps / 8kbps。 */
const COMPRESS_RATE = 16000;
const COMPRESS_TARGET_BYTES = 13 * 1024 * 1024; // 留一點安全邊際

function pickBitrate(durationSec, targetBytes) {
  for (const kbps of [24, 16, 8]) {
    if ((durationSec * kbps * 1000) / 8 <= targetBytes) return kbps;
  }
  return 8; // 再長也只能盡量壓了，送出前仍會再檢查一次大小
}

/* ── 長錄音自動分段 ──
   一次丟 100 多分鐘給 Gemini 只做一份摘要，後半段很容易被略過，
   所以超過 40 分鐘就切成每段約 35 分鐘，各自整理再合併成一份。 */
const SPLIT_OVER_SEC = 40 * 60;
const SEGMENT_SEC = 35 * 60;
// 讀不到長度的檔案，超過這個大小就先解碼確認（24kbps 約 40 分鐘 = 7MB）
const PROBE_BYTES = 4 * 1024 * 1024;

function decodeToBuffer(arrayBuffer) {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  // 用 16kHz 的 OfflineAudioContext 解碼，瀏覽器會直接重新取樣成 16kHz，
  // 記憶體用量只有 48kHz 解碼的 1/3（長錄音在手機上才不容易爆掉）
  const ctx = new Ctx(1, COMPRESS_RATE, COMPRESS_RATE);
  return new Promise((resolve, reject) => {
    // 舊版 Safari 只支援 callback 寫法，兩種都接
    const p = ctx.decodeAudioData(arrayBuffer, resolve, reject);
    if (p && p.then) p.then(resolve, reject);
  });
}

function toMonoInt16(audioBuffer) {
  const n = audioBuffer.length;
  const chs = [];
  for (let c = 0; c < audioBuffer.numberOfChannels; c++) chs.push(audioBuffer.getChannelData(c));
  const out = new Int16Array(n);
  const k = chs.length;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < k; c++) s += chs[c][i];
    s /= k;
    out[i] = s < -1 ? -32768 : s > 1 ? 32767 : Math.round(s * 32767);
  }
  return out;
}

/**
 * 把音檔壓成小 MP3。onProgress(文字) 用來更新畫面。
 * targetBytes 有給的話，會依錄音長度自動挑位元率，讓結果小於這個大小。
 */
async function compressAudio(blob, { targetBytes = COMPRESS_TARGET_BYTES, onProgress = () => {} } = {}) {
  const samples = await decodeToSamples(blob, onProgress);
  const kbps = pickBitrate(samples.length / COMPRESS_RATE, targetBytes);
  const base = (blob.name || "meeting").replace(/\.[^.]+$/, "");
  return encodeMp3(samples, kbps, `${base}_壓縮.mp3`, onProgress);
}

async function decodeToSamples(blob, onProgress) {
  const source = await openAudio(blob, onProgress);
  return source.read(0, source.length, onProgress);
}

/* 開啟音檔，回傳 { length, read(from, to) }，單位是 16kHz 的取樣數。
   瀏覽器一次解碼整個長檔會失敗（48kHz 約 90 分鐘就超過單次上限），手機記憶體
   也不夠。所以先找出每個音框在檔案裡的位置，每次只讀 5 分鐘來解碼。支援：
     - iPhone / Apple Watch 的 .m4a，以及網頁錄音產生的分段 mp4（AAC 或 Opus）
     - 網頁錄音的 webm、ogg（Opus）
   其他格式才用原本的整檔解碼。 */
async function openAudio(blob, onProgress) {
  onProgress("讀取音檔中…");
  try {
    const index = (await parseM4a(blob)) || (await parseWebm(blob)) || (await parseOgg(blob));
    if (index) {
      const source = frameSource(blob, index);
      await source.read(0, Math.min(source.length, COMPRESS_RATE * 5), () => {}); // 先試解 5 秒
      return source;
    }
  } catch (e) {
    console.warn("無法分段讀取，改用整檔解碼", e);
  }
  onProgress("解碼音檔中（長錄音需要一點時間）…");
  const all = toMonoInt16(await decodeToBuffer(await blob.arrayBuffer()));
  return { length: all.length, read: async (from, to) => all.slice(from, to) };
}

const AAC_FRAME = 1024; // 每個 AAC 音框的取樣數
const OPUS_RATE = 48000; // Opus 的時間單位固定是 48kHz
const OPUS_PREROLL_SEC = 0.08; // Opus 從中間開始解碼，前 80ms 還不準，要多解再丟掉
const DECODE_CHUNK_SEC = 300;

/* 音框索引：{ codec: "aac" | "opus", sizes, offsets, rate, frameLen, channels, rateIndex }
   sizes / offsets 是每個音框在檔案裡的大小與位置，frameLen 是每個音框的取樣數 */
function frameSource(blob, index) {
  const { codec, sizes, offsets, rate, frameLen } = index;
  const length = Math.floor((sizes.length * frameLen * COMPRESS_RATE) / rate);
  const toFrame = (n) => Math.min(sizes.length, Math.round((n / COMPRESS_RATE) * (rate / frameLen)));
  const toSample = (frames) => Math.floor((frames * frameLen * COMPRESS_RATE) / rate);
  const preroll = codec === "opus" ? Math.ceil((OPUS_PREROLL_SEC * rate) / frameLen) : 0;

  // 把第 a～b 個音框重新包裝成瀏覽器能單獨解碼的小檔
  async function decodeFrames(a, b) {
    const start = Math.max(0, a - preroll);
    const lo = offsets[start], hi = offsets[b - 1] + sizes[b - 1];
    const raw = new Uint8Array(await blob.slice(lo, hi).arrayBuffer());
    const frames = [];
    for (let i = start; i < b; i++) frames.push(raw.subarray(offsets[i] - lo, offsets[i] - lo + sizes[i]));
    const file = codec === "opus" ? packOgg(frames, index) : packAdts(frames, index);
    const samples = toMonoInt16(await decodeToBuffer(file.buffer));
    return samples.subarray(toSample(a - start));
  }

  return {
    length,
    async read(from, to, onProgress = () => {}) {
      const a = toFrame(from), b = toFrame(to);
      const step = Math.ceil((DECODE_CHUNK_SEC * rate) / frameLen);
      const out = new Int16Array(to - from);
      for (let f = a; f < b; f += step) {
        onProgress(`解碼音檔中…${Math.floor(((f - a) / (b - a)) * 100)}%`);
        const part = await decodeFrames(f, Math.min(b, f + step));
        const at = toSample(f - a);
        if (at < out.length) out.set(part.subarray(0, out.length - at), at);
      }
      return out;
    },
  };
}

// AAC：每個音框前面加上 ADTS 標頭
function packAdts(frames, { rateIndex, channels }) {
  const out = new Uint8Array(frames.reduce((sum, f) => sum + f.length + 7, 0));
  let w = 0;
  for (const f of frames) {
    const len = f.length + 7;
    out[w] = 0xff;
    out[w + 1] = 0xf1;
    out[w + 2] = (1 << 6) | (rateIndex << 2) | (channels >> 2); // AAC-LC
    out[w + 3] = ((channels & 3) << 6) | (len >> 11);
    out[w + 4] = (len >> 3) & 0xff;
    out[w + 5] = ((len & 7) << 5) | 0x1f;
    out[w + 6] = 0xfc;
    out.set(f, w + 7);
    w += len;
  }
  return out;
}

const OGG_CRC = Uint32Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = (r << 1) ^ (r & 0x80000000 ? 0x04c11db7 : 0);
  return r;
});

// Opus：包成 Ogg 檔
function packOgg(frames, { channels, frameLen }) {
  const text = (t) => Array.from(t, (c) => c.charCodeAt(0));
  const pages = [];
  // granule 是到這一頁結束為止的取樣數；type：2 = 第一頁，4 = 最後一頁
  const addPage = (packets, granule, type) => {
    const lacing = [];
    for (const p of packets) {
      for (let n = p.length; ; n -= 255) { lacing.push(Math.min(n, 255)); if (n < 255) break; }
    }
    const page = new Uint8Array(27 + lacing.length + packets.reduce((sum, p) => sum + p.length, 0));
    const d = new DataView(page.buffer);
    page.set(text("OggS"));
    page[5] = type;
    d.setUint32(6, granule, true); // 一次最多 5 分鐘，不會超過 32 位元
    d.setUint32(14, 1, true);
    d.setUint32(18, pages.length, true);
    page[26] = lacing.length;
    page.set(lacing, 27);
    let w = 27 + lacing.length;
    for (const p of packets) { page.set(p, w); w += p.length; }
    let crc = 0;
    for (let i = 0; i < page.length; i++) crc = (crc << 8) ^ OGG_CRC[(crc >>> 24) ^ page[i]];
    d.setUint32(22, crc >>> 0, true);
    pages.push(page);
  };

  // OpusHead：版本 1、聲道數、pre-skip 0、48kHz、增益 0、一般聲道配置
  addPage([Uint8Array.from([...text("OpusHead"), 1, channels, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0])], 0, 2);
  addPage([Uint8Array.from([...text("OpusTags"), 0, 0, 0, 0, 0, 0, 0, 0])], 0, 0);
  let packets = [], segs = 0;
  frames.forEach((f, i) => {
    const need = Math.floor(f.length / 255) + 1; // 一頁最多 255 格
    if (segs + need > 255) { addPage(packets, i * frameLen, 0); packets = []; segs = 0; }
    packets.push(f);
    segs += need;
  });
  addPage(packets, frames.length * frameLen, 4);

  const out = new Uint8Array(pages.reduce((sum, p) => sum + p.length, 0));
  let w = 0;
  for (const p of pages) { out.set(p, w); w += p.length; }
  return out;
}

// 循序讀檔：一次抓 1MB 進來慢慢用，避免每個小區塊都讀一次檔案，也不用整檔載入。
// 回傳 pos 開始、最多 len 位元組的 DataView（靠近檔尾時會比較短）
function blobReader(blob) {
  const WINDOW = 1024 * 1024;
  let base = 0, buf = new ArrayBuffer(0);
  return async (pos, len) => {
    const end = Math.min(blob.size, pos + len);
    if (pos < base || end > base + buf.byteLength) {
      buf = await blob.slice(pos, Math.max(end, pos + WINDOW)).arrayBuffer();
      base = pos;
    }
    return new DataView(buf, pos - base, Math.max(0, end - pos));
  };
}

// 收集 Opus 音框的位置。每個音框長度必須一樣，否則時間會算錯，add() 會丟出錯誤
function opusFrames(channels) {
  const sizes = [], offsets = [];
  let frameLen = 0;
  return {
    async add(read, offset, size) {
      const d = await read(offset, Math.min(size, 2));
      if (!d.byteLength) throw new Error("Opus 音框是空的");
      // 第一個位元組（TOC）記錄這個音框有多長，見 RFC 6716 第 3.1 節
      const toc = d.getUint8(0), config = toc >> 3, code = toc & 3;
      const ms = config < 12 ? [10, 20, 40, 60][config & 3] : config < 16 ? [10, 20][config & 1] : [2.5, 5, 10, 20][config & 3];
      const n = code === 0 ? 1 : code < 3 ? 2 : d.byteLength > 1 ? d.getUint8(1) & 63 : 0;
      const len = (ms * n * OPUS_RATE) / 1000;
      if (!len || (frameLen && len !== frameLen)) throw new Error("Opus 音框長度不固定");
      frameLen = len;
      sizes.push(size);
      offsets.push(offset);
    },
    result: () => (sizes.length ? { codec: "opus", sizes, offsets, rate: OPUS_RATE, frameLen, channels } : null),
  };
}

// 讀 OpusHead（webm / ogg 都有），回傳聲道數；超過雙聲道的特殊配置回傳 0
function opusHeadChannels(d) {
  if (d.byteLength < 19 || d.getUint32(0) !== 0x4f707573 || d.getUint32(4) !== 0x48656164) return 0; // "OpusHead"
  const channels = d.getUint8(9);
  return d.getUint8(18) === 0 && channels <= 2 ? channels : 0;
}

// 讀 webm（Chrome / Android 網頁錄音）裡每個 Opus 音框的位置。不是就回傳 null
async function parseWebm(blob) {
  const read = blobReader(blob);
  if (blob.size < 4 || (await read(0, 4)).getUint32(0) !== 0x1a45dfa3) return null;

  // 只需要走進這幾層，其他區塊直接跳過。邊錄邊存的 webm 沒寫 Segment 和 Cluster
  // 的長度，但這兩層本來就要走進去，所以不需要知道
  const ENTER = new Set([0x18538067 /* Segment */, 0x1654ae6b /* Tracks */, 0xae /* TrackEntry */,
    0x1f43b675 /* Cluster */, 0xa0 /* BlockGroup */]);
  let track = {}, opus = null, frames = null;
  for (let pos = 0; pos < blob.size; ) {
    const h = await read(pos, 12);
    // 標頭：<ID><長度>，兩者都是可變長度，開頭有幾個 0 就多幾個位元組
    const idLen = Math.clz32(h.getUint8(0)) - 23;
    if (idLen > 4 || idLen >= h.byteLength) break; // 檔尾不完整（錄音中斷）就用前面讀到的
    let id = 0;
    for (let i = 0; i < idLen; i++) id = id * 256 + h.getUint8(i);
    const first = h.getUint8(idLen), sizeLen = Math.clz32(first) - 23;
    if (sizeLen > 8 || idLen + sizeLen > h.byteLength) break;
    let size = first & (0xff >> sizeLen);
    for (let i = 1; i < sizeLen; i++) size = size * 256 + h.getUint8(idLen + i);
    pos += idLen + sizeLen;

    if (id === 0xae) track = {};
    if (ENTER.has(id)) continue;
    if (pos + size > blob.size) break;

    if (id === 0xd7) { // TrackNumber
      track.number = (await read(pos + size - 1, 1)).getUint8(0);
    } else if (id === 0x63a2) { // CodecPrivate
      track.channels = opusHeadChannels(await read(pos, size));
    } else if (id === 0xa3 || id === 0xa1) { // SimpleBlock / Block
      if (!opus) {
        if (!track.channels) return null;
        opus = track;
        frames = opusFrames(opus.channels);
      }
      const b = await read(pos, 4); // 軌道編號 1、時間 2、旗標 1
      if (b.getUint8(0) === (0x80 | opus.number)) {
        if (b.getUint8(3) & 0x06) return null; // 一個區塊塞多個音框，網頁錄音不會這樣
        await frames.add(read, pos + 4, size - 4);
      }
    }
    pos += size;
  }
  return frames && frames.result();
}

// 讀 ogg（Firefox 網頁錄音）裡每個 Opus 音框的位置。不是就回傳 null
async function parseOgg(blob) {
  const read = blobReader(blob);
  let frames = null, serial = 0, skip = 1; // 第一頁是 OpusHead，之後還有一個 OpusTags 要跳過
  for (let pos = 0; pos + 27 <= blob.size; ) {
    const h = await read(pos, 27 + 255);
    if (h.getUint32(0) !== 0x4f676753) { if (pos) break; return null; } // "OggS"
    const count = h.getUint8(26);
    if (h.byteLength < 27 + count) break;
    const lacing = Array.from({ length: count }, (_, i) => h.getUint8(27 + i));
    const continued = h.getUint8(5) & 1, pageSerial = h.getUint32(14);
    let at = pos + 27 + count;
    const next = at + lacing.reduce((sum, n) => sum + n, 0);
    if (next > blob.size) break;

    if (!frames) {
      const channels = opusHeadChannels(await read(at, next - at));
      if (!channels) return null;
      frames = opusFrames(channels);
      serial = pageSerial;
    } else {
      if (pageSerial !== serial) return null;
      if (!skip && (continued || lacing[count - 1] === 255)) return null; // 音框跨頁，位置不連續
      let size = 0;
      for (const n of lacing) {
        size += n;
        if (n === 255) continue;
        if (skip) skip--;
        else await frames.add(read, at, size);
        at += size;
        size = 0;
      }
    }
    pos = next;
  }
  return frames && frames.result();
}

// 讀 .m4a / 分段 mp4，找出每個音框的位置。不是 AAC-LC 或 Opus 就回傳 null
async function parseM4a(blob) {
  const u32 = (d, o) => d.getUint32(o);
  const tag = (d, o) => String.fromCharCode(d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3));

  // 最外層只讀每個區塊的標頭，不把整個檔案載入記憶體
  let moov = null;
  for (let pos = 0; pos + 8 <= blob.size; ) {
    const h = new DataView(await blob.slice(pos, pos + 16).arrayBuffer());
    let size = u32(h, 0);
    const type = tag(h, 4);
    if (pos === 0 && type !== "ftyp") return null;
    if (size === 1) size = u32(h, 8) * 2 ** 32 + u32(h, 12);
    if (size === 0) size = blob.size - pos;
    if (size < 8) return null;
    if (type === "moov") { moov = new DataView(await blob.slice(pos + 8, pos + size).arrayBuffer()); break; }
    pos += size;
  }
  if (!moov) return null;

  const boxes = (d) => {
    const list = [];
    for (let o = 0; o + 8 <= d.byteLength; ) {
      const size = u32(d, o);
      if (size < 8 || o + size > d.byteLength) break;
      list.push({ type: tag(d, o + 4), data: new DataView(d.buffer, d.byteOffset + o + 8, size - 8) });
      o += size;
    }
    return list;
  };
  const find = (d, ...path) => {
    for (const t of path) {
      const b = d && boxes(d).find((x) => x.type === t);
      d = b ? b.data : null;
    }
    return d;
  };

  const trak = boxes(moov).filter((b) => b.type === "trak")
    .find((b) => { const h = find(b.data, "mdia", "hdlr"); return h && tag(h, 8) === "soun"; });
  const stbl = trak && find(trak.data, "mdia", "minf", "stbl");
  if (!stbl) return null;

  // 分段 mp4 邊錄邊存，每隔一小段就有一個 moof，記錄接下來那段音框的大小
  async function fragments() {
    const sizes = [], offsets = [];
    const trackId = (() => { const h = find(trak.data, "tkhd"); return u32(h, h.getUint8(0) === 1 ? 20 : 12); })();
    const mvex = find(moov, "mvex");
    const trex = mvex && boxes(mvex).find((b) => b.type === "trex" && u32(b.data, 4) === trackId);
    const read = blobReader(blob);
    for (let pos = 0; pos + 8 <= blob.size; ) {
      const h = await read(pos, 16);
      let size = u32(h, 0);
      if (size === 1 && h.byteLength === 16) size = u32(h, 8) * 2 ** 32 + u32(h, 12);
      if (size === 0) size = blob.size - pos;
      if (size < 8) break;
      if (tag(h, 4) === "moof" && pos + size <= blob.size) {
        for (const { type, data } of boxes(await read(pos + 8, size - 8))) {
          const tfhd = type === "traf" && find(data, "tfhd");
          if (!tfhd || u32(tfhd, 4) !== trackId) continue;
          const flags = u32(tfhd, 0);
          let o = 8, base = pos, defaultSize = trex ? u32(trex.data, 16) : 0;
          if (flags & 0x1) { base = u32(tfhd, o) * 2 ** 32 + u32(tfhd, o + 4); o += 8; }
          if (flags & 0x2) o += 4;
          if (flags & 0x8) o += 4;
          if (flags & 0x10) defaultSize = u32(tfhd, o);
          let at = base;
          for (const { data: trun } of boxes(data).filter((b) => b.type === "trun")) {
            const f = u32(trun, 0), n = u32(trun, 4);
            let p = 8;
            if (f & 0x1) { at = base + trun.getInt32(p); p += 4; }
            if (f & 0x4) p += 4;
            for (let i = 0; i < n; i++) {
              if (f & 0x100) p += 4;
              const len = f & 0x200 ? u32(trun, p) : defaultSize;
              if (f & 0x200) p += 4;
              if (f & 0x400) p += 4;
              if (f & 0x800) p += 4;
              if (!len || at + len > blob.size) return { sizes, offsets }; // 檔尾不完整（錄音中斷）
              sizes.push(len);
              offsets.push(at);
              at += len;
            }
          }
        }
      }
      pos += size;
    }
    return { sizes, offsets };
  }

  const stsd = find(stbl, "stsd"), stsz = find(stbl, "stsz"), stsc = find(stbl, "stsc");
  const stco = find(stbl, "stco"), co64 = find(stbl, "co64");
  if (!stsd || !stsz || !stsc || !(stco || co64) || u32(stsd, 4) !== 1) return null;
  const count = u32(stsz, 8), fixed = u32(stsz, 4);

  if (tag(stsd, 12) === "Opus") { // Chrome 錄的 audio/mp4 裡面其實是 Opus
    // 音訊設定固定 36 位元組，後面接 dOps：版本 1、聲道數 1、…、聲道配置在第 10 位
    const dOps = find(new DataView(stsd.buffer, stsd.byteOffset + 8 + 36, stsd.byteLength - 8 - 36), "dOps");
    if (count || !dOps || dOps.byteLength < 11 || dOps.getUint8(10) !== 0) return null;
    const channels = dOps.getUint8(1);
    if (!channels || channels > 2) return null;
    const { sizes, offsets } = await fragments();
    const frames = opusFrames(channels), read = blobReader(blob);
    for (let i = 0; i < sizes.length; i++) await frames.add(read, offsets[i], sizes[i]);
    return frames.result();
  }
  if (tag(stsd, 12) !== "mp4a") return null;

  // esds 裡的 AudioSpecificConfig：05 <長度> <設定>
  const entry = new Uint8Array(stsd.buffer, stsd.byteOffset, stsd.byteLength);
  let e = 0;
  while (e + 4 < entry.length && tag(stsd, e) !== "esds") e++;
  if (e + 4 >= entry.length) return null;
  let q = e + 8; // 跳過 "esds" 與版本
  const readTag = () => {
    const t = entry[q++];
    let len = 0, b;
    do { b = entry[q++]; len = (len << 7) | (b & 0x7f); } while (b & 0x80);
    return { t, len };
  };
  if (readTag().t !== 3) return null;
  const flags = entry[q + 2];
  q += 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x40 ? 1 + entry[q + 3] : 0) + (flags & 0x20 ? 2 : 0);
  if (readTag().t !== 4) return null;
  q += 13;
  if (readTag().t !== 5) return null;
  const objectType = entry[q] >> 3;
  const rateIndex = ((entry[q] & 7) << 1) | (entry[q + 1] >> 7);
  const channels = (entry[q + 1] >> 3) & 15;
  const rate = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000][rateIndex];
  const shortFrame = (entry[q + 1] >> 2) & 1; // 960 取樣的特殊格式
  if (objectType !== 2 || !rate || !channels || channels > 2 || shortFrame) return null;

  const info = { codec: "aac", rate, rateIndex, channels, frameLen: AAC_FRAME };
  if (!count) { // 分段 mp4（iPhone 網頁錄音）：索引分散在每個 moof 裡
    const { sizes, offsets } = await fragments();
    return sizes.length ? { ...info, sizes, offsets } : null;
  }
  const sizes = new Uint32Array(count), offsets = new Float64Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixed || u32(stsz, 12 + i * 4);

  const chunkCount = u32(stco || co64, 4), runs = u32(stsc, 4);
  let k = 0;
  for (let r = 0; r < runs; r++) {
    const first = u32(stsc, 8 + r * 12), per = u32(stsc, 12 + r * 12);
    const next = r + 1 < runs ? u32(stsc, 20 + r * 12) : chunkCount + 1;
    for (let c = first; c < next && k < count; c++) {
      let pos = stco ? u32(stco, 4 + c * 4) : u32(co64, c * 8) * 2 ** 32 + u32(co64, 4 + c * 8);
      for (let n = 0; n < per && k < count; n++, k++) { offsets[k] = pos; pos += sizes[k]; }
    }
  }
  if (k !== count || offsets[count - 1] + sizes[count - 1] > blob.size) return null;
  return { ...info, sizes, offsets };
}

// 注意：samples 的記憶體會直接轉交給背景執行緒，呼叫後就不能再用
async function encodeMp3(samples, kbps, filename, onProgress) {
  const mins = Math.round(samples.length / COMPRESS_RATE / 60);
  const blobOut = await new Promise((resolve, reject) => {
    const worker = new Worker("mp3-worker.js");
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === "progress") onProgress(`壓縮中…${m.pct}%（約 ${mins} 分鐘錄音，${kbps}kbps）`);
      else if (m.type === "done") { worker.terminate(); resolve(m.blob); }
      else if (m.type === "error") { worker.terminate(); reject(new Error(m.message)); }
    };
    worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || "壓縮執行緒錯誤")); };
    worker.postMessage({ samples, sampleRate: COMPRESS_RATE, kbps }, [samples.buffer]);
  });
  return new File([blobOut], filename, { type: "audio/mpeg" });
}

// 讀錄音長度（秒）；讀不到回傳 null（瀏覽器錄的 webm 常常沒寫長度）
function probeDuration(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("audio");
    const finish = (d) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(d) && d > 0 ? d : null);
    };
    const timer = setTimeout(() => finish(null), 5000);
    a.preload = "metadata";
    a.onloadedmetadata = () => finish(a.duration);
    a.onerror = () => finish(null);
    a.src = url;
  });
}

// 在理想切點前後 30 秒內找最安靜的半秒，避免把一句話切成兩半
function quietestCut(samples, ideal) {
  const win = COMPRESS_RATE / 2, span = COMPRESS_RATE * 30;
  let best = ideal, bestSum = Infinity;
  for (let p = ideal - span; p + win <= Math.min(samples.length, ideal + span); p += win) {
    let sum = 0;
    for (let i = p; i < p + win; i += 4) sum += Math.abs(samples[i]);
    if (sum < bestSum) { bestSum = sum; best = p + win / 2; }
  }
  return best;
}

// 切成數段 MP3，回傳 [{ blob, start, end }]（start / end 是整場錄音的秒數）
// 一次只把一段放進記憶體，手機處理長錄音才不會爆掉
async function splitAudio(source, name, onProgress) {
  const total = source.length;
  const n = Math.ceil(total / COMPRESS_RATE / SEGMENT_SEC);
  const base = (name || "meeting").replace(/\.[^.]+$/, "");
  const segments = [];
  let from = 0;
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    const ideal = Math.floor((total * (i + 1)) / n);
    const report = (t) => onProgress(`第 ${i + 1}/${n} 段：${t}`);
    let samples = await source.read(from, last ? total : ideal + COMPRESS_RATE * 30, report);
    if (!last) samples = samples.slice(0, quietestCut(samples, ideal - from));
    const to = from + samples.length;
    const file = await encodeMp3(samples, 24, `${base}_第${i + 1}段.mp3`, report);
    segments.push({ blob: file, start: from / COMPRESS_RATE, end: to / COMPRESS_RATE });
    from = to;
  }
  return segments;
}

function fmtTime(sec) {
  const t = Math.max(0, Math.floor(sec)), p2 = (n) => String(n).padStart(2, "0");
  return `${Math.floor(t / 3600)}:${p2(Math.floor(t / 60) % 60)}:${p2(t % 60)}`;
}

function fmtMB(bytes) { return (bytes / 1024 / 1024).toFixed(1) + "MB"; }

/* ── 下載或分享一個檔案（iOS 走分享選單，其他走下載）──────────── */
async function shareOrDownload(file, title) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title });
      return;
    } catch { /* 使用者取消分享，改走下載 */ }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function loadSettings() {
  try {
    return { model: "gemini-flash-latest", workerUrl: "", userId: "", ...JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") };
  } catch {
    return { model: "gemini-flash-latest", workerUrl: "", userId: "" };
  }
}
function saveSettings(s) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
}

function loadUsage() {
  try {
    return JSON.parse(localStorage.getItem(USAGE_KEY) || "[]");
  } catch {
    return [];
  }
}
function recordUsage(entry) {
  const rows = loadUsage();
  rows.push({ ts: Date.now(), ...entry });
  // 只留 3 天內的資料，避免 localStorage 無限長大
  const cutoff = Date.now() - 3 * 24 * 3600 * 1000;
  localStorage.setItem(USAGE_KEY, JSON.stringify(rows.filter(r => r.ts >= cutoff)));
}
function usageStats(model) {
  const limits = MODEL_LIMITS[model] || MODEL_LIMITS["gemini-flash-latest"];
  const rows = loadUsage();
  const now = Date.now();

  // RPD 用「太平洋時間」的日期分界，跟原本 Windows 版一致
  const pacToday = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);

  let rpd = 0, rpm = 0, tpm = 0, tokensToday = 0;
  for (const r of rows) {
    const pacDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
    }).format(r.ts);
    if (pacDate === pacToday) { rpd += 1; tokensToday += r.total || 0; }
    if (now - r.ts <= 60_000) { rpm += 1; tpm += r.total || 0; }
  }
  return {
    rpd: { used: rpd, limit: limits.rpd },
    rpm: { used: rpm, limit: limits.rpm },
    tpm: { used: tpm, limit: limits.tpm },
  };
}
function wouldExceed(model) {
  const s = usageStats(model);
  const hit = [];
  if (s.rpd.limit && s.rpd.used >= s.rpd.limit) hit.push(`今日請求數已達上限 ${s.rpd.used}/${s.rpd.limit}（RPD）`);
  if (s.rpm.limit && s.rpm.used >= s.rpm.limit) hit.push(`本分鐘請求數已達上限 ${s.rpm.used}/${s.rpm.limit}（RPM）`);
  if (s.tpm.limit && s.tpm.used >= s.tpm.limit) hit.push(`本分鐘 token 數已達上限 ${s.tpm.used}/${s.tpm.limit}（TPM）`);
  return hit;
}

/* ── 報告樣板（對應原本的 report.py）─────────────────────────── */
function cleanFragment(raw) {
  let text = (raw || "").trim();
  const m = text.match(/^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/);
  if (m) text = m[1].trim();
  return text;
}
function buildDocument(fragment, title = "會議記錄") {
  const generatedAt = new Date().toLocaleString("zh-TW", { hour12: false });
  return `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body{font-family:"PingFang TC","Noto Sans TC",-apple-system,sans-serif;line-height:1.7;color:#222;background:#f5f6f8;margin:0;padding:32px 16px;}
  .report{max-width:860px;margin:0 auto;background:#fff;padding:40px 48px;border-radius:12px;box-shadow:0 2px 16px rgba(0,0,0,.08);}
  h1{font-size:24px;margin:0 0 4px;}
  .meta{color:#888;font-size:13px;margin-bottom:28px;border-bottom:2px solid #eee;padding-bottom:16px;}
  h2{font-size:19px;color:#1a5e2e;margin:32px 0 12px;border-left:4px solid #2c7a3d;padding-left:10px;}
  h3{font-size:16px;margin:20px 0 8px;}
  ul,ol{padding-left:22px;} li{margin:4px 0;}
  table{border-collapse:collapse;width:100%;margin:12px 0;font-size:14px;}
  th,td{border:1px solid #d9dce1;padding:8px 12px;text-align:left;vertical-align:top;}
  th{background:#eef3ef;font-weight:600;}
  blockquote{border-left:3px solid #ccc;margin:12px 0;padding:4px 16px;color:#555;}
</style></head><body><div class="report">
<h1>${title}</h1><div class="meta">產生時間：${generatedAt}　·　會議錄音助理（Gemini）</div>
${cleanFragment(fragment)}
</div></body></html>`;
}
function buildPreview(fragment) {
  return `<style>
    body{font-family:"PingFang TC","Noto Sans TC",-apple-system,sans-serif;color:#222;margin:12px;}
    h2{color:#1a5e2e;} table{border-collapse:collapse;} th,td{border:1px solid #bbb;padding:4px 8px;} th{background:#eef3ef;}
  </style>${cleanFragment(fragment)}`;
}

/* ── DOM 參照 ─────────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);
const elapsedEl = $("elapsed");
const statusText = $("statusText");
const statusDot = $("statusDot");
const recordBtn = $("recordBtn");
const recordLabel = $("recordLabel");
const extraInput = $("extraInput");
const busyRow = $("busyRow");
const busyText = $("busyText");
const vuSegs = Array.from(document.querySelectorAll(".vu__seg"));
const resultSection = $("resultSection");
const resultFrame = $("resultFrame");
const saveBtn = $("saveBtn");
const downloadRawBtn = $("downloadRawBtn");

let settings = loadSettings();
let lastReportHtml = null;
let lastFailedBlob = null; // 處理失敗時保留這次的錄音，供使用者下載救援

/* ── 錄音狀態 ─────────────────────────────────────────────────── */
let mediaRecorder = null;
let mediaStream = null;
let chunks = [];
let recording = false;
let starting = false; // 防止快速連點時重複啟動（會造成多組計時器疊加，停止時清不乾淨）
let startedAt = 0;
let recordedSec = 0;
let timerHandle = null;
let audioCtx = null, analyser = null, analyserData = null, vuHandle = null;

/* ── 防止螢幕自動鎖定（錄音中、處理中）──
   手機一鎖屏，網頁錄音和上傳都可能中斷。切到別的 App 再回來時，
   系統會收回鎖定，所以要重新申請。舊瀏覽器不支援就略過。 */
let wakeLock = null;
let processing = false;
async function updateWakeLock() {
  const want = recording || processing;
  try {
    if (want && !wakeLock && "wakeLock" in navigator && document.visibilityState === "visible") {
      const lock = await navigator.wakeLock.request("screen");
      lock.addEventListener("release", () => { if (wakeLock === lock) wakeLock = null; });
      wakeLock = lock;
      if (!recording && !processing) { wakeLock = null; await lock.release(); }
    } else if (!want && wakeLock) {
      const lock = wakeLock;
      wakeLock = null;
      await lock.release();
    }
  } catch { /* 省電模式等情況會被拒絕，不影響錄音 */ }
}
document.addEventListener("visibilitychange", updateWakeLock);

async function startRecording() {
  if (recording || starting) return; // 錄音中或正在啟動時，忽略重複點擊
  starting = true;
  downloadRawBtn.hidden = true;
  lastFailedBlob = null;
  recordBtn.disabled = true; // 取得麥克風權限的過程中先鎖住按鈕，避免連點

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    alert("無法取得麥克風權限：" + e.message);
    starting = false;
    recordBtn.disabled = false;
    return;
  }

  chunks = [];
  // 錄音格式優先順序：iOS/Safari 只支援 audio/mp4（AAC）——這剛好是 Gemini
  // 官方支援的格式之一。Chrome/Android 才會落到 ogg/webm。
  // webm 不在 Gemini 官方文件列出的支援格式（WAV/MP3/AIFF/AAC/OGG/FLAC）內，
  // 只是實務上多半也能被接受；若上傳失敗，優先確認是不是卡在這裡。
  const candidates = ["audio/mp4", "audio/ogg;codecs=opus", "audio/webm;codecs=opus"];
  const mimeType = candidates.find((t) => MediaRecorder.isTypeSupported(t)) || "";
  // 語音錄音不需要音樂等級的位元率。原本用 48kbps，1 小時的會議約 21.6MB，
  // 已經超過下面 MAX_UPLOAD_BYTES（14MB）的安全上限；降到 24kbps 之後
  // 1 小時約 10.8MB，錄到 80 分鐘左右才會撞到上限，語音清晰度仍然足夠。
  const recorderOptions = mimeType ? { mimeType, audioBitsPerSecond: 24000 } : { audioBitsPerSecond: 24000 };
  mediaRecorder = new MediaRecorder(mediaStream, recorderOptions);
  mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  mediaRecorder.onstop = onRecordingStopped;
  mediaRecorder.start(1000);

  // VU 音量表：AnalyserNode 讀即時音量
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const src = audioCtx.createMediaStreamSource(mediaStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  analyserData = new Uint8Array(analyser.frequencyBinCount);
  src.connect(analyser);

  // 保險起見，啟動新計時器前先清掉任何殘留的舊計時器（理論上不該有，但避免萬一）
  if (timerHandle) clearInterval(timerHandle);
  if (vuHandle) clearInterval(vuHandle);

  recording = true;
  starting = false;
  recordBtn.disabled = false;
  startedAt = Date.now();
  updateWakeLock();
  recordBtn.setAttribute("aria-pressed", "true");
  statusDot.classList.add("live");
  recordLabel.textContent = "再按一次停止";
  statusText.textContent = "錄音中…";

  timerHandle = setInterval(tick, 200);
  vuHandle = setInterval(updateVu, 80);
}

function tick() {
  const secs = Math.floor((Date.now() - startedAt) / 1000);
  const m = String(Math.floor(secs / 60)).padStart(2, "0");
  const s = String(secs % 60).padStart(2, "0");
  elapsedEl.textContent = `${m}:${s}`;
}

function updateVu() {
  analyser.getByteTimeDomainData(analyserData);
  let sum = 0;
  for (const v of analyserData) { const d = v - 128; sum += d * d; }
  const rms = Math.sqrt(sum / analyserData.length) / 128; // 0~1
  const level = Math.min(1, rms * 4); // 稍微放大方便觀察
  const litCount = Math.round(level * vuSegs.length);
  vuSegs.forEach((seg, i) => seg.classList.toggle("on", i < litCount));

  if (level < 0.02) {
    statusText.textContent = "錄音中… ⚠ 目前收不到聲音，請確認麥克風權限與是否靜音";
  } else {
    statusText.textContent = "錄音中… 🔊 有收到聲音";
  }
}

function stopRecording() {
  if (!recording) return;
  recording = false;
  updateWakeLock();
  recordedSec = (Date.now() - startedAt) / 1000;
  clearInterval(timerHandle);
  clearInterval(vuHandle);
  vuSegs.forEach((seg) => seg.classList.remove("on"));
  recordBtn.setAttribute("aria-pressed", "false");
  statusDot.classList.remove("live");
  recordLabel.textContent = "按下開始錄音";
  mediaRecorder.stop();
  mediaStream.getTracks().forEach((t) => t.stop());
  if (audioCtx) audioCtx.close();
}

async function onRecordingStopped() {
  statusText.textContent = "錄音結束，準備送出給 Gemini…";
  const blob = new Blob(chunks, { type: mediaRecorder.mimeType });
  await processAudio(blob, recordedSec);
}

/* ── Worker 呼叫的輔助函式 ────────────────────────────────────── */
// Cloudflare 自己的錯誤頁（例如 524 逾時）轉成看得懂的訊息
function cfError(status, body) {
  if (status === 524 || /error code: 524/.test(body || "")) {
    return "等候超過 100 秒，被 Cloudflare 中斷（524）。請確認 Worker 已更新成最新版。";
  }
  return null;
}

class GeminiError extends Error {
  constructor(status, message) { super(`（${status}）${message}`); this.status = status; }
}

// 分段處理時，進度文字前面加上「第 1/3 段：」
let busyPrefix = "";
function setProgress(t) { busyText.textContent = busyPrefix + t; }

// 呼叫一次 /generate，讀 Gemini 的串流（SSE），回傳 { text, usage, finish }
// finish 是 Gemini 的結束原因："STOP" 才是正常寫完，"MAX_TOKENS" 等代表被截斷
async function generateOnce({ base, user, file, model, extra, focus }) {
  const res = await fetch(base + "/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user, file, model, extra, focus }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new GeminiError(res.status, cfError(res.status, t) || t);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "", text = "", usage = {}, finish = "";
  const handleEvent = (raw) => {
    let ev = "message", data = "";
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("event:")) ev = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data) return; // ": ping" 之類的註解行
    const j = JSON.parse(data);
    if (ev === "error") throw new GeminiError(j.status || 500, j.message || "未知錯誤");
    if (j.error) throw new GeminiError(j.error.code || 500, j.error.message || "未知錯誤");
    const parts = j.candidates?.[0]?.content?.parts || [];
    text += parts.map((p) => p.text || "").join("");
    if (j.candidates?.[0]?.finishReason) finish = j.candidates[0].finishReason;
    if (j.usageMetadata) usage = j.usageMetadata;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, "");
      handleEvent(raw);
    }
    setProgress(text
      ? `Gemini 撰寫中…已產生 ${text.length.toLocaleString()} 字`
      : "Gemini 正在聽錄音（長錄音需要一點時間）…");
  }
  if (buf.trim()) handleEvent(buf);
  if (!text) throw new GeminiError(500, "Gemini 沒有回傳內容（可能被中斷），請再試一次。");
  if (!finish) {
    // 串流結束了卻沒有結束原因 = 連線中途斷掉，內容不完整，不能當成功
    const err = new GeminiError(500, "Gemini 寫到一半連線中斷。");
    err.partial = { text, usage, finish: "INTERRUPTED" };
    throw err;
  }
  return { text, usage, finish };
}

// Gemini 太忙（503/500）時自動等一下再試；同模型試 4 次，最後改用 flash-lite
async function generateWithRetry(opts) {
  const plan = [0, 5, 15, 30].map((d) => ({ model: opts.model, delay: d }));
  if (opts.model !== "gemini-flash-lite-latest") plan.push({ model: "gemini-flash-lite-latest", delay: 5 });
  let lastErr, partial = null;
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    const wasNetworkError = lastErr && !(lastErr instanceof GeminiError);
    for (let s = step.delay; s > 0; s--) {
      setProgress(`${wasNetworkError ? "網路連線中斷" : "Gemini 目前太忙"}，${s} 秒後重試（第 ${i + 1}/${plan.length} 次）…`);
      await sleep(1000);
    }
    setProgress("Gemini 正在聽錄音（長錄音需要一點時間）…");
    try {
      const r = await generateOnce({ ...opts, model: step.model });
      return { ...r, modelUsed: step.model };
    } catch (e) {
      lastErr = e;
      if (e.partial && (!partial || e.partial.text.length > partial.text.length)) {
        partial = { ...e.partial, modelUsed: step.model };
      }
      // /generate 現在是長時間的串流連線（見 worker/worker.js），手機在這段
      // 期間切換 Wi-Fi/行動網路、進電梯或隧道，很容易讓連線中途斷掉——
      // 這種情況丟出的是普通的 fetch 錯誤，不是 GeminiError，但一樣值得
      // 重試，不然錄很久的會議常常就因為幾秒鐘的訊號空白整個失敗，還要
      // 使用者自己重新上傳一次。真正不該重試的只有 Gemini 自己回報的
      // 4xx（額度用完、缺少檔案資訊等）——那些重試也不會變好。
      const isNetworkError = !(e instanceof GeminiError);
      const isRetryableGeminiError = e instanceof GeminiError && (e.status === 503 || e.status === 500);
      if (!isNetworkError && !isRetryableGeminiError) throw e;
    }
  }
  if (partial) return partial; // 每次都斷線：保留最長的一份，後面會標示「不完整」
  throw lastErr;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* ── 呼叫 Worker（Gemini 處理）────────────────────────────────── */
// 每一段都附上的指示：聽到最後、標時間。時間用 [[分:秒]] 標，網頁再換算成整場時間
function coverageInstruction(seg, index, total) {
  return [
    total > 1 ? `這是同一場錄音切成 ${total} 段中的第 ${index + 1} 段，只整理這一段，不要提到分段。` : "",
    "請聽到錄音的最後一秒。中間可能有好幾分鐘沒人說話，那不代表結束；之後的對話一樣要整理，包含音量較小的一對一談話和工作交辦。",
    "每個重點和待辦事項後面，用 [[分:秒]] 標出它在這個音檔裡的時間，例如 [[07:35]]，超過一小時寫 [[75:20]]。",
    "聽不清楚的地方請註明「聽不清楚」，不要猜。",
    "全部寫完後，最後單獨一行輸出 [[END 分:秒]]，填你聽到最後一句話的時間。",
  ].filter(Boolean).join("\n");
}

// 把 [[分:秒]] 換成整場時間，並取出 [[END 分:秒]]
function applyTimestamps(text, offset) {
  let lastHeard = null;
  let html = text.replace(/\[\[\s*END\s*(\d{1,3}):(\d{2})\s*\]\]/gi, (_, m, s) => {
    lastHeard = offset + m * 60 + +s;
    return "";
  });
  html = cleanFragment(html).replace(/\[\[\s*(\d{1,3}):(\d{2})\s*\]\]/g,
    (_, m, s) => `<small style="color:#888">［${fmtTime(offset + m * 60 + +s)}］</small>`);
  return { html, lastHeard };
}

function escapeHtml(t) {
  return String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// 上傳一段 → 產生記錄 → 刪暫存檔
async function processSegment(blob, { base, user, extra, focus, waitOnQuota }) {
  // 上傳的既有檔案（File 物件）保留原始檔名/副檔名，錄音產生的 Blob 才用猜的
  const filename =
    typeof File !== "undefined" && blob instanceof File && blob.name
      ? blob.name
      : "meeting." + (blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm");

  let file;
  for (let attempt = 1; ; attempt++) {
    setProgress("上傳音檔中…");
    try {
      const form = new FormData();
      form.append("audio", blob, filename);
      form.append("user", user);
      const upRes = await fetch(base + "/upload", { method: "POST", body: form });
      const upText = await upRes.text();
      if (upRes.status === 404) throw new GeminiError(404, "Worker 還是舊版（找不到 /upload），請到 Cloudflare 更新 Worker 程式碼。");
      if (!upRes.ok) throw new GeminiError(upRes.status, cfError(upRes.status, upText) || upText || "上傳失敗");
      ({ file } = JSON.parse(upText));
      break;
    } catch (e) {
      if (attempt >= 3 || (e instanceof GeminiError && e.status < 500)) throw e;
      setProgress("上傳中斷，5 秒後重試…");
      await sleep(5000);
    }
  }

  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await generateWithRetry({ base, user, file, model: settings.model, extra, focus });
        recordUsage({
          model: r.modelUsed,
          prompt: r.usage.promptTokenCount || 0,
          output: r.usage.candidatesTokenCount || 0,
          total: r.usage.totalTokenCount || 0,
        });
        return r;
      } catch (e) {
        // 分段連續送出，可能撞到「每分鐘 token 上限」，等過這一分鐘再試
        if (!waitOnQuota || e.status !== 429 || attempt >= 3) throw e;
        for (let s = 65; s > 0; s--) {
          setProgress(`已達每分鐘額度，${s} 秒後繼續…`);
          await sleep(1000);
        }
      }
    }
  } finally {
    // 刪掉 Gemini 上的暫存檔（失敗也沒關係）
    fetch(base + "/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user, name: file.name }),
    }).catch(() => {});
  }
}

const FINISH_TEXT = {
  MAX_TOKENS: "寫到 Gemini 的長度上限，後面沒寫完",
  INTERRUPTED: "連線多次中斷，後面沒寫完",
};

// 合併各段結果，並在最上面列出每段的處理狀況
function mergeReports(results) {
  const multi = results.length > 1;
  const warnings = [];
  const bodies = results.map((r, i) => {
    const range = r.end ? `${fmtTime(r.start)}–${fmtTime(r.end)}` : "";
    const label = multi ? `第 ${i + 1} 段（${range}）` : "這份記錄";
    if (r.error) {
      warnings.push(`${label}處理失敗，內容缺漏：${r.error}`);
      return `<h2>${label}</h2><p>⚠ 這一段處理失敗，沒有內容。</p>`;
    }
    const { html, lastHeard } = applyTimestamps(r.text, r.start);
    if (r.finish !== "STOP") {
      warnings.push(`${label}不完整：${FINISH_TEXT[r.finish] || "Gemini 提前停止（" + r.finish + "）"}。`);
    } else if (r.end && lastHeard !== null && r.end - lastHeard > 300) {
      warnings.push(`${label}只整理到 ${fmtTime(lastHeard)}，之後可能沒人說話，也可能漏掉，請回聽確認。`);
    }
    return multi ? `<h2>▍${label}</h2>${html}` : html;
  });
  const box = warnings.length
    ? `<div style="border:2px solid #c0392b;border-radius:8px;padding:8px 14px;margin:12px 0"><strong>⚠ 請注意</strong><ul>${
        warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul></div>`
    : "";
  return { html: box + bodies.join("\n"), warnings };
}

async function processAudio(blob, knownDuration = null) {
  if (!settings.workerUrl) {
    alert("尚未設定 Worker 端點網址，請先到「⚙ 設定」填寫。");
    openSettings();
    return;
  }

  // 太長就分段、太大就壓縮，都在瀏覽器裡做完再送出
  const original = blob;
  let duration = knownDuration;
  let segments = null;
  setBusy(true, "檢查錄音長度…");
  try {
    if (!duration) duration = await probeDuration(blob);
    const tooBig = blob.size > MAX_UPLOAD_BYTES;
    const maybeLong = duration ? duration > SPLIT_OVER_SEC : blob.size > PROBE_BYTES;
    if (tooBig || maybeLong) {
      const progress = (t) => { busyText.textContent = t; };
      const source = await openAudio(blob, progress);
      duration = source.length / COMPRESS_RATE;
      if (duration > SPLIT_OVER_SEC) {
        segments = await splitAudio(source, blob.name, progress);
        statusText.textContent = `錄音長 ${Math.round(duration / 60)} 分鐘，已分成 ${segments.length} 段處理。`;
      } else if (tooBig) {
        const base = (blob.name || "meeting").replace(/\.[^.]+$/, "");
        const samples = await source.read(0, source.length, progress);
        blob = await encodeMp3(samples, pickBitrate(duration, COMPRESS_TARGET_BYTES), `${base}_壓縮.mp3`, progress);
        statusText.textContent = `已壓縮：${fmtMB(original.size)} → ${fmtMB(blob.size)}`;
      }
    }
  } catch (e) {
    console.error(e);
    statusText.textContent = "自動壓縮／分段失敗。";
  } finally {
    setBusy(false);
  }

  if (!segments && blob.size > MAX_UPLOAD_BYTES) {
    const mb = (blob.size / 1024 / 1024).toFixed(1);
    const limitMb = (MAX_UPLOAD_BYTES / 1024 / 1024).toFixed(0);
    statusText.textContent = `檔案 ${mb}MB 超過目前上限（約 ${limitMb}MB），已取消上傳。`;
    lastFailedBlob = original; // 剛錄好的錄音也要能救回來
    downloadRawBtn.hidden = false;
    alert(
      `這個音檔有 ${mb}MB，超過上限（約 ${limitMb}MB），自動壓縮／分段也失敗了` +
      `（手機記憶體不足時常見，通常是錄音太長）。\n\n` +
      `可以試試：\n` +
      `1) 改用電腦瀏覽器開這個網頁上傳，電腦記憶體比較夠；\n` +
      `2) 把長會議切成幾段，分開上傳、分開產生記錄。`
    );
    return;
  }
  if (!segments) segments = [{ blob, start: 0, end: duration || 0 }];

  const hit = wouldExceed(settings.model);
  if (hit.length && !confirm(hit.join("\n") + "\n\n仍要嘗試送出嗎？")) {
    statusText.textContent = "已取消送出。";
    lastFailedBlob = original;
    downloadRawBtn.hidden = false;
    return;
  }

  setBusy(true, "上傳音檔並請 Gemini 整理會議記錄…");
  try {
    const base = settings.workerUrl.replace(/\/$/, "");
    const user = settings.userId || "";
    const userExtra = (extraInput.value || "").trim();
    const focus = $("focusSelect").value || "general";
    const n = segments.length;
    const results = [];
    let stopReason = null; // 額度用完就不再送後面的段落

    for (let i = 0; i < n; i++) {
      const seg = segments[i];
      busyPrefix = n > 1 ? `第 ${i + 1}/${n} 段：` : "";
      if (stopReason) { results.push({ start: seg.start, end: seg.end, error: stopReason }); continue; }
      try {
        const r = await processSegment(seg.blob, {
          base, user, focus, waitOnQuota: n > 1,
          extra: [userExtra, coverageInstruction(seg, i, n)].filter(Boolean).join("\n\n"),
        });
        results.push({ ...r, start: seg.start, end: seg.end });
      } catch (e) {
        // 還沒有任何一段成功，或只有一段：照原本的方式回報錯誤
        const quota = e.status === 429;
        if (n === 1 || (e.status >= 400 && e.status < 500 && !quota && !results.some((r) => r.text))) throw e;
        const msg = quota ? "已達 Gemini 免費額度上限（429）" : String(e.message || e);
        results.push({ start: seg.start, end: seg.end, error: msg });
        if (quota) stopReason = msg;
      }
    }
    const ok = results.filter((r) => r.text);
    if (!ok.length) throw new Error(results[0].error);

    const { html, warnings } = mergeReports(results);
    const tokens = ok.reduce((sum, r) => sum + (r.usage.totalTokenCount || 0), 0);
    const other = [...new Set(ok.map((r) => r.modelUsed))].filter((m) => m !== settings.model);
    lastReportHtml = html;
    resultFrame.srcdoc = buildPreview(html);
    resultSection.hidden = false;
    saveBtn.disabled = false;
    statusText.textContent =
      (warnings.length ? `⚠ 記錄可能不完整，請看報告最上方的 ${warnings.length} 項提醒。` : "完成。") +
      (n > 1 ? `共 ${n} 段，` : "") + `本次用了 ${tokens.toLocaleString()} tokens。` +
      (other.length ? `（${settings.model} 太忙，部分改用 ${other.join("、")} 產生）` : "");
    // 有缺漏時保留原始錄音，讓使用者能下載後重試
    lastFailedBlob = warnings.length ? original : null;
    downloadRawBtn.hidden = !warnings.length;
  } catch (e) {
    const msg = String(e.message || e);
    if (/429|resource_exhausted|quota|rate limit/i.test(msg)) {
      statusText.textContent = "已達免費額度上限（429），請稍後再試。";
    } else {
      statusText.textContent = "處理失敗，請重試。";
    }
    lastFailedBlob = original; // 保留這次的錄音，讓使用者能救回原始檔案
    downloadRawBtn.hidden = false;
    alert("處理失敗：\n" + msg);
  } finally {
    busyPrefix = "";
    setBusy(false);
    updateQuotaPanel();
  }
}

function setBusy(busy, msg) {
  processing = busy;
  updateWakeLock();
  busyRow.hidden = !busy;
  busyText.textContent = msg || "處理中…";
  recordBtn.disabled = busy;
  uploadTriggerBtn.disabled = busy;
  compressTriggerBtn.disabled = busy;
}

/* ── 用量面板 ─────────────────────────────────────────────────── */
function updateQuotaPanel() {
  const s = usageStats(settings.model);
  applyMeter("rpd", s.rpd);
  applyMeter("rpm", s.rpm);
  applyMeter("tpm", s.tpm);
}
function applyMeter(key, item) {
  const ratio = item.limit ? item.used / item.limit : 0;
  $(key + "Num").textContent = `${item.used.toLocaleString()}/${item.limit.toLocaleString()}`;
  const fill = $(key + "Fill");
  fill.style.width = Math.min(100, ratio * 100) + "%";
  fill.style.background = ratio >= 1 ? "var(--danger)" : ratio >= 0.8 ? "var(--warn)" : "var(--ok)";
}

/* ── 設定畫面（版面切換，不是懸浮視窗）───────────────────────── */
const mainView = $("mainView");
const settingsView = $("settingsView");
function openSettings() {
  $("workerUrl").value = settings.workerUrl;
  $("modelSelect").value = settings.model;
  $("userIdInput").value = settings.userId || "";
  mainView.hidden = true;
  settingsView.hidden = false;
}
function closeSettings() {
  settingsView.hidden = true;
  mainView.hidden = false;
}

$("settingsBtn").addEventListener("click", openSettings);
$("settingsCancel").addEventListener("click", closeSettings);
$("settingsBack").addEventListener("click", closeSettings);
$("settingsSave").addEventListener("click", () => {
  try {
    let url = $("workerUrl").value.trim();
    if (url && !/^https?:\/\//i.test(url)) {
      url = "https://" + url; // 忘記打 https:// 時自動補上
    }
    settings.workerUrl = url;
    settings.model = $("modelSelect").value;
    settings.userId = $("userIdInput").value.trim();
    saveSettings(settings);
    updateQuotaPanel();
    closeSettings();
    statusText.textContent = "設定已儲存。";
  } catch (e) {
    alert("儲存失敗：" + (e && e.message ? e.message : e));
  }
});

/* ── 錄音按鈕 ─────────────────────────────────────────────────── */
recordBtn.addEventListener("click", () => {
  if (recording) stopRecording();
  else startRecording();
});

/* ── 上傳既有錄音檔（不用錄音，直接選檔案） ───────────────────── */
const uploadTriggerBtn = $("uploadTriggerBtn");
const compressTriggerBtn = $("compressTriggerBtn");
const fileInput = $("fileInput");
let fileMode = "process"; // "process"：送給 Gemini；"compress"：只壓縮、下載

uploadTriggerBtn.addEventListener("click", () => {
  if (recording) {
    alert("正在錄音中，請先停止錄音再上傳檔案。");
    return;
  }
  fileMode = "process";
  fileInput.click();
});

compressTriggerBtn.addEventListener("click", () => {
  if (recording) {
    alert("正在錄音中，請先停止錄音再選檔案。");
    return;
  }
  fileMode = "compress";
  fileInput.click();
});

fileInput.addEventListener("change", async () => {
  const file = fileInput.files && fileInput.files[0];
  fileInput.value = ""; // 清空，讓同一個檔案下次還能再選一次
  if (!file) return;

  elapsedEl.textContent = "--:--";

  if (fileMode === "compress") {
    await compressOnly(file);
    return;
  }

  statusText.textContent = `已選擇檔案：${file.name}，準備送出給 Gemini…`;
  await processAudio(file);
});

/* ── 只壓縮、不送出：直接把小 MP3 下載 / 分享出去 ─────────────── */
const compressedDownloadBtn = $("compressedDownloadBtn");
let lastCompressedFile = null;
compressedDownloadBtn.addEventListener("click", () => {
  if (lastCompressedFile) shareOrDownload(lastCompressedFile, "壓縮後的錄音");
});

async function compressOnly(file) {
  compressedDownloadBtn.hidden = true;
  lastCompressedFile = null;
  setBusy(true, "準備壓縮…");
  try {
    // 只壓縮時固定用 24kbps（語音清楚、檔案小）；超長錄音才自動再降
    const out = await compressAudio(file, { onProgress: (t) => { busyText.textContent = t; } });
    const pct = Math.round((1 - out.size / file.size) * 100);
    statusText.textContent = `壓縮完成：${fmtMB(file.size)} → ${fmtMB(out.size)}（${pct > 0 ? "減少 " + pct + "%" : "原檔已經很小"}）`;
    // iOS 的分享選單一定要「使用者剛點擊」才能開，壓縮完不能自動跳，
    // 所以顯示一顆按鈕讓使用者自己按
    lastCompressedFile = out;
    compressedDownloadBtn.textContent = `💾 下載壓縮後的錄音（${fmtMB(out.size)}）`;
    compressedDownloadBtn.hidden = false;
  } catch (e) {
    console.error(e);
    statusText.textContent = "壓縮失敗。";
    alert(
      "壓縮失敗：" + (e && e.message ? e.message : e) +
      "\n\n若是很長的錄音，手機可能記憶體不足，可以改用電腦瀏覽器開這個網頁再試一次。"
    );
  } finally {
    setBusy(false);
  }
}

/* ── 下載 / 分享報告 ──────────────────────────────────────────── */
saveBtn.addEventListener("click", async () => {
  if (!lastReportHtml) return;
  const html = buildDocument(lastReportHtml);
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const file = new File([html], `minutes_${ts}.html`, { type: "text/html" });

  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: "會議記錄" });
      return;
    } catch { /* 使用者取消分享，改走下載 */ }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
});

/* ── 處理失敗時的救援：下載原始錄音檔 ─────────────────────────── */
downloadRawBtn.addEventListener("click", async () => {
  if (!lastFailedBlob) return;
  const ext = lastFailedBlob.type.includes("mp4") ? "m4a" : lastFailedBlob.type.includes("ogg") ? "ogg" : "webm";
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const filename = lastFailedBlob.name || `meeting_${ts}.${ext}`;
  const file = new File([lastFailedBlob], filename, { type: lastFailedBlob.type || "application/octet-stream" });

  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: "會議錄音（處理失敗，原始檔案）" });
      return;
    } catch { /* 使用者取消分享，改走下載 */ }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url; a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
});

/* ── 初始化 ───────────────────────────────────────────────────── */
updateQuotaPanel();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  });
}
