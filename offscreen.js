// offscreen.js — 真正干活的地方：拉清单、解密分片、按序拼接、生成 Blob 交给 downloads
// 这里始终处于 DOM 上下文，所以 URL.createObjectURL 可用（Service Worker 里没有）。

const CONCURRENCY = 4;
const RETRY = 3;
const BLOB_REVOKE_MS = 60 * 1000; // 兜底释放时间；下载落地后会提前主动释放

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, as = 'buffer', signal) {
  let lastErr;
  for (let attempt = 0; attempt < RETRY; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal });
      if (res.status === 402) {
        // 402 = 这条线路的免费额度用完了，重试没用，直接说清楚
        throw new Error('402 收费/额度');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      return as === 'text' ? await res.text() : await res.arrayBuffer();
    } catch (e) {
      lastErr = e;
      if (signal?.aborted || e?.name === 'AbortError') throw e;
      if (String(e?.message || e).startsWith('402')) throw new Error('402 免费额度用完');
      if (attempt < RETRY - 1) await sleep(400 * (attempt + 1));
    }
  }
  throw lastErr;
}

function debugWarn(tag, err) {
  if (window.__ccdlDebug) console.warn('[ccdl:' + tag + ']', err);
}

// Blob 常驻内存代价高：下载落地即释放，另设 60 秒兜底防消息丢失
const pendingBlobs = new Map();
function releaseBlob(objUrl) {
  const timer = pendingBlobs.get(objUrl);
  if (timer) {
    clearTimeout(timer);
    pendingBlobs.delete(objUrl);
  }
  try {
    URL.revokeObjectURL(objUrl);
  } catch (e) {
    debugWarn('releaseBlob', e);
  }
}
function trackBlob(objUrl) {
  pendingBlobs.set(objUrl, setTimeout(() => releaseBlob(objUrl), BLOB_REVOKE_MS));
}

// HLS 与分段抓取共用的收尾：拼 Blob → 交给 downloads → 落地释放 → 报完成
async function deliverBlob({ parts, type, ext, title, playlistUrl, doneExtra = {} }) {
  const blob = new Blob(parts, { type });
  const objUrl = URL.createObjectURL(blob);
  // offscreen 文档里没有 chrome.downloads，必须回 background 去触发下载
  const res = await chrome.runtime.sendMessage({
    type: 'blobDownload',
    url: objUrl,
    title,
    playlistUrl,
    ct: type,
    ext,
  });
  if (!res || res.ok === false) {
    releaseBlob(objUrl);
    throw new Error(res?.error || '下载启动失败（background 未响应）');
  }
  // 交给浏览器下载后即可释放，background 落地时还会主动发 releaseBlob
  trackBlob(objUrl);
  post({ type: 'done', downloadId: res.id, ...doneExtra });
}

/* ---------------- m3u8 解析 ---------------- */

function parseAttrs(line) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(line))) {
    out[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  return out;
}

// 主清单：挑带宽最高的一路
function pickVariant(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const attrs = parseAttrs(lines[i]);
    let j = i + 1;
    while (j < lines.length && (lines[j] === '' || lines[j].startsWith('#'))) j++;
    if (!lines[j]) continue;
    const bw = Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0);
    const url = new URL(lines[j], baseUrl).href;
    if (!best || bw > best.bw) best = { url, bw };
  }
  return best?.url ?? null;
}

// 媒体清单：分片列表 + 加密信息
function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let mediaSequence = 0;
  let key = null;
  const segments = [];

  for (const line of lines) {
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1]) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(line.slice(line.indexOf(':') + 1));
      if (!a.METHOD || a.METHOD === 'NONE') {
        key = null;
      } else {
        key = {
          method: a.METHOD,
          uri: a.URI ? new URL(a.URI, baseUrl).href : null,
          iv: a.IV ? hexToBytes(a.IV.replace(/^0x/i, '')) : null,
          keyformat: a.KEYFORMAT || 'identity',
        };
      }
      continue;
    }

    if (line.startsWith('#')) continue;

    segments.push({
      url: new URL(line, baseUrl).href,
      seq: mediaSequence + segments.length,
    });
  }

  return { segments, key };
}

/* ---------------- 加解密 ---------------- */

function hexToBytes(hex) {
  const clean = hex.length % 2 ? '0' + hex : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

// 未显式给 IV 时，用媒体序号的 16 字节大端表示
function sequenceIV(seq) {
  const iv = new Uint8Array(16);
  let n = seq;
  for (let i = 15; i >= 0 && n > 0; i--) {
    iv[i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  return iv;
}

const keyCache = new Map();
async function getKeyBytes(uri) {
  if (keyCache.has(uri)) return keyCache.get(uri);
  const raw = new Uint8Array(await fetchWithRetry(uri));
  keyCache.set(uri, raw);
  return raw;
}

async function decryptSegment(buf, key, seq) {
  const raw = await getKeyBytes(key.uri);
  const cryptoKey = await crypto.subtle.importKey('raw', raw, 'AES-CBC', false, [
    'decrypt',
  ]);
  const iv = key.iv ?? sequenceIV(seq);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, buf));
}

/* ---------------- 主流程 ---------------- */

function post(msg) {
  try {
    Promise.resolve(chrome.runtime.sendMessage(msg)).catch((e) => debugWarn('post:' + msg.type, e));
  } catch (e) {
    debugWarn('post:' + msg.type, e);
  }
}

function guessName(url, isTs) {
  let base = 'video';
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean).pop() || 'video';
    base = p.replace(/\.[a-z0-9]+$/i, '') || 'video';
  } catch {}
  return `${base}-merged.${isTs ? 'ts' : 'mp4'}`;
}

async function run({ url, referer, ruleId, title, tabId }) {
  // 任一分片失败就 abort 其余在途请求，避免继续拉片和刷进度
  const ac = new AbortController();
  try {
    let playlistUrl = url;
    let text = await fetchWithRetry(playlistUrl, 'text', ac.signal);

    if (/#EXT-X-STREAM-INF/.test(text)) {
      const variant = pickVariant(text, playlistUrl);
      if (!variant) throw new Error('主清单里没有可用码流');
      playlistUrl = variant;
      text = await fetchWithRetry(playlistUrl, 'text', ac.signal);
    }

    const { segments, key } = parseMedia(text, playlistUrl);
    if (!segments.length) throw new Error('清单里没有分片（可能是直播中或格式不支持）');

    const total = segments.length;
    const parts = new Array(total);
    let cursor = 0;
    let done = 0;

    const worker = async () => {
      for (;;) {
        if (ac.signal.aborted) return;
        const i = cursor++;
        if (i >= total) return;
        const seg = segments[i];
        let buf;
        try {
          buf = await fetchWithRetry(seg.url, 'buffer', ac.signal);
        } catch (e) {
          throw new Error(`第 ${i + 1}/${total} 片失败：${e.message}`);
        }
        if (ac.signal.aborted) return;
        if (key && key.method === 'AES-128' && key.uri) {
          buf = await decryptSegment(buf, key, seg.seq);
        }
        parts[i] = buf;
        done++;
        if (done % 5 === 0 || done === total) {
          post({ type: 'progress', done, total, ruleId, tabId });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));

    const isTs = /\.ts(\?|$)/i.test(segments[0].url);
    await deliverBlob({
      parts,
      type: isTs ? 'video/mp2t' : 'video/mp4',
      ext: isTs ? '.ts' : '.mp4',
      title: title || guessName(playlistUrl, isTs),
      playlistUrl,
      doneExtra: { total, ruleId, tabId },
    });
  } catch (e) {
    ac.abort();
    throw e;
  }
}


/* ---------------- 分段抓取：只放行 Range 的 CDN 也能下 ---------------- */
// 现象：<video> 能播（说明地址有效），任何"下载"请求 403。
// 那就自己按块拉，并且把每次失败的真实状态码带回来，不再猜。

const GRAB_CHUNK = 4 * 1024 * 1024;
const GRAB_LIMIT = 2 * 1024 * 1024 * 1024;

function fmtMB(n) {
  return (n / 1048576).toFixed(1) + ' MB';
}

// 依次尝试三种"请求长相"，第一个能返回视频流的就用来拉全程
async function pickCombo(url, tried) {
  const combos = [
    { label: 'Range', headers: { Range: `bytes=0-${GRAB_CHUNK - 1}` }, ranged: true },
    { label: 'Range+Accept*', headers: { Range: `bytes=0-${GRAB_CHUNK - 1}`, Accept: '*/*' }, ranged: true },
    { label: 'Accept 媒体栈', headers: { Accept: 'video/webm,video/ogg,video/*;q=0.9,*/*;q=0.5' }, ranged: false },
    { label: '无附加头', headers: {}, ranged: false },
  ];

  for (const c of combos) {
    let res;
    try {
      res = await fetch(url, {
        headers: c.headers,
        credentials: 'include',
        cache: 'no-store',
      });
    } catch (e) {
      tried.push(`${c.label}→${String(e?.message || e)}`);
      continue;
    }
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim();
    if ((res.ok || res.status === 206) && /^(video|audio)\//i.test(ct)) {
      return { ...c, res, ct };
    }
    tried.push(`${c.label}→HTTP ${res.status} ${ct || '无类型'}`);
    try {
      await res.body?.cancel();
    } catch {}
  }
  return null;
}

async function grabFile({ url, title, tabId }) {
  const tried = [];
  const picked = await pickCombo(url, tried);
  if (!picked) {
    throw new Error(`四种抓取方式都被拒：${tried.join('；')}`);
  }

  const { res, ct, headers, ranged } = picked;
  const parts = [];
  let fetched = 0;

  const firstBuf = await res.arrayBuffer();
  parts.push(firstBuf);
  fetched += firstBuf.byteLength;

  const cr = res.headers.get('content-range') || '';
  const m = cr.match(/\/(\d+)$/);
  let total = m ? Number(m[1]) : Number(res.headers.get('content-length') || 0);
  if (!total) total = 0;
  if (total > GRAB_LIMIT) throw new Error(`文件 ${(total / 1073741824).toFixed(2)} GB，超出上限`);

  post({ type: 'progress', mode: 'grab', done: fetched, total: total || fetched, tabId });

  // 只有拿到 206 + Content-Range 才能续拉，否则就是一口气拿完
  if (ranged && total && fetched < total) {
    let guard = 0;
    while (fetched < total) {
      if (++guard > 4000) throw new Error('分段过多，已中止');
      const end = Math.min(fetched + GRAB_CHUNK - 1, total - 1);
      const r = await fetch(url, {
        headers: { ...headers, Range: `bytes=${fetched}-${end}` },
        credentials: 'include',
        cache: 'no-store',
      });
      if (!(r.ok || r.status === 206)) throw new Error(`第 ${guard} 段被拒（HTTP ${r.status}）`);
      const buf = await r.arrayBuffer();
      if (!buf.byteLength) break;
      parts.push(buf);
      fetched += buf.byteLength;
      post({ type: 'progress', mode: 'grab', done: fetched, total, tabId });
    }
  }

  const ext = /webm/i.test(ct) ? '.webm' : /mp3|mpeg/i.test(ct) ? '.mp3' : '.mp4';
  await deliverBlob({
    parts,
    type: ct || 'video/mp4',
    ext,
    title: title || 'video',
    doneExtra: {
      mode: 'grab',
      total: 1,
      tabId,
      note: `分段抓取完成（${fmtMB(fetched)}，用「${picked.label}」拿到流）`,
    },
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'offscreen' || !msg.type) return;

  if (msg.type === 'releaseBlob') {
    releaseBlob(msg.url);
    return;
  }

  if (msg.type === 'grab') {
    const p = msg.payload || {};
    grabFile(p).catch((e) =>
      post({ type: 'error', error: String(e?.message || e), ruleId: p.ruleId, tabId: p.tabId })
    );
    return;
  }

  if (msg.type !== 'start') return;
  const payload = msg.payload || {};
  run(payload).catch((e) => {
    post({ type: 'error', error: String(e?.message || e), ruleId: payload.ruleId, tabId: payload.tabId });
  });
});