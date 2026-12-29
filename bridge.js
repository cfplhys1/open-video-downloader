// bridge.js — 隔离世界的转接器：把主世界 inject.js 的发现转交给后台
// 只做转发，不解析业务，避免页面拿到扩展 API
// 主世界与页面共享全局，无法强隔离：用「会话随机 nonce + 同源校验 + 限流」抬高伪造成本

const seen = new Set();
const MAX_URL = 8192;
const MAX_TEXT = 200 * 1024;
const MAX_MSG_PER_SEC = 60;

let nonce = '';
let nonceReady = false;
const rate = { t: Date.now(), n: 0 };

function debugWarn(tag, err) {
  if (window.__ccdlDebug) console.warn('[ccdl:' + tag + ']', err);
}

function send(msg) {
  try {
    return Promise.resolve(chrome.runtime.sendMessage(msg)).catch((e) => debugWarn('send:' + msg.type, e));
  } catch (e) {
    debugWarn('send:' + msg.type, e);
    return Promise.resolve();
  }
}

function installNonce(value) {
  if (!value || typeof value !== 'string') return;
  nonce = value;
  try {
    // 不可枚举属性：降低被页面顺手枚举到的概率，且先于页面脚本定义
    Object.defineProperty(window, '__ccdlNonce', {
      value: nonce,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  } catch (e) {
    debugWarn('installNonce', e);
    try {
      document.documentElement.setAttribute('data-ccdl-nonce', nonce);
    } catch (e2) {
      debugWarn('installNonce:attr', e2);
    }
  }
  nonceReady = true;
}

async function resolveNonce() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'getNonce' });
    if (res?.ok && res.nonce) installNonce(res.nonce);
  } catch (e) {
    debugWarn('getNonce', e);
  }
}
resolveNonce();

function accept(ev) {
  if (ev.source !== window) return false;
  const origin = window.location?.origin;
  if (origin && origin !== 'null' && ev.origin !== origin) return false;
  const d = ev.data;
  if (!d || d.__ccdl !== 1) return false;
  if (!nonceReady || !nonce || d.__nonce !== nonce) return false;
  const now = Date.now();
  if (now - rate.t > 1000) {
    rate.t = now;
    rate.n = 0;
  }
  if (++rate.n > MAX_MSG_PER_SEC) return false;
  return true;
}

function validUrl(url) {
  return typeof url === 'string' && url.length <= MAX_URL && /^(https?:|blob:)/i.test(url);
}

window.addEventListener(
  'message',
  (ev) => {
    if (!accept(ev)) return;
    const d = ev.data;

    if (d.kind === 'candidate') {
      if (!validUrl(d.url) || seen.has(d.url)) return;
      seen.add(d.url);
      if (seen.size > 500) seen.clear();
      send({
        type: 'report',
        url: d.url,
        mime: typeof d.mime === 'string' ? d.mime.slice(0, 200) : '',
        src: typeof d.src === 'string' ? d.src.slice(0, 20) : 'page',
      });
      return;
    }

    if (d.kind === 'text') {
      if (!validUrl(d.url) || typeof d.text !== 'string' || d.text.length > MAX_TEXT) return;
      send({ type: 'reportText', url: d.url, text: d.text, src: 'page' });
      return;
    }

    if (d.kind === 'mse') {
      send({ type: 'mse' });
    }
  },
  false
);

/* ---------------- 页面内下载：用页面自己的上下文发请求 ---------------- */
// Cloudflare 之类会拦扩展发起的请求，但拦不住页面自己的锚点下载/导航

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'page') return;

  if (msg.type === 'pageDownload') {
    try {
      const a = document.createElement('a');
      a.href = msg.url;
      a.download = msg.filename || '';
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 1000);
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return true;
  }

  // 复测：用页面自己的 <video> 再拉一次这个地址
  // 能播 = 地址有效，问题在"请求特征"；不能播 = 地址已失效/需登录态
  if (msg.type === 'retest') {
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'metadata';
    v.style.cssText = 'position:fixed;left:-9999px;width:1px;height:1px;';
    let done = false;
    const finish = (ok, info) => {
      if (done) return;
      done = true;
      try {
        v.removeAttribute('src');
        v.load();
        v.remove();
      } catch (e) {
        debugWarn('retest:cleanup', e);
      }
      sendResponse({ ok, info });
    };
    v.addEventListener('loadedmetadata', () =>
      finish(true, `可播放，时长 ${Number(v.duration || 0).toFixed(1)}s，${v.videoWidth}x${v.videoHeight}`)
    );
    v.addEventListener('error', () => finish(false, `video 报错 code=${v.error?.code ?? '?'}`));
    document.body.appendChild(v);
    v.src = msg.url;
    setTimeout(() => finish(false, '8 秒内没拿到元数据（地址失效或需登录）'), 8000);
    return true;
  }

  // 页面内抓取：用页面自己的身份 + 浏览器自动带的 Referer 把文件读成 Blob
  // 适用于"只认 Referer、且 CORS 放行本站"的 CDN（微博就是）

  // 轻量探测：只取 1 字节，验证"页面身份能不能拿到这个流"（Referer + CORS 一起验）
  if (msg.type === 'probeCors') {
    (async () => {
      try {
        const res = await fetch(msg.url, {
          headers: { Range: 'bytes=0-0' },
          credentials: 'include',
          cache: 'no-store',
        });
        const ct = (res.headers.get('content-type') || '').split(';')[0].trim();
        const cr = res.headers.get('content-range') || '';
        const m = cr.match(/\/(\d+)$/);
        const total = m ? Number(m[1]) : Number(res.headers.get('content-length') || 0);
        try {
          await res.body?.cancel();
        } catch (e) {
          debugWarn('probeCors:cancel', e);
        }
        sendResponse({
          ok: (res.ok || res.status === 206) && /^(video|audio)\//i.test(ct),
          status: res.status,
          ct,
          total,
        });
      } catch (e) {
        sendResponse({ ok: false, status: 0, ct: '', error: String(e?.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'pageFetch') {
    (async () => {
      let objUrl = null;
      try {
        const res = await fetch(msg.url, {
          credentials: 'include',
          cache: 'no-store',
          referrerPolicy: 'strict-origin-when-cross-origin',
        });
        const ct = (res.headers.get('content-type') || '').split(';')[0].trim();
        if (!res.ok) {
          sendResponse({ ok: false, error: `页面抓取被拒（HTTP ${res.status}，${ct || '无类型'}）` });
          return;
        }
        if (!/^(video|audio)\//i.test(ct)) {
          sendResponse({ ok: false, error: `返回的不是媒体（${ct || '无类型'}）` });
          return;
        }
        const blob = await res.blob();
        if (!blob.size) {
          sendResponse({ ok: false, error: '拿到空文件' });
          return;
        }
        objUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = msg.filename || 'video.mp4';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          a.remove();
          URL.revokeObjectURL(objUrl);
        }, 60000);
        sendResponse({ ok: true, size: blob.size, ct });
      } catch (e) {
        if (objUrl) URL.revokeObjectURL(objUrl);
        sendResponse({ ok: false, error: String(e?.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'pageOpen') {
    try {
      window.open(msg.url, '_blank', 'noopener');
      sendResponse({ ok: true });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
    return true;
  }
});
