// offscreen.js — 真正干活的地方：拉清单、解密分片、按序装配、交给 downloads
// 这里始终处于 DOM 上下文，所以 URL.createObjectURL / OPFS 可用（Service Worker 里没有）。
// 清单解析在 m3u8.js / dash.js（纯函数），本文件只负责下载与装配。

const CONCURRENCY = 4;
const RETRY = 3;
const BLOB_REVOKE_MS = 60 * 1000; // 兜底释放时间；下载落地后会提前主动释放

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, as = 'buffer', signal, opts = {}) {
  let lastErr;
  for (let attempt = 0; attempt < RETRY; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const res = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        signal,
        ...(opts.headers ? { headers: opts.headers } : null),
      });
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
const pendingBlobs = new Map(); // objUrl -> { timer, cleanup }
function releaseBlob(objUrl) {
  const ent = pendingBlobs.get(objUrl);
  if (ent) {
    clearTimeout(ent.timer);
    pendingBlobs.delete(objUrl);
  }
  try {
    URL.revokeObjectURL(objUrl);
  } catch (e) {
    debugWarn('releaseBlob', e);
  }
  if (ent?.cleanup) {
    try {
      Promise.resolve(ent.cleanup()).catch((e) => debugWarn('releaseBlob:cleanup', e));
    } catch (e) {
      debugWarn('releaseBlob:cleanup', e);
    }
  }
}
function trackBlob(objUrl, cleanup = null) {
  const timer = setTimeout(() => releaseBlob(objUrl), BLOB_REVOKE_MS);
  if (timer && typeof timer.unref === 'function') timer.unref(); // 浏览器里是数字，Node 测试里避免挂住事件循环
  pendingBlobs.set(objUrl, { timer, cleanup });
}

async function disposeBlob(objUrl, cleanup) {
  try {
    URL.revokeObjectURL(objUrl);
  } catch (e) {
    debugWarn('disposeBlob', e);
  }
  if (cleanup) {
    try {
      await cleanup();
    } catch (e) {
      debugWarn('disposeBlob:cleanup', e);
    }
  }
}

// HLS / DASH / 分段抓取共用的收尾：拿 Blob（或分片数组）→ 交给 downloads → 落地释放 → 报完成
async function deliverBlob({ blob, parts, cleanup = null, type, ext, title, playlistUrl, doneExtra = {} }) {
  const b = blob || new Blob(parts || [], { type });
  const objUrl = URL.createObjectURL(b);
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
    await disposeBlob(objUrl, cleanup);
    throw new Error(res?.error || '下载启动失败（background 未响应）');
  }
  // 交给浏览器下载后即可释放，background 落地时还会主动发 releaseBlob
  trackBlob(objUrl, cleanup);
  post({ type: 'done', downloadId: res.id, ...doneExtra });
}

/* ---------------- 落盘：优先 OPFS 流式写盘，退化到内存 Blob ---------------- */

// OPFS 写临时文件：大文件不堆在内存里；下载完成回下载即删
async function createOpfsSink(type) {
  if (typeof navigator === 'undefined' || !navigator?.storage?.getDirectory) return null;
  let root;
  try {
    root = await navigator.storage.getDirectory();
  } catch (e) {
    debugWarn('opfs:getDirectory', e);
    return null;
  }
  const name = `ccdl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`;
  let fh;
  try {
    fh = await root.getFileHandle(name, { create: true });
    if (typeof fh.createWritable !== 'function') throw new Error('createWritable unavailable');
  } catch (e) {
    debugWarn('opfs:getFileHandle', e);
    return null;
  }
  const writer = await fh.createWritable();
  let closed = false;
  const remove = async () => {
    try {
      await root.removeEntry(name);
    } catch (e) {
      debugWarn('opfs:remove', e);
    }
  };
  return {
    kind: 'opfs',
    async write(buf) {
      await writer.write(buf);
    },
    async finish() {
      await writer.close();
      closed = true;
      const file = await fh.getFile();
      // 用 File 作 Blob 片段，只为把 MIME 带上，不复制内容到内存
      return { blob: new Blob([file], { type }), cleanup: remove };
    },
    async abort() {
      if (!closed) {
        try {
          await writer.close();
        } catch (e) {
          debugWarn('opfs:close', e);
        }
        closed = true;
      }
      await remove();
    },
  };
}

async function createMemorySink(type) {
  const parts = [];
  return {
    kind: 'memory',
    async write(buf) {
      parts.push(buf);
    },
    async finish() {
      return { blob: new Blob(parts, { type }), cleanup: null };
    },
    async abort() {
      parts.length = 0;
    },
  };
}

async function createSink(type) {
  try {
    const opfs = await createOpfsSink(type);
    if (opfs) return opfs;
  } catch (e) {
    debugWarn('createSink:opfs', e);
  }
  return createMemorySink(type);
}

/* ---------------- 加解密 ---------------- */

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

const keyBytesCache = new Map(); // uri -> Uint8Array
const cryptoKeyCache = new Map(); // uri -> Promise<CryptoKey>（避免每片重复 importKey）
async function getKeyBytes(uri) {
  if (keyBytesCache.has(uri)) return keyBytesCache.get(uri);
  const raw = new Uint8Array(await fetchWithRetry(uri));
  keyBytesCache.set(uri, raw);
  return raw;
}

async function getCryptoKey(uri) {
  if (!cryptoKeyCache.has(uri)) {
    const p = getKeyBytes(uri).then((raw) =>
      crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt'])
    );
    cryptoKeyCache.set(uri, p);
    p.catch(() => cryptoKeyCache.delete(uri)); // 失败不缓存，允许下次重试
  }
  return cryptoKeyCache.get(uri);
}

async function decryptSegment(buf, key, seq) {
  const cryptoKey = await getCryptoKey(key.uri);
  const iv = key.iv ?? sequenceIV(seq);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, buf));
}

/* ---------------- 装配：有序写入 + 分片级 KEY / MAP / BYTERANGE ---------------- */

function rangeHeaderFor(byterange) {
  return byterange
    ? { Range: `bytes=${byterange.offset}-${byterange.offset + byterange.length - 1}` }
    : null;
}

async function fetchSegment(seg, signal) {
  const headers = rangeHeaderFor(seg.byterange);
  return headers
    ? fetchWithRetry(seg.url, 'buffer', signal, { headers })
    : fetchWithRetry(seg.url, 'buffer', signal);
}

function initKeyOf(init) {
  return `${init.url}|${init.byterange ? init.byterange.offset + ':' + init.byterange.length : ''}`;
}

/**
 * 并发拉片 → 按序写入 sink。
 * - 每个分片使用自己的 key 快照（中途换 KEY 不会解错）
 * - EXT-X-MAP 初始化段在对应分片前只写一次
 * - 写盘按序串行，乱序完成的缓冲只短暂驻留内存
 */
async function assembleMedia(segments, { ac, onProgress, type }) {
  const total = segments.length;
  const sink = await createSink(type);
  const signal = ac.signal;
  const pending = new Map(); // index -> Uint8Array
  let cursor = 0;
  let next = 0;
  let fetched = 0;
  let writeErr = null;
  let writeChain = Promise.resolve();
  const initCache = new Map(); // initKey -> Uint8Array
  let lastInitKey = null;

  const writeOrdered = async () => {
    while (pending.has(next)) {
      const seg = segments[next];
      const buf = pending.get(next);
      pending.delete(next);
      if (seg.init) {
        const k = initKeyOf(seg.init);
        if (k !== lastInitKey) {
          let ib = initCache.get(k);
          if (!ib) {
            ib = await fetchSegment(seg.init, signal);
            initCache.set(k, ib);
          }
          await sink.write(ib);
          lastInitKey = k;
        }
      }
      await sink.write(buf);
      next++;
    }
  };
  const enqueueWrite = () => {
    writeChain = writeChain.then(writeOrdered).catch((e) => {
      if (!writeErr) writeErr = e;
      try {
        ac.abort();
      } catch {}
    });
  };

  const worker = async () => {
    for (;;) {
      if (signal.aborted) return;
      const i = cursor++;
      if (i >= total) return;
      const seg = segments[i];
      let buf;
      try {
        buf = await fetchSegment(seg, signal);
      } catch (e) {
        if (signal.aborted && e?.name === 'AbortError') return;
        throw new Error(`第 ${i + 1}/${total} 片失败：${e?.message || e}`);
      }
      if (signal.aborted) return;
      if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
        try {
          buf = await decryptSegment(buf, seg.key, seg.seq);
        } catch (e) {
          throw new Error(`第 ${i + 1}/${total} 片解密失败：${e?.message || e}`);
        }
      }
      pending.set(i, buf);
      enqueueWrite();
      fetched++;
      if (onProgress && (fetched % 5 === 0 || fetched === total)) onProgress(fetched, total);
    }
  };

  try {
    const workers = Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker());
    await Promise.all(workers);
    await writeChain;
    if (writeErr) throw writeErr;
    if (next !== total) throw new Error('分片装配不完整（部分分片未能写入）');
    const { blob, cleanup } = await sink.finish();
    return { blob, cleanup, total };
  } catch (e) {
    try {
      await sink.abort();
    } catch (err) {
      debugWarn('assemble:abort', err);
    }
    throw e;
  }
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

function trackKind(parsed) {
  const hasInit = parsed.segments.some((s) => s.init);
  const isTs = !hasInit && /\.ts(\?|$)/i.test(parsed.segments[0].url);
  return { hasInit, isTs };
}

// 下载一条媒体清单（已解析），返回装配好的 blob
async function downloadParsed(parsed, { ac, ruleId, tabId, onProgress }) {
  const { hasInit, isTs } = trackKind(parsed);
  const type = isTs ? 'video/mp2t' : hasInit ? 'video/mp4' : 'video/mp4';
  const res = await assembleMedia(parsed.segments, {
    ac,
    type,
    onProgress: onProgress || ((done, total) => post({ type: 'progress', done, total, ruleId, tabId })),
  });
  return { ...res, isTs, hasInit };
}

async function run({ url, referer, ruleId, title, tabId, variantUrl, audioUrl } = {}) {
  // 任一分片失败就 abort 其余在途请求，避免继续拉片和刷进度
  const ac = new AbortController();
  try {
    let playlistUrl = url;
    let text = await fetchWithRetry(playlistUrl, 'text', ac.signal);
    let audioPlaylistUrl = audioUrl || null;

    if (/#EXT-X-STREAM-INF/.test(text)) {
      const master = parseMaster(text, playlistUrl);
      if (!master.variants.length) throw new Error('主清单里没有可用码流');
      let chosen = variantUrl ? master.variants.find((v) => v.url === variantUrl) : null;
      if (!chosen) chosen = master.variants.reduce((a, b) => (b.bw > a.bw ? b : a));
      playlistUrl = chosen.url;
      if (chosen.audioGroup && !audioPlaylistUrl) {
        const tracks = master.audio?.[chosen.audioGroup] || [];
        const t = tracks.find((x) => x.isDefault) || tracks[0];
        if (t) audioPlaylistUrl = t.url;
      }
      text = await fetchWithRetry(playlistUrl, 'text', ac.signal);
    }

    const parsed = parseMedia(text, playlistUrl);
    if (parsed.unsupported) throw new Error(`${parsed.unsupported}，无法下载`);
    if (!parsed.segments.length) throw new Error('清单里没有分片（可能是直播中或格式不支持）');

    const { isTs, hasInit } = trackKind(parsed);

    // 独立音轨（主清单 AUDIO 组）先装配，视频失败时干净回收
    let audioRes = null;
    let audioErr = null;
    if (audioPlaylistUrl) {
      try {
        const aText = await fetchWithRetry(audioPlaylistUrl, 'text', ac.signal);
        const aParsed = parseMedia(aText, audioPlaylistUrl);
        if (aParsed.unsupported) throw new Error(aParsed.unsupported);
        if (aParsed.segments.length) {
          const k = trackKind(aParsed);
          const aType = k.hasInit ? 'audio/mp4' : /\.aac(\?|$)/i.test(aParsed.segments[0].url) ? 'audio/aac' : 'video/mp2t';
          audioRes = await assembleMedia(aParsed.segments, { ac, type: aType });
          audioRes.isTs = k.isTs;
          audioRes.hasInit = k.hasInit;
          audioRes.firstUrl = aParsed.segments[0].url;
        }
      } catch (e) {
        audioErr = String(e?.message || e);
      }
    }

    const baseTitle = title || guessName(playlistUrl, isTs);
    const notes = [];
    if (!parsed.endList) notes.push('直播快照：已抓当前 ' + parsed.segments.length + ' 片');
    if (audioRes) notes.push('独立音轨已另存为单独文件');

    let videoDelivered = false;
    try {
      const videoRes = await downloadParsed(parsed, { ac, ruleId, tabId });
      await deliverBlob({
        blob: videoRes.blob,
        cleanup: videoRes.cleanup,
        type: isTs ? 'video/mp2t' : 'video/mp4',
        ext: isTs ? '.ts' : '.mp4',
        title: baseTitle,
        playlistUrl,
        doneExtra: {
          total: parsed.segments.length,
          ruleId,
          tabId,
          ...(notes.length ? { note: notes.join('；') } : null),
        },
      });
      videoDelivered = true;

      if (audioRes) {
        const aExt = audioRes.hasInit ? '.m4a' : /\.aac(\?|$)/i.test(audioRes.firstUrl || '') ? '.aac' : '.ts';
        const aType = aExt === '.aac' ? 'audio/aac' : aExt === '.ts' ? 'video/mp2t' : 'audio/mp4';
        await deliverBlob({
          blob: audioRes.blob,
          cleanup: audioRes.cleanup,
          type: aType,
          ext: aExt,
          title: `${baseTitle} - 音频`,
          playlistUrl: audioPlaylistUrl,
          doneExtra: { total: audioRes.total, mode: 'hls-audio', ruleId, tabId },
        });
        audioRes = null;
      }
    } catch (e) {
      if (audioRes?.cleanup) {
        try {
          await audioRes.cleanup();
        } catch (err) {
          debugWarn('run:cleanupAudio', err);
        }
      }
      throw e;
    }
    if (audioErr && videoDelivered) {
      // 视频已交付，只把音轨失败如实吐出来
      post({ type: 'error', error: `音频轨下载失败：${audioErr}（视频已保存）`, ruleId, tabId });
    }
  } catch (e) {
    ac.abort();
    throw e;
  }
}

/* ---------------- DASH：解析 MPD → 装配视频/音频轨 ---------------- */

async function runDash({ url, title, ruleId, tabId } = {}) {
  const ac = new AbortController();
  try {
    const text = await fetchWithRetry(url, 'text', ac.signal);
    const mpd = parseMpd(text, url);
    const baseTitle = title || 'video';

    let audioRes = null;
    let audioErr = null;
    if (mpd.audio) {
      try {
        audioRes = await assembleMedia(mpd.audio.segments, {
          ac,
          type: /webm/i.test(mpd.audio.mime) ? 'audio/webm' : 'audio/mp4',
        });
      } catch (e) {
        audioErr = String(e?.message || e);
      }
    }

    try {
      if (mpd.video) {
        const vRes = await assembleMedia(mpd.video.segments, {
          ac,
          type: /webm/i.test(mpd.video.mime) ? 'video/webm' : 'video/mp4',
          onProgress: (done, total) => post({ type: 'progress', done, total, ruleId, tabId }),
        });
        const vExt = /webm/i.test(mpd.video.mime) ? '.webm' : '.mp4';
        const notes = [];
        if (mpd.audio) {
          notes.push(audioErr ? `音频轨失败：${audioErr}` : '音频轨已另存为单独文件');
        }
        await deliverBlob({
          blob: vRes.blob,
          cleanup: vRes.cleanup,
          type: vExt === '.webm' ? 'video/webm' : 'video/mp4',
          ext: vExt,
          title: baseTitle,
          playlistUrl: url,
          doneExtra: { total: vRes.total, ruleId, tabId, ...(notes.length ? { note: notes.join('；') } : null) },
        });
        if (audioRes) {
          const aExt = /webm/i.test(mpd.audio.mime) ? '.webm' : '.m4a';
          await deliverBlob({
            blob: audioRes.blob,
            cleanup: audioRes.cleanup,
            type: /webm/i.test(mpd.audio.mime) ? 'audio/webm' : 'audio/mp4',
            ext: aExt,
            title: `${baseTitle} - 音频`,
            playlistUrl: url,
            doneExtra: { total: mpd.audio.segments.length, mode: 'dash-audio', ruleId, tabId },
          });
          audioRes = null;
        }
      } else if (audioRes) {
        await deliverBlob({
          blob: audioRes.blob,
          cleanup: audioRes.cleanup,
          type: 'audio/mp4',
          ext: '.m4a',
          title: baseTitle,
          playlistUrl: url,
          doneExtra: { total: mpd.audio.segments.length, ruleId, tabId },
        });
        audioRes = null;
      }
    } catch (e) {
      if (audioRes?.cleanup) {
        try {
          await audioRes.cleanup();
        } catch (err) {
          debugWarn('runDash:cleanupAudio', err);
        }
      }
      throw e;
    }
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

// 依次尝试几种"请求长相"，第一个能返回视频流的就用来拉全程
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
  const sink = await createSink(ct || 'video/mp4');
  let fetched = 0;

  try {
    const firstBuf = await res.arrayBuffer();
    await sink.write(firstBuf);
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
        await sink.write(buf);
        fetched += buf.byteLength;
        post({ type: 'progress', mode: 'grab', done: fetched, total, tabId });
      }
    }

    const { blob, cleanup } = await sink.finish();
    const ext = /webm/i.test(ct) ? '.webm' : /mp3|mpeg/i.test(ct) ? '.mp3' : '.mp4';
    await deliverBlob({
      blob,
      cleanup,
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
  } catch (e) {
    await sink.abort();
    throw e;
  }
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
  const isDash = payload.kind === 'dash' || /\.mpd(\?|#|$)/i.test(payload.url || '');
  const task = isDash ? runDash(payload) : run(payload);
  task.catch((e) =>
    post({ type: 'error', error: String(e?.message || e), ruleId: payload.ruleId, tabId: payload.tabId })
  );
});
