// inject.js — 页面主世界 hook（v1.3.0，含 toString 遮蔽）
// fetch / XHR / video.src / setAttribute / MSE 探测 / 响应体字节嗅探 / DOM 与 Performance 兜底

(() => {
  if (window.__ccdlInjected) return;
  window.__ccdlInjected = true;

  const sent = new Set();
  const MAX_TEXT = 200 * 1024;
  const MAX_BODY_SNIFF = 40;
  const MAX_DOM_SCAN = 300 * 1024; // 大型 SPA 上别整页 innerHTML 反复扫
  const HANDSHAKE_WAIT_MS = 2000;
  let bodySniff = 0;
  let mseReported = false;

  const RE_URL = /\.(m3u8|mpd)(\?|#|$)/i;
  const RE_NAME = /(playlist|manifest|master|index)\.(json|m3u8|mpd)(\?|#|$)/i;

  // 反检测：让人从外层看 toString() / Function.prototype.toString.call(fn) 仍得到原生函数文本
  // 注：只能抬高检测成本，页面在更底层的手段下仍可能察觉运行时差异
  const nativeToString = Function.prototype.toString;
  const masked = new WeakMap();
  const maskNative = (wrapped, orig) => {
    try {
      if (typeof wrapped === 'function' && typeof orig === 'function') masked.set(wrapped, orig);
    } catch {}
  };
  try {
    const patchedToString = function toString() {
      const orig = masked.get(this);
      return nativeToString.call(orig || this);
    };
    masked.set(patchedToString, nativeToString);
    Function.prototype.toString = patchedToString;
  } catch {}

  function debugWarn(tag, err) {
    if (window.__ccdlDebug) console.warn('[ccdl:' + tag + ']', err);
  }

  function looksLikePlaylistUrl(u) {
    if (!u || typeof u !== 'string') return false;
    return RE_URL.test(u) || RE_NAME.test(u);
  }

  function isPlaylistMime(ct) {
    return !!ct && /(mpegurl|dash\+xml|x-mpegurl)/i.test(ct);
  }

  function readNonce() {
    try {
      return window.__ccdlNonce || document.documentElement?.getAttribute('data-ccdl-nonce') || '';
    } catch {
      return '';
    }
  }

  const pending = [];
  let flushTimer = null;
  function deliver(payload, nonce) {
    const origin = window.location?.origin;
    const targetOrigin = origin && origin !== 'null' ? origin : '*';
    window.postMessage({ __ccdl: 1, __nonce: nonce, ...payload }, targetOrigin);
  }

  function flushPending() {
    const nonce = readNonce();
    if (!nonce) return false;
    while (pending.length) {
      try {
        deliver(pending.shift(), nonce);
      } catch (e) {
        debugWarn('flushPending', e);
      }
    }
    clearInterval(flushTimer);
    flushTimer = null;
    return true;
  }

  // 隔离世界获取 nonce 可能比 MAIN 世界稍晚，缓存短暂等待握手完成再发
  function post(payload) {
    const nonce = readNonce();
    if (nonce) {
      try {
        deliver(payload, nonce);
      } catch (e) {
        debugWarn('post', e);
      }
      return;
    }
    if (pending.length >= 32) pending.shift();
    pending.push(payload);
    if (!flushTimer) {
      flushTimer = setInterval(() => {
        if (!flushPending() && pending.length >= 32) {
          clearInterval(flushTimer);
          flushTimer = null;
          pending.length = 0;
        }
      }, 50);
      setTimeout(() => {
        if (flushTimer) {
          clearInterval(flushTimer);
          flushTimer = null;
          pending.length = 0;
        }
      }, HANDSHAKE_WAIT_MS);
    }
  }

  function report(url, mime, src) {
    if (!url || typeof url !== 'string') return;
    if (!/^(https?|blob):/i.test(url)) return;
    if (sent.has(url)) return;
    sent.add(url);
    post({ kind: 'candidate', url, mime: mime || '', src });
  }

  function reportText(url, text) {
    if (!text || text.length > MAX_TEXT) return;
    post({ kind: 'text', url, text });
  }

  function reportMse() {
    if (mseReported) return;
    mseReported = true;
    post({ kind: 'mse', url: location.href });
  }

  /* ---------------- 字节嗅探：不看 MIME，看内容 ---------------- */

  function classifyBody(text) {
    if (!text) return null;
    const head = text.slice(0, 2048);
    if (head.startsWith('#EXTM3U') || head.includes('#EXT-X-')) return 'hls';
    if (head.includes('<MPD') || /<MPD[\s>]/i.test(head)) return 'dash';
    return null;
  }

  function sniffBody(text, url, src) {
    if (bodySniff >= MAX_BODY_SNIFF) return;
    const kind = classifyBody(text);
    if (!kind) return;
    bodySniff++;
    report(url, kind === 'hls' ? 'application/vnd.apple.mpegurl' : 'application/dash+xml', src);
    if (kind === 'hls') reportText(url, text);
  }

  const STATIC_EXT = /\.(js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|mp4|m4s|ts|aac|mp3)$/i;

  function maybeSniffResponse(res, url) {
    try {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      const len = Number(res.headers.get('content-length') || 0);
      if (len && len > 300 * 1024) return;
      if (STATIC_EXT.test(url.split('?')[0])) return;
      const textish = !ct || /^text\/|json|octet-stream|plain|xml/.test(ct);
      if (!textish) return;
      res
        .clone()
        .text()
        .then((t) => sniffBody(t, url, 'body'))
        .catch((e) => debugWarn('sniffBody', e));
    } catch (e) {
      debugWarn('maybeSniffResponse', e);
    }
  }

  /* ---------------- fetch ---------------- */

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const url =
        typeof input === 'string' ? input : input && input.url ? input.url : '';
      const p = origFetch.apply(this, arguments);
      p.then((res) => {
        try {
          const ct = res.headers.get('content-type') || '';
          const real = res.url || url;
          if (isPlaylistMime(ct) || looksLikePlaylistUrl(real)) {
            report(real, ct, 'fetch');
            res
              .clone()
              .text()
              .then((t) => {
                if (t.trimStart().startsWith('#EXTM3U')) reportText(real, t);
              })
              .catch((e) => debugWarn('fetch:reportText', e));
          } else {
            maybeSniffResponse(res, real); // MIME 说谎时的兜底
          }
        } catch (e) {
          debugWarn('fetch:hook', e);
        }
      }).catch((e) => debugWarn('fetch:orig', e));
      return p;
    };
    maskNative(window.fetch, origFetch);
  }

  /* ---------------- XMLHttpRequest ---------------- */

  const XHR = window.XMLHttpRequest;
  if (XHR) {
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      // 相对地址先绝对化，否则后台 add() 只收 http(s) 会丢弃
      try {
        this.__ccdlUrl = new URL(String(url), location.href).href;
      } catch {
        this.__ccdlUrl = String(url || '');
      }
      return origOpen.apply(this, arguments);
    };
    maskNative(XHR.prototype.open, origOpen);

    XHR.prototype.send = function () {
      try {
        this.addEventListener('load', () => {
          try {
            const ct = this.getResponseHeader('content-type') || '';
            const real = this.responseURL || this.__ccdlUrl || '';
            const isText = this.responseType === '' || this.responseType === 'text';
            if (isPlaylistMime(ct) || looksLikePlaylistUrl(real)) {
              report(real, ct, 'xhr');
              if (isText) {
                const t = this.responseText;
                if (t && t.trimStart().startsWith('#EXTM3U')) reportText(real, t);
              }
              return;
            }
            if (isText && !STATIC_EXT.test(real.split('?')[0])) {
              const t = this.responseText;
              if (t && t.length < 300 * 1024) sniffBody(t, real, 'body');
            }
          } catch {}
        });
      } catch {}
      return origSend.apply(this, arguments);
    };
    maskNative(XHR.prototype.send, origSend);
  }

  /* ---------------- video.src / setAttribute：绕过 fetch 的取流 ---------------- */

  try {
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    if (desc && desc.set) {
      const newGet = function () {
        return desc.get.call(this);
      };
      const newSet = function (v) {
        try {
          if (v && typeof v === 'string') {
            if (/^blob:/i.test(v)) reportMse();
            else report(v, '', 'media');
          }
        } catch {}
        return desc.set.call(this, v);
      };
      maskNative(newGet, desc.get);
      maskNative(newSet, desc.set);
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: newGet,
        set: newSet,
      });
    }

    const origSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        if (
          this instanceof HTMLMediaElement &&
          String(name).toLowerCase() === 'src' &&
          value
        ) {
          if (/^blob:/i.test(value)) reportMse();
          else report(value, '', 'media');
        }
      } catch {}
      return origSetAttribute.apply(this, arguments);
    };
    maskNative(Element.prototype.setAttribute, origSetAttribute);
  } catch {}

  /* ---------------- MSE 探测：说明这是分片流，没有 .m3u8 可取 ---------------- */

  try {
    if (window.MediaSource && MediaSource.prototype.addSourceBuffer) {
      const origAdd = MediaSource.prototype.addSourceBuffer;
      MediaSource.prototype.addSourceBuffer = function () {
        reportMse();
        return origAdd.apply(this, arguments);
      };
      maskNative(MediaSource.prototype.addSourceBuffer, origAdd);
    }
  } catch {}

  /* ---------------- DOM / 性能兜底 ---------------- */

  function scanDom() {
    try {
      const root = document.documentElement;
      if (!root) return;
      const html = (root.innerHTML || '').slice(0, MAX_DOM_SCAN);
      const re = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mpd)(?:\?[^\s"'<>\\]*)?/gi;
      let m;
      let n = 0;
      while ((m = re.exec(html)) && n < 20) {
        report(m[0].replace(/&amp;/g, '&'), '', 'dom');
        n++;
      }
    } catch (e) {
      debugWarn('scanDom', e);
    }
  }

  function scanPerf() {
    try {
      const entries = performance.getEntriesByType('resource');
      // 只看最近 200 条，避免长驻 SPA 每次全量遍历
      for (const e of entries.slice(-200)) {
        if (looksLikePlaylistUrl(e.name)) report(e.name, '', 'perf');
      }
    } catch (e) {
      debugWarn('scanPerf', e);
    }
  }

  document.addEventListener('DOMContentLoaded', scanPerf, { once: true });
  window.addEventListener(
    'load',
    () => {
      scanPerf();
      scanDom();
    },
    { once: true }
  );

  let ticks = 0;
  const timer = setInterval(() => {
    scanPerf();
    if (++ticks >= 5) clearInterval(timer);
  }, 3000);
})();