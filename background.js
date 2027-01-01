// background.js — v1.3.0
// 五路嗅探：URL 后缀 → 响应头 MIME → 字节探测 → 页面主世界 hook → 直链识别
// 页面层还会上报：video.src 被设置的地址、MSE 使用迹象
// 所有结果落 chrome.storage.session，SW 被回收也不丢

// 复用 HLS 解析（多码率/音轨选择）；测试环境中解析函数由外部先加载
if (typeof importScripts === 'function') importScripts('m3u8.js');

const STORAGE_KEY = 'streams:v3';
const DEBUG_KEY = 'debug:v1';
const DEBUG_LOG_KEY = 'debugLog:v1'; // 设为 true 开启异常日志
const NONCE_KEY = 'pageNonce:v1'; // 主世界 ↔ 隔离世界握手用的会话随机值
const RULE_SEQ_KEY = 'ruleSeq:v1';
const MIN_RULE_ID = 1000; // 本扩展的会话规则 ID 起点；不依赖 Rule.tag（各浏览器支持不一致）
const MAX_PER_TAB = 40;
const MAX_DEBUG = 80;
const MAX_PROBES_PER_TAB = 12;
const PROBE_WINDOW_MS = 60 * 1000; // 探测额度按 60 秒滑动窗口计
const MAX_REPORTS_PER_SEC = 60; // 页面上报限流，防伪造消息刷屏

let mirror = {}; // tabId -> { key: {url,type,mime,src,at} }
let debugRing = []; // [{t,tabId,type,ct,url}]
let mseByTab = {}; // tabId -> true（该页在跑 MSE，说明没有可下载的清单）
let readyPromise = null;
let persistTimer = null;
let pageNonce = '';
let debugEnabled = false;
const reportRate = new Map(); // tabId -> { t, n }

function debugWarn(tag, err) {
  if (!debugEnabled) return;
  console.warn('[ccdl:' + tag + ']', err);
}

// 长任务完成后系统通知（用户最小化浏览器时也能知道）
function notify(title, message) {
  try {
    if (!chrome.notifications?.create) return;
    Promise.resolve(
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL ? chrome.runtime.getURL('icons/icon128.png') : 'icons/icon128.png',
        title,
        message: String(message || '').slice(0, 120) || title,
      })
    ).catch((e) => debugWarn('notify', e));
  } catch (e) {
    debugWarn('notify', e);
  }
}

function randomNonce() {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function allowReport(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  const now = Date.now();
  const slot = reportRate.get(tabId) || { t: now, n: 0 };
  if (now - slot.t > 1000) {
    slot.t = now;
    slot.n = 0;
  }
  if (slot.n >= MAX_REPORTS_PER_SEC) return false;
  slot.n++;
  reportRate.set(tabId, slot);
  return true;
}

function validReportUrl(url) {
  return typeof url === 'string' && url.length <= 8192 && /^(https?:|blob:)/i.test(url);
}

/* ---------------- 持久化 ---------------- */

function ensureReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      try {
        const got = await chrome.storage.session.get([
          STORAGE_KEY, DEBUG_KEY, NONCE_KEY, DEBUG_LOG_KEY,
        ]);
        if (got?.[STORAGE_KEY]) mirror = got[STORAGE_KEY];
        if (Array.isArray(got?.[DEBUG_KEY])) debugRing = got[DEBUG_KEY];
        pageNonce = got?.[NONCE_KEY] || randomNonce();
        debugEnabled = !!got?.[DEBUG_LOG_KEY];
        if (!got?.[NONCE_KEY]) {
          await chrome.storage.session.set({ [NONCE_KEY]: pageNonce }).catch(() => {});
        }
      } catch (e) {
        mirror = {};
        pageNonce = randomNonce();
        debugWarn('ensureReady', e);
      }
    })();
  }
  return readyPromise;
}

function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    chrome.storage.session
      .set({ [STORAGE_KEY]: mirror, [DEBUG_KEY]: debugRing.slice(-MAX_DEBUG) })
      .catch(() => {});
  }, 250);
}

function prune() {
  const now = Date.now();
  for (const tabId of Object.keys(mirror)) {
    const bucket = mirror[tabId];
    if (!bucket) continue;
    for (const k of Object.keys(bucket)) {
      if (now - (bucket[k]?.at || 0) > 30 * 60 * 1000) delete bucket[k];
    }
    if (!Object.keys(bucket).length) delete mirror[tabId];
  }
  // 探测历史与限流窗口也要收敛，避免长驻 SW 内存增长
  for (const [url, at] of probed) {
    if (now - at > 30 * 60 * 1000) probed.delete(url);
  }
  for (const [tabId, times] of Object.entries(probeCount)) {
    const fresh = times.filter((t) => now - t < PROBE_WINDOW_MS);
    if (fresh.length) probeCount[tabId] = fresh;
    else delete probeCount[tabId];
  }
  for (const [tabId, slot] of reportRate) {
    if (now - slot.t > 1000) reportRate.delete(tabId);
  }
}

/* ---------------- 判定 ---------------- */

function classifyUrl(url) {
  const path = (url || '').split('#')[0].split('?')[0];
  if (/\.m3u8$/i.test(path)) return 'hls';
  if (/\.mpd$/i.test(path)) return 'dash';
  return null;
}

function classifyMime(ct) {
  if (!ct) return null;
  if (/mpegurl/i.test(ct)) return 'hls';
  if (/dash\+xml/i.test(ct)) return 'dash';
  return null;
}

function suspiciousMime(ct) {
  if (!ct) return true;
  return /text\/plain|octet-stream|application\/json|^text\/html|^text\/xml/i.test(ct);
}

// 直链媒体文件：不需要清单，也不是分片，浏览器能直接下
const MEDIA_EXT =
  /\.(mp4|m4v|webm|mkv|mov|avi|flv|wmv|m4a|mp3|aac|flac|ogg|opus|wav)$/i;
const MEDIA_MIME = /^(video|audio)\//i;

function classifyFile(url) {
  const path = (url || '').split('#')[0].split('?')[0];
  return MEDIA_EXT.test(path) ? 'file' : null;
}

function dedupeKey(type, url) {
  try {
    const u = new URL(url);
    return `${type}|${u.origin}${u.pathname}`;
  } catch {
    return `${type}|${url}`;
  }
}

function badge(tabId) {
  const n = mirror[tabId] ? Object.keys(mirror[tabId]).length : 0;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#2b6cb0' });
}

function logDebug(tabId, type, ct, url) {
  debugRing.push({ t: Date.now(), tabId, type, ct: ct || '', url: (url || '').slice(0, 300) });
  if (debugRing.length > MAX_DEBUG) debugRing = debugRing.slice(-MAX_DEBUG);
  persist();
}

async function add(tabId, { url, type, mime = '', src = 'net' }) {
  if (!(tabId >= 0) || !url || !/^https?:/i.test(url)) return;
  const finalType = type || classifyMime(mime) || classifyUrl(url);
  if (!finalType) return;

  await ensureReady();
  const bucket = (mirror[tabId] ||= {});
  const key = dedupeKey(finalType, url);

  if (bucket[key]) {
    bucket[key].url = url;
    bucket[key].at = Date.now();
    if (mime) bucket[key].mime = mime;
    if (src === 'page' || src === 'body') bucket[key].src = src;
  } else {
    const keys = Object.keys(bucket);
    if (keys.length >= MAX_PER_TAB) {
      keys
        .sort((a, b) => (bucket[a].at || 0) - (bucket[b].at || 0))
        .slice(0, keys.length - MAX_PER_TAB + 1)
        .forEach((k) => delete bucket[k]);
    }
    bucket[key] = { url, type: finalType, mime, src, at: Date.now() };
  }

  badge(tabId);
  persist();
}

/* ---------------- 字节探测：MIME 不可信时的杀手锏 ---------------- */

const probed = new Map(); // url -> 最近探测时间，30 分钟后可由 prune 回收
let probeCount = {}; // tabId -> [时间戳]，滑动时间窗计数

async function probePlaylist(url) {
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-1023' },
      cache: 'no-store',
      credentials: 'include',
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    const buf = new Uint8Array(await res.arrayBuffer()).slice(0, 1024);
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    if (text.includes('#EXTM3U') || text.includes('#EXT-X-')) return { type: 'hls', ct };
    if (text.includes('<MPD')) return { type: 'dash', ct };
    return null;
  } catch (e) {
    debugWarn('probePlaylist:' + url, e);
    return null;
  }
}

async function queueProbe(tabId, url) {
  if (!(tabId >= 0) || !url) return;
  if (!/^https?:/i.test(url)) return; // blob: 无法从后台读
  if (classifyFile(url)) return; // 直链媒体不用探测
  if (probed.has(url)) return;
  const now = Date.now();
  const times = (probeCount[tabId] || []).filter((t) => now - t < PROBE_WINDOW_MS);
  if (times.length >= MAX_PROBES_PER_TAB) return;
  probed.set(url, now);
  times.push(now);
  probeCount[tabId] = times;

  const hit = await probePlaylist(url);
  if (hit) {
    await add(tabId, { url, type: hit.type, mime: hit.ct, src: 'probe' });
  }
}

/* ---------------- 网络层 A：URL 后缀 ---------------- */

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    const type = classifyUrl(d.url);
    if (type) add(d.tabId, { url: d.url, type, src: 'net' });
    else if (/-t\d+\.(m3u8|mpd)/i.test(d.url)) add(d.tabId, { url: d.url, type: /mpd/i.test(d.url) ? 'dash' : 'hls', src: 'net' });
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other', 'object'] }
);


/* ---------------- 请求头录制：照抄真实 <video> 请求 ---------------- */
// 微博、腾讯这类 CDN 认的不是"有没有 referer"，而是一整套请求特征。
// 与其猜，不如把播放器真正发出去的头录下来，下载时原样重放。

const HDR_KEY = 'mediaHeaders:v1';
const hdrCache = new Map(); // key: origin+pathname → {referer, accept, acceptLanguage, secFetch*, at}

function hdrKey(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

function pickHeader(headers, name) {
  for (const h of headers || []) {
    if (h.name?.toLowerCase() === name) return h.value || '';
  }
  return '';
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (d) => {
    if (d.type !== 'media' && !classifyFile(d.url)) return;
    const hs = d.requestHeaders || [];
    const rec = {
      referer: pickHeader(hs, 'referer'),
      accept: pickHeader(hs, 'accept'),
      acceptLanguage: pickHeader(hs, 'accept-language'),
      secDest: pickHeader(hs, 'sec-fetch-dest'),
      secMode: pickHeader(hs, 'sec-fetch-mode'),
      secSite: pickHeader(hs, 'sec-fetch-site'),
      ua: pickHeader(hs, 'user-agent'),
      at: Date.now(),
    };
    if (!rec.referer && !rec.secDest) return;
    hdrCache.set(hdrKey(d.url), rec);
    // 只留最近 30 条，避免 session storage 膨胀
    if (hdrCache.size > 30) {
      const oldest = [...hdrCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      hdrCache.delete(oldest[0]);
    }
    chrome.storage.session
      .set({ [HDR_KEY]: Object.fromEntries(hdrCache) })
      .catch(() => {});
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
  ['requestHeaders', 'extraHeaders']
);

async function getRecordedHeaders(url) {
  const k = hdrKey(url);
  if (hdrCache.has(k)) return hdrCache.get(k);
  const got = await chrome.storage.session.get(HDR_KEY).catch(() => ({}));
  const map = got?.[HDR_KEY] || {};
  for (const [key, v] of Object.entries(map)) hdrCache.set(key, v);
  return map[k] || null;
}

// 规则 ID 必须跨 SW 重启保持单调，否则会与仍存活的 session rules 碰撞；
// 启动时再按 tag 清掉上次残留的临时规则，避免泄漏。
let ruleSeq = 1000;
const activeRules = new Set();
let seqReady = null;
async function nextRuleId() {
  if (!seqReady) {
    seqReady = (async () => {
      const got = await chrome.storage.session.get(RULE_SEQ_KEY).catch(() => ({}));
      const n = Number(got?.[RULE_SEQ_KEY]);
      if (Number.isFinite(n) && n >= ruleSeq) ruleSeq = n;
    })();
  }
  await seqReady;
  ruleSeq += 1;
  await chrome.storage.session.set({ [RULE_SEQ_KEY]: ruleSeq }).catch(() => {});
  return ruleSeq;
}

async function cleanupStaleRules() {
  try {
    // DNR 会话规则按扩展隔离，ID >= 1000 的都是本扩展创建的临时规则；
    // 不用 filterTags / Rule.tag，避免部分 Chrome/Edge 版本报 Unexpected property: 'tag'
    // getSessionRules() 在 Chromium 里直接返回 Rule[]（不是 {rules}），两种形态都兼容
    const got = await chrome.declarativeNetRequest.getSessionRules();
    const rules = Array.isArray(got) ? got : got?.rules || [];
    const ids = rules
      .map((r) => r.id)
      .filter((id) => Number.isFinite(id) && id >= MIN_RULE_ID);
    if (ids.length) {
      // MV3 没有 removeSessionRules，删除会话规则统一走 updateSessionRules({ removeRuleIds })
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
    }
    ids.forEach((id) => activeRules.delete(id));
  } catch (e) {
    debugWarn('cleanupStaleRules', e);
  }
}

function ruleConditionFor(targetUrl, tabId, resourceTypes) {
  const u = new URL(targetUrl);
  const condition = {
    urlFilter: `||${u.hostname}${u.pathname}`,
    resourceTypes,
  };
  // 只作用于发起下载的那个标签，避免误改同域其他页面的请求头
  if (Number.isInteger(tabId) && tabId >= 0) condition.tabIds = [tabId];
  return condition;
}

/**
 * 按真实媒体请求的特征重装请求头
 * 返回规则 id；不支持的头部会被浏览器拒掉，那就退回只改 referer
 */
async function installReplayRule(targetUrl, rec, tabId) {
  const full = [];
  if (rec.referer) full.push({ header: 'referer', operation: 'set', value: rec.referer });
  if (rec.accept) full.push({ header: 'accept', operation: 'set', value: rec.accept });
  if (rec.acceptLanguage)
    full.push({ header: 'accept-language', operation: 'set', value: rec.acceptLanguage });
  if (rec.secDest) full.push({ header: 'sec-fetch-dest', operation: 'set', value: rec.secDest });
  if (rec.secMode) full.push({ header: 'sec-fetch-mode', operation: 'set', value: rec.secMode });
  if (rec.secSite) full.push({ header: 'sec-fetch-site', operation: 'set', value: rec.secSite });

  const condition = ruleConditionFor(targetUrl, tabId, [
    'xmlhttprequest', 'media', 'other', 'main_frame',
  ]);

  const build = async (requestHeaders) => {
    const id = await nextRuleId();
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [
        {
          id,
          priority: 1,
          action: { type: 'modifyHeaders', requestHeaders },
          condition,
        },
      ],
    });
    return id;
  };

  try {
    const id = await build(full);
    activeRules.add(id);
    return { id, secApplied: true };
  } catch {
    // sec-fetch-* 属于受限头，浏览器可能直接拒规则
    try {
      const id = await build(full.filter((h) => !h.header.startsWith('sec-')));
      activeRules.add(id);
      return { id, secApplied: false };
    } catch {
      return { id: null, secApplied: false };
    }
  }
}

/* ---------------- 网络层 B：响应头 MIME + 可疑即探测 ---------------- */

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    const headers = d.responseHeaders || [];
    let ct = '';
    for (const h of headers) {
      if (h.name?.toLowerCase() === 'content-type') {
        ct = h.value || '';
        break;
      }
    }

    const byMime = classifyMime(ct);
    const byUrl = classifyUrl(d.url);

    if (byMime) {
      add(d.tabId, { url: d.url, type: byMime, mime: ct, src: 'net' });
      if (d.type === 'media' || d.type === 'xmlhttprequest') logDebug(d.tabId, d.type, ct, d.url);
      return;
    }

    if (byUrl) {
      add(d.tabId, { url: d.url, type: byUrl, mime: ct, src: 'net' });
      return;
    }

    // 直链媒体：<video>/<audio> 实际加载的文件本体（mp4/webm/mp3…），MIME 常是 octet-stream
    if (classifyFile(d.url) && (d.type === 'media' || d.type === 'xmlhttprequest')) {
      add(d.tabId, { url: d.url, type: 'file', mime: ct, src: 'net' });
      logDebug(d.tabId, d.type, ct, d.url);
      return;
    }
    if (d.type === 'media' && MEDIA_MIME.test(ct)) {
      add(d.tabId, { url: d.url, type: 'file', mime: ct, src: 'net' });
      logDebug(d.tabId, d.type, ct, d.url);
      return;
    }

    // 关键分支：媒体类请求 + MIME 可疑 → 后台自己读前 2 KB 看内容
    if ((d.type === 'media' || d.type === 'xmlhttprequest') && suspiciousMime(ct)) {
      queueProbe(d.tabId, d.url);
      logDebug(d.tabId, d.type, ct, d.url);
    }
  },
  {
    urls: ['<all_urls>'],
    types: ['xmlhttprequest', 'media', 'other', 'object', 'sub_frame'],
  },
  ['responseHeaders']
);

/* ---------------- 换页 / 关标签 ---------------- */

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.type !== 'main_frame' || !(d.tabId >= 0)) return;
    if (mirror[d.tabId]) {
      delete mirror[d.tabId];
      badge(d.tabId);
      persist();
    }
    delete mseByTab[d.tabId];
    delete probeCount[d.tabId];
    reportRate.delete(d.tabId);
  },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

chrome.tabs.onRemoved.addListener((tabId) => {
  if (mirror[tabId]) {
    delete mirror[tabId];
    persist();
  }
  delete mseByTab[tabId];
  delete probeCount[tabId];
  reportRate.delete(tabId);
});

/* ---------------- Offscreen ---------------- */

let offscreenReady = null;
async function ensureOffscreen() {
  if (offscreenReady) return offscreenReady;
  offscreenReady = (async () => {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
    });
    if (contexts.length) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: '拼接分片并生成下载用的 Blob URL',
    });
  })().catch((e) => {
    offscreenReady = null;
    throw e;
  });
  return offscreenReady;
}

/* ---------------- 下载前探测：只取 1 KB，判断有没有被拦 ---------------- */

async function probeDownload(url) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1023' },
      cache: 'no-store',
      credentials: 'include',
      signal: ac.signal,
    });
    const ct = res.headers.get('content-type') || '';
    const cd = res.headers.get('content-disposition') || '';
    const range = res.headers.get('content-range') || res.headers.get('content-length') || '';

    // 读前 1KB 看是不是拦截页（Cloudflare 之类）
    let head = '';
    try {
      const reader = res.body?.getReader();
      if (reader) {
        const chunk = await reader.read();
        if (chunk?.value) {
          head = new TextDecoder('utf-8', { fatal: false })
            .decode(chunk.value)
            .slice(0, 1024);
        }
        try {
          reader.cancel();
        } catch {}
      }
    } catch {}

    const isHtml = /text\/html/i.test(ct);
    const isCf = /cloudflare|Attention Required|Just a moment|Enable JavaScript and cookies/i.test(head);
    return {
      status: res.status,
      ct: ct.split(';')[0],
      cd,
      size: range,
      cf: isCf,
      quota: res.status === 402,
      blocked: isHtml || !(res.ok || res.status === 206),
    };
  } catch (e) {
    return { status: 0, ct: '', blocked: true, quota: false, error: String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- DNR：临时改写 referer ---------------- */

// 媒体栈真实发送的 Accept，部分防盗链 WAF 会校验它
const MEDIA_ACCEPT =
  'video/webm,video/ogg,video/*;q=0.9,application/ogg;q=0.7,audio/*;q=0.6,*/*;q=0.5';

async function installHeaderRule(targetUrl, referer, mode = 'referer', tabId) {
  if (!referer || !/^https?:/i.test(referer)) return null;
  const id = await nextRuleId();
  const condition = ruleConditionFor(targetUrl, tabId, ['xmlhttprequest', 'media', 'other']);

  const requestHeaders = [{ header: 'referer', operation: 'set', value: referer }];
  // 注意：不再设置 Origin —— 媒体请求本来就不带它，凭空加上反而可能触发 WAF
  if (mode === 'full') {
    requestHeaders.push({ header: 'accept', operation: 'set', value: MEDIA_ACCEPT });
  }

  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: [
      {
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders },
        condition,
      },
    ],
  });
  activeRules.add(id);
  return id;
}

async function dropRule(id) {
  if (!id) return;
  activeRules.delete(id);
  await chrome.declarativeNetRequest
    .updateSessionRules({ removeRuleIds: [id] })
    .catch(() => {});
}

/* ---------------- 消息分发表 ---------------- */
// 每个 handler 直接 return 响应对象；异步异常由统一入口兜底，避免 15 个 async IIFE 各自手工 sendResponse

const handlers = {};
function on(type, fn) {
  handlers[type] = fn;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return;
  const fn = handlers[msg?.type];
  if (!fn) return;
  const reply = (v) => {
    try {
      sendResponse(v);
    } catch (e) {
      debugWarn('sendResponse', e);
    }
  };
  let out;
  try {
    out = fn(msg, sender);
  } catch (e) {
    debugWarn('handler:' + msg.type, e);
    reply({ ok: false, error: String(e?.message || e) });
    return true;
  }
  if (out && typeof out.then === 'function') {
    out.then(
      (v) => {
        if (v !== undefined) reply(v);
      },
      (e) => {
        debugWarn('handler:' + msg.type, e);
        reply({ ok: false, error: String(e?.message || e) });
      }
    );
  } else if (out !== undefined) {
    reply(out);
  }
  return true;
});

// 隔离世界 bridge 启动握手：发放会话随机值，主世界 postMessage 必须携带
on('getNonce', async (msg, sender) => {
  if (sender?.id && chrome.runtime.id && sender.id !== chrome.runtime.id) {
    return { ok: false, nonce: '' };
  }
  await ensureReady();
  return { ok: true, nonce: pageNonce };
});

// 异常日志开关（默认关闭，需要时 sendMessage({type:'setDebug', enabled:true})）
on('setDebug', async (msg) => {
  await ensureReady();
  debugEnabled = !!msg.enabled;
  await chrome.storage.session.set({ [DEBUG_LOG_KEY]: debugEnabled }).catch(() => {});
  return { ok: true, enabled: debugEnabled };
});

// offscreen 里没有 chrome.downloads，拼好的 Blob 由这里落地
on('blobDownload', async (msg) => {
  if (!chrome.downloads?.download) throw new Error('downloads 权限未生效，请重载扩展');
  const id = await chrome.downloads.download({
    url: msg.url,
    filename: buildFilename({
      title: msg.title,
      url: msg.playlistUrl,
      ct: msg.ct,
      fallbackExt: msg.ext || '.mp4',
    }),
    conflictAction: 'uniquify',
    saveAs: true,
  });
  // 记下 blob URL，下载落地后通知 offscreen 立即释放，不必等兜底定时器
  blobDownloads.set(id, msg.url);
  return { ok: true, id };
});

on('report', async (msg, sender) => {
  const tabId = sender?.tab?.id;
  if (!allowReport(tabId) || !validReportUrl(msg.url)) return { ok: true, dropped: true };
  const t = classifyMime(msg.mime) || classifyUrl(msg.url);
  if (t) {
    await add(tabId, { url: msg.url, type: t, mime: msg.mime, src: 'page' });
  } else if (/^blob:/i.test(msg.url)) {
    mseByTab[tabId] = true;
  } else if (classifyFile(msg.url)) {
    // <video src> 直设的 mp4/webm 等直链
    await add(tabId, { url: msg.url, type: 'file', mime: msg.mime, src: 'page' });
  } else {
    await queueProbe(tabId, msg.url); // 页面给了地址但没类型 → 自己去读内容
  }
  return { ok: true };
});

on('reportText', async (msg, sender) => {
  const tabId = sender?.tab?.id;
  if (!allowReport(tabId) || !validReportUrl(msg.url)) return { ok: true, dropped: true };
  if (typeof msg.text === 'string' && msg.text.length <= 200 * 1024) {
    await add(tabId, { url: msg.url, type: 'hls', src: 'body' });
  }
  return { ok: true };
});

on('mse', (msg, sender) => {
  mseByTab[sender?.tab?.id] = true;
  return { ok: true };
});

// 强制分段抓取：先装"伪播放器"请求头，再按块拉
on('grabFile', async (msg) => {
  const rec = await getRecordedHeaders(msg.url);
  let ruleId = null;
  let secApplied = false;
  if (rec) {
    const r = await installReplayRule(msg.url, rec, msg.tabId);
    ruleId = r.id;
    secApplied = r.secApplied;
  }
  await ensureOffscreen();
  await chrome.runtime
    .sendMessage({
      target: 'offscreen',
      type: 'grab',
      payload: { url: msg.url, title: msg.title, ruleId, tabId: msg.tabId },
    })
    .catch(() => {});
  return { ok: true, secApplied, hasRec: !!rec };
});

// 复测：让页面用 <video> 再拉一次，判断地址是否还有效
on('retest', async (msg) => {
  try {
    const res = await chrome.tabs.sendMessage(msg.tabId, {
      target: 'page',
      type: 'retest',
      url: msg.url,
    });
    return res || { ok: false, info: '页面无响应' };
  } catch {
    return { ok: false, info: '内容脚本未注入（换个标签或刷新页面）' };
  }
});

// 导出诊断：URL + 录到的原始请求头，方便外部复现
on('diagnoseUrl', async (msg) => {
  const rec = await getRecordedHeaders(msg.url);
  return { url: msg.url, headers: rec || null };
});

on('pageFetch', async (msg) => {
  try {
    const filename = buildFilename({ title: msg.title, url: msg.url });
    const res = await chrome.tabs.sendMessage(msg.tabId, {
      target: 'page',
      type: 'pageFetch',
      url: msg.url,
      filename,
    });
    return res || { ok: false, error: '页面无响应' };
  } catch {
    return { ok: false, error: '内容脚本未注入，刷新页面再试' };
  }
});

// 页面上下文兜底：让页面自己去请求（绕过 Cloudflare 对扩展请求的拦截）
async function forwardPageAction(msg) {
  try {
    let filename = msg.filename;
    if (msg.type === 'pageDownload') {
      const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
      filename = buildFilename({ title: msg.title || tab?.title, url: msg.url });
    }
    const res = await chrome.tabs.sendMessage(msg.tabId, {
      target: 'page',
      type: msg.type,
      url: msg.url,
      filename,
    });
    return res || { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}
on('pageDownload', forwardPageAction);
on('pageOpen', forwardPageAction);

on('getStreams', async (msg) => {
  await ensureReady();
  prune();
  const bucket = mirror[msg.tabId] || {};
  const list = Object.values(bucket).sort((a, b) => b.at - a.at);
  return { streams: list, mse: !!mseByTab[msg.tabId] };
});

// 拉取主清单并列出可选的清晰度（含独立音轨地址），供 popup 画选择按钮
on('getVariants', async (msg) => {
  const url = String(msg?.url || '');
  if (!/^https?:/i.test(url)) return { ok: false, error: '无效地址' };
  try {
    const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const text = await res.text();
    if (!/#EXTM3U/.test(text)) return { ok: true, master: false, variants: [] };
    const master = parseMaster(text, url);
    if (!master.variants.length) return { ok: true, master: false, variants: [] };
    const variants = master.variants
      .slice()
      .sort((a, b) => b.bw - a.bw)
      .map((v) => {
        const tracks = master.audio?.[v.audioGroup] || [];
        const t = tracks.find((x) => x.isDefault) || tracks[0] || null;
        return {
          url: v.url,
          bw: v.bw,
          resolution: v.resolution,
          width: v.width,
          height: v.height,
          frameRate: v.frameRate,
          codecs: v.codecs,
          audioGroup: v.audioGroup,
          audioUrl: t ? t.url : '',
        };
      });
    return { ok: true, master: true, variants };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

on('getDebug', async (msg) => {
  await ensureReady();
  const rows = debugRing.filter((r) => r.tabId === msg.tabId).slice(-40).reverse();
  return { rows };
});

on('clear', async (msg) => {
  await ensureReady();
  delete mirror[msg.tabId];
  delete mseByTab[msg.tabId];
  delete probeCount[msg.tabId];
  badge(msg.tabId);
  persist();
  return { ok: true };
});

on('download', async (msg) => {
  await ensureOffscreen();
  const ruleId = await installHeaderRule(msg.url, msg.referer, 'referer', msg.tabId);
  await chrome.runtime
    .sendMessage({
      target: 'offscreen',
      type: 'start',
      payload: { ...msg, ruleId },
    })
    .catch(() => {});
  return { ok: true };
});

// 直链媒体：探测 → 下载 → 落地校验 → 失败自动换策略重试
on('downloadFile', async (msg) => {
  const url = msg.url;
  const referer = refererFor(msg.referer, url);
  const filename = buildFilename({ title: msg.title, url });
  const tried = [];
  if (!chrome.downloads?.download) throw new Error('downloads 权限未生效，请重载扩展');

  // 0) 先花 1 字节验一下"页面身份能不能拿"：
  //    能拿就别再用浏览器下载去撞墙，直接页面代下，快且不留脏文件
  const PAGE_FETCH_LIMIT = 600 * 1024 * 1024;
  if (msg.tabId != null) {
    try {
      const pr = await chrome.tabs.sendMessage(msg.tabId, {
        target: 'page',
        type: 'probeCors',
        url,
      });
      if (pr?.ok && (!pr.total || pr.total <= PAGE_FETCH_LIMIT)) {
        const got = await chrome.tabs.sendMessage(msg.tabId, {
          target: 'page',
          type: 'pageFetch',
          url,
          filename: buildFilename({ title: msg.title, url, ct: pr.ct }),
        });
        if (got?.ok) {
          return {
            ok: true,
            mode: 'pageFetch',
            note: `已由页面代下（${(got.size / 1048576).toFixed(1)} MB），无需等浏览器试探`,
          };
        }
        if (got?.error) tried.push(`页面代下→${got.error}`);
      } else if (pr?.ok === false && pr.total > PAGE_FETCH_LIMIT) {
        tried.push(`页面代下→文件 ${(pr.total / 1073741824).toFixed(2)} GB 太大，仍走浏览器下载`);
      }
    } catch (e) {
      debugWarn('downloadFile:probeCors', e);
    }
  }

  // 探测只用来提前识别"云防护/明确拒绝"，不再决定下载用哪套头
  const info = await probeDownload(url);
  // 402 = 线路免费额度用完，重试或换请求头都没有意义，立即停止
  if (info.quota) {
    return {
      ok: false,
      code: 'quota',
      error: 'HTTP 402：这条线路的免费额度已用完，换一条线路、重新播放拿新地址，或改用 yt-dlp 桥（自带 cookie，不消耗浏览器侧额度）。',
      detail: info,
    };
  }

  // 下载请求和 <video> 请求不是一回事，默认就带 referer；失败再往上加
  const rec = await getRecordedHeaders(url);
  const plan = [];
  if (rec) plan.push({ mode: 'replay', rec, label: '重放播放器原始请求头' });
  plan.push(
    { mode: 'referer', ref: referer, label: '带 Referer（origin 形式）' },
    { mode: 'full', ref: referer, label: 'Referer + 媒体 Accept' },
    { mode: 'full', ref: msg.referer, label: '完整页面 Referer + Accept' },
    { mode: 'none', ref: null, label: '裸请求' }
  );

  for (const step of plan) {
    let ruleId = null;
    try {
      if (step.mode === 'replay') {
        const r = await installReplayRule(url, step.rec, msg.tabId);
        ruleId = r.id;
      } else if (step.mode !== 'none' && step.ref) {
        ruleId = await installHeaderRule(url, step.ref, step.mode, msg.tabId);
      }
      const id = await startDownload(url, filename);
      const verdict = await settleDownload(id);

      if (verdict.ok) {
        if (ruleId) await rememberRule(id, ruleId);
        return {
          ok: true,
          downloadId: id,
          mode: step.label,
          info,
          note: tried.length ? `前 ${tried.length} 次被拦，改用「${step.label}」成功` : '',
        };
      }

      tried.push(`${step.label}→${verdict.reason}`);
      await discardDownload(id);
      if (ruleId) {
        await dropRule(ruleId);
        ruleId = null;
      }
    } catch (e) {
      debugWarn('downloadFile:step:' + step.label, e);
      tried.push(`${step.label}→${String(e?.message || e)}`);
      if (ruleId) await dropRule(ruleId);
    }
  }

  // 还不行就别硬下整文件了：换成带 Range 的分段抓取
  // 典型场景：探测带 Range 能过，下载不带 Range 就 403
  let grabRule = null;
  try {
    const rec2 = rec || (await getRecordedHeaders(url));
    if (rec2) grabRule = (await installReplayRule(url, rec2, msg.tabId)).id;
    const p2 = await probeDownload(url);
    if (p2.quota) {
      if (grabRule) await dropRule(grabRule);
      return {
        ok: false,
        code: 'quota',
        error: 'HTTP 402：这条线路的免费额度已用完，换一条线路、重新播放拿新地址，或改用 yt-dlp 桥。',
        detail: p2,
      };
    }
    if (!p2.blocked && /^(video|audio)\//i.test(p2.ct || '')) {
      await startGrab({ url, title: msg.title, ruleId: grabRule });
      return {
        ok: true,
        mode: 'grab',
        note: '直链被拒，已改用分段抓取（带 Range），进度看状态栏',
      };
    }
  } catch (e) {
    debugWarn('downloadFile:grab', e);
  }
  if (grabRule) await dropRule(grabRule);

  // 直链全灭：改由页面自己 fetch（浏览器自动带 Referer，CORS 也按站点放行）
  try {
    const grabbed = await chrome.tabs.sendMessage(msg.tabId, {
      target: 'page',
      type: 'pageFetch',
      url,
      filename: buildFilename({ title: msg.title, url }),
    });
    if (grabbed?.ok) {
      return {
        ok: true,
        mode: 'pageFetch',
        note: `浏览器直接下载被拒，已改由页面代下（${(grabbed.size / 1048576).toFixed(1)} MB）`,
      };
    }
    if (grabbed && grabbed.error) tried.push(`页面代下→${grabbed.error}`);
  } catch (e) {
    debugWarn('downloadFile:pageFetch', e);
  }

  // 失败原因分不清时自动复测：地址还活着，还是已经过期
  let verdict = '';
  let urlAlive = null;
  try {
    const r = await chrome.tabs.sendMessage(msg.tabId, {
      target: 'page',
      type: 'retest',
      url,
    });
    urlAlive = !!r?.ok;
    verdict = r?.ok
      ? `地址本身有效（${r.info}），是这个 CDN 只认播放器发出的请求——下载类请求一律 403。` +
        `这种情况扩展绕不过去（Sec-Fetch-Dest 浏览器不允许改），请在播放页用播放器自带的下载键，或改用 yt-dlp。`
      : `地址已经失效（${r?.info || '复测无响应'}）。多半是链接有时效或绑定了登录态，` +
        `回去把视频重播一次，等新地址出现在列表里再点下载。`;
  } catch {
    verdict = '复测没能执行（内容脚本未注入），刷新页面后再试一次就能拿到判断。';
  }

  return {
    ok: false,
    code: info.cf ? 'cloudflare' : info.quota ? 'quota' : 'blocked',
    urlAlive,
    error: info.cf
      ? '被 Cloudflare 机器人防护拦截（HTTP ' + info.status + '）。扩展发的请求不在页面上下文里，补请求头无效。'
      : info.quota
        ? 'HTTP 402：这条线路的免费额度已用完，换一条线路、重新播放拿新地址，或改用 yt-dlp 桥（自带 cookie，不消耗浏览器侧额度）。'
        : `服务器拒绝，${tried.length} 种请求特征都没通过（${tried.join('；')}）。\n\n${verdict}`,
    detail: info,
    tried,
  };
});

for (const type of ['progress', 'done', 'error']) {
  on(type, async (msg) => {
    if (type !== 'progress' && msg.ruleId) await dropRule(msg.ruleId);
    // popup 关上再开也要能看见进度，所以落到 session storage
    if (msg.tabId != null) {
      const key = 'job:' + msg.tabId;
      const state = {
        type,
        mode: msg.mode || 'hls',
        done: msg.done || 0,
        total: msg.total || 0,
        error: msg.error || '',
        note: msg.note || '',
        at: Date.now(),
      };
      await chrome.storage.session.set({ [key]: state }).catch(() => {});
    }
    if (type === 'done') {
      notify('下载完成', msg.note || '视频已交给浏览器保存');
    } else if (type === 'error') {
      notify('下载失败', msg.error || '未知错误');
    }
    await chrome.runtime.sendMessage({ ...msg, target: 'popup' }).catch(() => {});
    return { ok: true };
  });
}


/** 跨站请求浏览器只发 origin 形式的 Referer，照抄它比硬塞完整 URL 更像真人 */
function refererFor(pageUrl, mediaUrl) {
  try {
    const p = new URL(pageUrl);
    const m = new URL(mediaUrl);
    if (p.host === m.host) return pageUrl;
    return p.origin + '/';
  } catch {
    return pageUrl;
  }
}

function startDownload(url, filename) {
  // 不弹保存对话框：必须让请求真的发出去，才能在 1.6 秒内看出它是不是拿到了 HTML
  return chrome.downloads.download({
    url,
    filename,
    conflictAction: 'uniquify',
    saveAs: false,
  });
}

/**
 * 下载刚发起时判断有没有立刻翻车：
 * 被防盗链拦住时浏览器会拿到 text/html，文件名被改成 .htm；或者直接 interrupted
 */
async function settleDownload(id, waitMs = 1600) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < waitMs) {
    const [it] = (await chrome.downloads.search({ id }).catch(() => [])) || [];
    if (it) {
      last = it;
      if (it.state === 'interrupted') return { ok: false, reason: it.error || 'interrupted' };
      // 文件名变 .htm/.html，说明拿到的是错误页，不是视频
      if (/\.(htm|html|xhtml)$/i.test(it.filename || '')) return { ok: false, reason: 'html' };
      if (it.state === 'complete' && (it.fileSize || 0) < 4096) return { ok: false, reason: 'tiny' };
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { ok: true, item: last };
}

async function discardDownload(id) {
  if (id == null) return;
  await chrome.downloads.cancel(id).catch(() => {});
  await chrome.downloads.removeFile(id).catch(() => {});
  await chrome.downloads.erase({ id }).catch(() => {});
}


async function startGrab({ url, title, ruleId }) {
  await ensureOffscreen();
  chrome.runtime
    .sendMessage({
      target: 'offscreen',
      type: 'grab',
      payload: { url, title, ruleId },
    })
    .catch(() => {});
}

async function rememberRule(id, ruleId) {
  const got = await chrome.storage.session.get(RULE_MAP_KEY).catch(() => ({}));
  const map = got?.[RULE_MAP_KEY] || {};
  map[id] = ruleId;
  await chrome.storage.session.set({ [RULE_MAP_KEY]: map }).catch(() => {});
}

/* ---------------- 直链下载的收尾：下载结束就撤掉 referer 规则 ---------------- */

const RULE_MAP_KEY = 'downloadRules:v1';
const blobDownloads = new Map(); // downloadId -> blob URL，落地后用于通知 offscreen 释放

const EXT_BY_MIME = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/quicktime': '.mov',
  'video/x-msvideo': '.avi',
  'video/mp2t': '.ts',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/wav': '.wav',
};

const KNOWN_EXT = /\.(mp4|m4v|webm|mkv|mov|avi|flv|wmv|m4a|mp3|aac|flac|ogg|opus|wav|ts)$/i;

// 文件名里不能有 \ / : * ? " < > | 和控制字符，Windows 还会卡首尾空格与点
function sanitizeName(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
    .trim();
}

function extFromUrl(url) {
  try {
    const p = new URL(url).pathname.toLowerCase();
    // 只认真正的媒体后缀，别把 .m3u8 / .mpd 当成文件名后缀
    const m = p.match(/\.(mp4|m4v|webm|mkv|mov|avi|flv|wmv|m4a|mp3|aac|flac|ogg|opus|wav|ts)$/);
    return m ? m[0] : '';
  } catch {
    return '';
  }
}

function extFromMime(ct) {
  if (!ct) return '';
  return EXT_BY_MIME[ct.split(';')[0].trim().toLowerCase()] || '';
}

/**
 * 优先用页面标题当文件名，标题不可用再退回 URL 尾段
 * @param {{title?:string, url?:string, ct?:string, fallbackExt?:string}} o
 */
function buildFilename({ title, url, ct, fallbackExt = '.mp4' }) {
  let base = sanitizeName(title);
  if (!base) {
    try {
      const tail = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
      base = sanitizeName(tail);
    } catch {}
  }
  base = sanitizeName(base.replace(KNOWN_EXT, '')) || 'video';
  const ext = extFromUrl(url) || extFromMime(ct) || fallbackExt;
  return base + ext;
}

function filenameFromUrl(url) {
  return buildFilename({ url });
}

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta?.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  // 无论是否使用了 DNR 规则，下载落地后都通知 offscreen 立即释放 Blob
  const blobUrl = blobDownloads.get(delta.id);
  if (blobUrl) {
    blobDownloads.delete(delta.id);
    chrome.runtime
      .sendMessage({ target: 'offscreen', type: 'releaseBlob', url: blobUrl })
      .catch(() => {});
  }
  (async () => {
    try {
      const got = await chrome.storage.session.get(RULE_MAP_KEY);
      const map = got?.[RULE_MAP_KEY] || {};
      const ruleId = map[delta.id];
      if (!ruleId) return;
      delete map[delta.id];
      await chrome.storage.session.set({ [RULE_MAP_KEY]: map });
      await dropRule(ruleId);
    } catch (e) {
      debugWarn('downloads.onChanged', e);
    }
  })();
});

ensureReady().then(() => Promise.all([prune(), cleanupStaleRules()]));