// 扩展优化后的静态语法 + 模拟 MV3 运行时冒烟测试
// 运行：node --test tests/extension-smoke.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';

const ROOT = fs.existsSync(path.resolve('open-video-downloader/background.js'))
  ? path.resolve('open-video-downloader')
  : path.resolve('.');
const FILES = ['background.js', 'inject.js', 'bridge.js', 'offscreen.js', 'popup.js', 'm3u8.js', 'dash.js'];

function createMockChrome() {
  const session = new Map();
  const listeners = {
    runtimeMessage: [],
    downloadsChanged: [],
    tabsRemoved: [],
    webRequest: { onBeforeRequest: [], onHeadersReceived: [], onBeforeSendHeaders: [] },
  };
  const dnrRules = new Map();
  const messages = [];
  const downloads = new Map();
  let downloadSeq = 100;

  const chrome = {
    id: 'ccdl-test-extension',
    storage: {
      session: {
        async get(keys) {
          const out = {};
          for (const k of (Array.isArray(keys) ? keys : [keys])) {
            if (session.has(k)) out[k] = session.get(k);
          }
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) session.set(k, v);
        },
        async remove(keys) {
          for (const k of (Array.isArray(keys) ? keys : [keys])) session.delete(k);
        },
      },
    },
    declarativeNetRequest: {
      async updateSessionRules({ removeRuleIds = [], addRules = [] }) {
        for (const id of removeRuleIds) dnrRules.delete(id);
        for (const r of addRules) {
          assert.ok(Number.isInteger(r.id), 'rule id 必须是整数');
          assert.ok(r.id >= 1000, '规则 ID 应落在扩展使用的区间');
          assert.ok(!('tag' in r), 'DNR Rule 不应含 tag（部分 Chrome/Edge 会拒绝）');
          assert.ok(r.condition.urlFilter && !r.condition.urlFilter.endsWith('||'), 'urlFilter 应包含路径');
          dnrRules.set(r.id, r);
        }
      },
      async getSessionRules(opts = {}) {
        if ('filterTags' in opts) throw new Error("Unexpected property: 'filterTags'");
        // 真实 Chromium 返回 Rule[]（不是 { rules }），mock 必须一致才能抓到形态不匹配
        return [...dnrRules.values()];
      },
      async removeSessionRules({ ruleIds = [] }) {
        for (const id of ruleIds) dnrRules.delete(id);
      },
    },
    runtime: {
      id: 'ccdl-test-extension',
      onMessage: { addListener: (fn) => listeners.runtimeMessage.push(fn) },
      async sendMessage(msg) {
        messages.push(msg);
        if (msg?.type === 'getNonce') {
          const got = await chrome.storage.session.get('pageNonce:v1');
          return { ok: true, nonce: got['pageNonce:v1'] || '' };
        }
        if (msg?.target === 'offscreen') {
          for (const fn of listeners.runtimeMessage) {
            if (fn.__context === 'offscreen') fn(msg, {}, () => {});
          }
        }
        return { ok: true };
      },
      getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      lastError: null,
    },
    webRequest: {
      onBeforeRequest: { addListener: (fn) => listeners.webRequest.onBeforeRequest.push(fn) },
      onHeadersReceived: { addListener: (fn) => listeners.webRequest.onHeadersReceived.push(fn) },
      onBeforeSendHeaders: { addListener: (fn) => listeners.webRequest.onBeforeSendHeaders.push(fn) },
    },
    downloads: {
      onChanged: { addListener: (fn) => listeners.downloadsChanged.push(fn) },
      async download({ url, filename }) {
        const id = ++downloadSeq;
        downloads.set(id, { id, url, filename, state: 'in_progress' });
        return id;
      },
      async search({ id }) {
        return downloads.has(id) ? [downloads.get(id)] : [];
      },
      async cancel(id) { downloads.delete(id); },
      async removeFile() {},
      async erase({ id }) { downloads.delete(id); },
    },
    tabs: {
      onRemoved: { addListener: (fn) => listeners.tabsRemoved.push(fn) },
      async query() { return [{ id: 7, url: 'https://example.com/watch', title: '测试视频' }]; },
      async get(id) { return { id, url: 'https://example.com/watch', title: '测试视频' }; },
      async sendMessage() { return { ok: false }; },
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    offscreen: { async createDocument() {} },
  };

  return { chrome, session, listeners, dnrRules, messages, downloads };
}

function createDomMock({ docElements = {} } = {}) {
  const elements = new Map(Object.entries(docElements));
  const winListeners = {};
  const posted = [];
  const doc = {
    documentElement: { innerHTML: '' },
    body: { appendChild() {}, removeChild() {} },
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      style: {},
      classList: { toggle() {} },
      addEventListener() {},
      removeAttribute() {},
      click() {},
      remove() {},
      setAttribute() {},
    }),
    addEventListener() {},
  };
  const win = {
    document: doc,
    location: { href: 'https://example.com/watch', origin: 'https://example.com' },
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn); },
    postMessage(data, targetOrigin) { posted.push({ data, targetOrigin }); },
    setAttribute() {},
  };
  return { doc, win, elements, winListeners, posted };
}

function loadScript(file, sandbox) {
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
}

function loadParsers(sandbox) {
  loadScript('m3u8.js', sandbox);
  loadScript('dash.js', sandbox);
}

// const/let 位于 vm 全局词法环境，不会成为 sandbox 对象属性
function lexical(sandbox, expr) {
  return vm.runInContext(expr, sandbox);
}

function sandboxUrl(revoke = () => {}) {
  const U = class extends URL {};
  U.createObjectURL = () => 'blob:mock';
  U.revokeObjectURL = revoke;
  return U;
}

function markContext(mock, fromIndex, context) {
  for (let i = fromIndex; i < mock.listeners.runtimeMessage.length; i++) {
    mock.listeners.runtimeMessage[i].__context = context;
  }
}

function makeBackground(mock) {
  const before = mock.listeners.runtimeMessage.length;
  const sandbox = {
    chrome: mock.chrome,
    URL,
    URLSearchParams,
    TextDecoder,
    AbortController,
    DOMException,
    Blob: class Blob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
    Uint8Array,
    fetch: async () => ({ ok: false, status: 0 }),
    setTimeout,
    clearTimeout,
    console,
  };
  loadParsers(sandbox);
  loadScript('background.js', sandbox);
  markContext(mock, before, 'background');
  return sandbox;
}

// 模拟 OPFS：内存里存分片，记录写入与删除
function makeOpfsMock() {
  const files = new Map();
  const removed = [];
  const root = {
    async getFileHandle(name) {
      if (!files.has(name)) files.set(name, []);
      const chunks = files.get(name);
      return {
        async createWritable() {
          return {
            async write(buf) {
              const u8 = ArrayBuffer.isView(buf)
                ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
                : Buffer.from(new Uint8Array(buf));
              chunks.push(Buffer.from(u8));
            },
            async close() {},
          };
        },
        async getFile() {
          return new Blob(chunks);
        },
      };
    },
    async removeEntry(name) {
      removed.push(name);
      files.delete(name);
    },
  };
  return { root, files, removed, navigator: { storage: { getDirectory: async () => root } } };
}

function dispatchMessage(mock, context, msg) {
  const fn = mock.listeners.runtimeMessage.find((f) => f.__context === context);
  assert.ok(fn, `未找到 ${context} 的 onMessage 监听器`);
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const ret = fn(msg, { tab: { id: 7 } }, done);
    if (ret !== true) done(ret);
  });
}

test('1. 所有 JS 文件语法检查通过', () => {
  for (const f of FILES) {
    assert.doesNotThrow(() => execFileSync(process.execPath, ['--check', path.join(ROOT, f)]), `${f} 语法错误`);
  }
});

test('2. 五个脚本在模拟运行环境中均能无异常加载', () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  assert.equal(typeof bg.classifyUrl, 'function');
  assert.equal(typeof bg.ruleConditionFor, 'function');

  const { doc: offDoc, win: offWin } = createDomMock();
  const offSandbox = {
    chrome: mock.chrome,
    document: offDoc,
    window: offWin,
    URL: sandboxUrl(), URLSearchParams, TextDecoder, AbortController, DOMException, Uint8Array,
    Blob: class Blob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
    crypto: { subtle: {} },
    fetch: async () => ({ ok: false, status: 0 }),
    setTimeout, clearTimeout, console,
  };
  const offBefore = mock.listeners.runtimeMessage.length;
  loadParsers(offSandbox);
  loadScript('offscreen.js', offSandbox);
  markContext(mock, offBefore, 'offscreen');
  assert.equal(typeof offSandbox.run, 'function');
  assert.equal(typeof offSandbox.runDash, 'function');
  assert.equal(typeof offSandbox.parseMaster, 'function', 'offscreen 应能使用共享解析模块');
  assert.equal(typeof bg.parseMaster, 'function', 'background 应能使用共享解析模块');

  const { doc: injectDoc, win: injectWin } = createDomMock();
  const injectSandbox = {
    document: injectDoc, location: injectWin.location,
    addEventListener() {},
    fetch: async () => ({ ok: true, headers: { get: () => '' }, clone: () => ({ text: async () => '' }) }),
    XMLHttpRequest: function () {},
    HTMLMediaElement: { prototype: {} },
    Element: { prototype: {} },
    MediaSource: { prototype: { addSourceBuffer() {} } },
    performance: { getEntriesByType: () => [] },
    setInterval, clearInterval, console, URL,
  };
  injectSandbox.window = injectSandbox; // 浏览器里 window === globalThis
  loadScript('inject.js', injectSandbox);
  assert.equal(injectSandbox.__ccdlInjected, true);
  assert.equal(typeof injectSandbox.fetch, 'function', 'window.fetch 应被包装');

  const { doc: bridgeDoc, win: bridgeWin } = createDomMock();
  const bridgeSandbox = {
    chrome: mock.chrome, document: bridgeDoc, window: bridgeWin,
    fetch: async () => ({ ok: false }), URL: sandboxUrl(), setTimeout, clearTimeout, console,
  };
  loadScript('bridge.js', bridgeSandbox);
  assert.equal(mock.listeners.runtimeMessage.length, 3, 'background/offscreen/bridge 各注册一个消息监听器');

  const els = new Map([
    ['list', { innerHTML: '', className: '' }],
    ['status', { textContent: '', className: '' }],
    ['diag', { innerHTML: '', style: {} }],
    ['diagBtn', { onclick: null, classList: { toggle() {} } }],
    ['clear', { onclick: null }],
    ['exportBtn', { onclick: null }],
    ['manualBtn', { onclick: null }],
    ['manual', { value: '' }],
  ]);
  const popupSandbox = {
    chrome: mock.chrome,
    document: { ...createDomMock().doc, getElementById: (id) => els.get(id) || null },
    navigator: { clipboard: { writeText: async () => {} } },
    console, URL,
  };
  loadScript('popup.js', popupSandbox);
  assert.equal(typeof popupSandbox.escapeHtml, 'function');
});

test('3. 核心纯函数行为正确', () => {
  const bg = makeBackground(createMockChrome());
  assert.equal(bg.classifyUrl('https://cdn.example.com/index.m3u8?token=1'), 'hls');
  assert.equal(bg.classifyUrl('https://cdn.example.com/manifest.mpd'), 'dash');
  assert.equal(bg.classifyMime('application/vnd.apple.mpegurl; charset=utf-8'), 'hls');
  assert.equal(bg.classifyFile('https://cdn.example.com/a.mp4?sign=x'), 'file');
  assert.equal(bg.dedupeKey('hls', 'https://cdn.example.com/a.m3u8?token=1'),
               'hls|https://cdn.example.com/a.m3u8');
  assert.equal(bg.sanitizeName('  Movie: A/B*C?.mp4  '), 'Movie A B C .mp4');
  assert.equal(bg.buildFilename({ title: '测试视频', url: 'https://cdn.example.com/uuid.mp4' }),
               '测试视频.mp4');
  assert.equal(bg.refererFor('https://site.com/watch/1', 'https://cdn.other.com/v.mp4'),
               'https://site.com/');
  assert.equal(bg.refererFor('https://site.com/watch/1', 'https://site.com/v.mp4'),
               'https://site.com/watch/1');

  const mock = createMockChrome();
  const c1 = makeBackground(mock).ruleConditionFor('https://cdn.example.com/v/abc.m3u8?t=1', 7, ['media']);
  assert.equal(c1.urlFilter, '||cdn.example.com/v/abc.m3u8');
  assert.deepEqual(Array.from(c1.tabIds), [7]);
  assert.deepEqual(c1.resourceTypes, ['media']);
  const c2 = makeBackground(mock).ruleConditionFor('https://cdn.example.com/v/abc.m3u8', -1, ['media']);
  assert.equal(c2.tabIds, undefined, '无有效 tabId 时不应添加 tabIds 条件');
});

test('4. P0-1: DNR 规则 ID 跨 SW 重启递增，启动清理旧规则', async () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  const id1 = await bg.installHeaderRule('https://cdn.example.com/v/1.mp4', 'https://site.com/', 'referer', 7);
  const id2 = await bg.installHeaderRule('https://cdn.example.com/v/2.mp4', 'https://site.com/', 'referer', 7);
  assert.ok(id2 > id1, '同一 SW 内规则 ID 应递增');
  assert.ok(mock.dnrRules.get(id1).id >= 1000);

  // 模拟 SW 重启：重新加载脚本，storage.session 中的 ruleSeq 仍在
  const bg2 = makeBackground(mock);
  const id3 = await bg2.installHeaderRule('https://cdn.example.com/v/3.mp4', 'https://site.com/', 'referer', 7);
  assert.ok(id3 > id2, '重启后规则 ID 不应回退碰撞');
  assert.ok(!mock.dnrRules.has(id1) || mock.dnrRules.get(id1).id >= 1000);

  // 启动清理带 tag 的残留规则
  await bg2.cleanupStaleRules();
  assert.equal(mock.dnrRules.size, 0, '残留的临时 DNR 规则应被清理');
});

test('5. P0-4: 402 被识别为 quota 并立即停止重试', async () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  bg.fetch = async () => new Response('', { status: 402 });
  const info = await bg.probeDownload('https://cdn.example.com/v/1.mp4');
  assert.equal(info.status, 402);
  assert.equal(info.quota, true);
  assert.equal(info.blocked, true);

  const res = await dispatchMessage(mock, 'background', {
    type: 'downloadFile', url: 'https://cdn.example.com/v/1.mp4',
    referer: 'https://site.com/', title: '视频', tabId: 7,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'quota');
  assert.match(res.error, /402/);
  assert.equal(mock.downloads.size, 0, '402 不应触发任何下载尝试');
});

test('6. P0-2: HLS 分片失败时中止其余并发请求', async () => {
  const mock = createMockChrome();
  const signals = [];
  let calls = 0;
  const offDoc = createDomMock().doc;
  const offSandbox = {
    chrome: mock.chrome, document: offDoc,
    URL: sandboxUrl(), URLSearchParams, TextDecoder, AbortController, DOMException, Uint8Array,
    Blob: class Blob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
    crypto: { subtle: {} },
    fetch: async (url, opts) => {
      calls++;
      signals.push(opts?.signal);
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\nseg0.ts\nseg1.ts\n', { status: 200 });
      }
      if (url.endsWith('seg0.ts')) return new Response('x', { status: 404 });
      return new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    },
    setTimeout, clearTimeout, console,
  };
  loadParsers(offSandbox);
  loadScript('offscreen.js', offSandbox);
  await assert.rejects(
    () => offSandbox.run({ url: 'https://cdn.example.com/live.m3u8', ruleId: 1, tabId: 7 }),
    /第 1\/2 片失败/
  );
  assert.ok(signals.every((s) => s?.aborted === true), '失败后所有在途请求的 signal 都应被 abort');
  assert.ok(calls >= 2, '应发起并发分片请求');
});

test('7. P0-3: 下载落地后主动通知释放 Blob（不再等 10 分钟）', async () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  const revoked = [];
  const offSandbox = {
    chrome: mock.chrome,
    document: createDomMock().doc,
    URL: sandboxUrl((u) => revoked.push(u)),
    TextDecoder, AbortController, DOMException, Uint8Array,
    setTimeout, clearTimeout, console,
  };
  const offBefore = mock.listeners.runtimeMessage.length;
  loadParsers(offSandbox);
  loadScript('offscreen.js', offSandbox);
  markContext(mock, offBefore, 'offscreen');

  const r = await dispatchMessage(mock, 'background', {
    type: 'blobDownload', url: 'blob:mock-123', title: '测试视频',
    playlistUrl: 'https://cdn.example.com/l.m3u8', ct: 'video/mp4',
  });
  assert.equal(r.ok, true);
  assert.equal(mock.downloads.get(r.id).filename, '测试视频.mp4');

  for (const fn of mock.listeners.downloadsChanged) {
    fn({ id: r.id, state: { current: 'complete' } });
  }
  await new Promise((r2) => setTimeout(r2, 10));
  assert.deepEqual(revoked, ['blob:mock-123'], '下载完成后应立即释放 Blob');
  assert.ok(mock.messages.some((m) => m.type === 'releaseBlob' && m.url === 'blob:mock-123'));
});

test('8. P1-6: 诊断面板对恶意字符串转义', () => {
  const diag = { innerHTML: '' };
  const els = new Map([
    ['list', { innerHTML: '' }], ['status', { textContent: '' }], ['diag', diag],
    ['diagBtn', { onclick: null, classList: { toggle() {} } }],
    ['clear', { onclick: null }], ['exportBtn', { onclick: null }], ['manualBtn', { onclick: null }], ['manual', { value: '' }],
  ]);
  const mock = createMockChrome();
  const popupSandbox = {
    chrome: mock.chrome,
    document: { ...createDomMock().doc, getElementById: (id) => els.get(id) || null },
    navigator: { clipboard: { writeText: async () => {} } },
    console, URL,
  };
  loadScript('popup.js', popupSandbox);
  popupSandbox.renderDiag([{ type: 'media', ct: 'text/plain', url: 'https://x.com/" onerror="alert(1)' }]);
  assert.ok(!diag.innerHTML.includes('onerror="alert(1)'));
  assert.ok(diag.innerHTML.includes('&quot; onerror=&quot;alert(1)'));
});

test('9. P1-7: nonce 握手，伪造与跨源消息被拒，超速限流', async () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  await bg.ensureReady();
  const res = await dispatchMessage(mock, 'background', { type: 'getNonce' });
  assert.equal(res.ok, true);
  assert.match(res.nonce, /^[0-9a-f]{32}$/);
  assert.equal(mock.session.get('pageNonce:v1'), res.nonce);
  const evil = await lexical(bg, 'handlers').getNonce({}, { id: 'evil-extension' });
  assert.equal(evil.nonce, '', '非本扩展来源拿不到 nonce');

  // 模拟 SW 重启：nonce 应稳定，避免旧页握手失效
  const bg2 = makeBackground(mock);
  await bg2.ensureReady();
  assert.equal((await dispatchMessage(mock, 'background', { type: 'getNonce' })).nonce, res.nonce);

  const { doc: bridgeDoc, win: bridgeWin, winListeners } = createDomMock();
  const bridgeSandbox = {
    chrome: mock.chrome, document: bridgeDoc, window: bridgeWin,
    fetch: async () => ({ ok: false }), URL: sandboxUrl(), setTimeout, clearTimeout, console,
  };
  loadScript('bridge.js', bridgeSandbox);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bridgeWin.__ccdlNonce, res.nonce);
  assert.equal(Object.getOwnPropertyDescriptor(bridgeWin, '__ccdlNonce').enumerable, false);

  const send = (data, origin = 'https://example.com') => {
    for (const fn of winListeners.message) fn({ source: bridgeWin, origin, data });
  };
  const before = mock.messages.length;
  send({ __ccdl: 1, kind: 'candidate', url: 'https://cdn.example.com/no-nonce.m3u8' });
  send({ __ccdl: 1, __nonce: 'deadbeef', kind: 'candidate', url: 'https://cdn.example.com/wrong.m3u8' });
  send({ __ccdl: 1, __nonce: res.nonce, kind: 'candidate', url: 'https://cdn.example.com/cross.m3u8' }, 'https://evil.com');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mock.messages.length, before, '无 nonce / 错 nonce / 跨源消息都不应转发');

  send({ __ccdl: 1, __nonce: res.nonce, kind: 'candidate', url: 'https://cdn.example.com/ok.m3u8' });
  send({ __ccdl: 1, __nonce: res.nonce, kind: 'mse' });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(mock.messages.some((m) => m.type === 'report' && m.url.endsWith('/ok.m3u8')));
  assert.ok(mock.messages.some((m) => m.type === 'mse'), 'mse 上报应被正确转发');
  const n = mock.messages.length;
  send({ __ccdl: 1, __nonce: res.nonce, kind: 'candidate', url: 'https://cdn.example.com/ok.m3u8' });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(mock.messages.length, n, '重复候选应去重');

  for (let i = 0; i < 80; i++) {
    send({ __ccdl: 1, __nonce: res.nonce, kind: 'candidate', url: `https://cdn.example.com/flood${i}.m3u8` });
  }
  const forwarded = mock.messages.filter((m) => m.type === 'report' && m.url.includes('/flood')).length;
  assert.ok(forwarded <= 60, `一秒内转发不应超过 60 条，实际 ${forwarded}`);
});

test('10. P1-7: 主世界 postMessage 带 nonce 且限定同源 targetOrigin', async () => {
  const { doc, win, posted } = createDomMock();
  const sandbox = {
    document: doc, location: win.location,
    addEventListener() {},
    fetch: () => Promise.resolve({
      ok: true,
      url: 'https://cdn.example.com/master.m3u8',
      headers: { get: () => 'application/vnd.apple.mpegurl' },
      clone: () => ({ text: () => Promise.resolve('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nx.m3u8\n') }),
    }),
    XMLHttpRequest: function () {},
    HTMLMediaElement: { prototype: {} },
    Element: { prototype: {} },
    MediaSource: { prototype: { addSourceBuffer() {} } },
    performance: { getEntriesByType: () => [] },
    setInterval, clearInterval, setTimeout, clearTimeout, console, URL,
  };
  sandbox.window = sandbox;
  sandbox.postMessage = win.postMessage;
  sandbox.__ccdlNonce = 'a'.repeat(32);
  loadScript('inject.js', sandbox);
  await sandbox.fetch('https://cdn.example.com/master.m3u8');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(posted.length >= 1, '应发出候选上报');
  assert.equal(posted[0].data.__nonce, 'a'.repeat(32));
  assert.equal(posted[0].targetOrigin, 'https://example.com', 'targetOrigin 应限定同源');
});

test('10b. P1-7: nonce 尚未注入时先排队，握手完成后补发', async () => {
  const { doc, win, posted } = createDomMock();
  const sandbox = {
    document: doc, location: win.location,
    addEventListener() {},
    fetch: () => Promise.resolve({
      ok: true,
      url: 'https://cdn.example.com/late.m3u8',
      headers: { get: () => 'application/vnd.apple.mpegurl' },
      clone: () => ({ text: () => Promise.resolve('#EXTM3U\n') }),
    }),
    XMLHttpRequest: function () {},
    HTMLMediaElement: { prototype: {} },
    Element: { prototype: {} },
    MediaSource: { prototype: { addSourceBuffer() {} } },
    performance: { getEntriesByType: () => [] },
    setInterval, clearInterval, setTimeout, clearTimeout, console, URL,
  };
  sandbox.window = sandbox;
  sandbox.postMessage = win.postMessage;
  loadScript('inject.js', sandbox);
  await sandbox.fetch('https://cdn.example.com/late.m3u8');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(posted.length, 0, '握手完成前不应裸发消息');
  sandbox.__ccdlNonce = 'b'.repeat(32);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(posted.some((p) => p.data.__nonce === 'b'.repeat(32) && p.data.kind === 'candidate'));
});

test('11. P1-7: background 上报 URL 与频率二次校验', async () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  await bg.ensureReady();
  const bad = await dispatchMessage(mock, 'background', { type: 'report', url: 'javascript:alert(1)' });
  assert.equal(bad.dropped, true);
  let last;
  for (let i = 0; i < 70; i++) {
    last = await dispatchMessage(mock, 'background', { type: 'report', url: `https://cdn.example.com/x${i}.m3u8` });
  }
  assert.equal(last.dropped, true, '单标签每秒超过 60 条上报应被丢弃');
});

test('12. P2: 探测额度按时间窗滑动而非永久累加', async () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  let calls = 0;
  bg.fetch = async () => { calls++; return { ok: false, status: 404 }; };
  await bg.ensureReady();
  const probeCount = lexical(bg, 'probeCount');
  probeCount[7] = Array.from({ length: 12 }, () => Date.now() - 61000);
  await bg.queueProbe(7, 'https://cdn.example.com/old.m3u8');
  assert.equal(calls, 1, '超过 60 秒的旧探测记录不应占用当前额度');
  for (let i = 0; i < 11; i++) {
    await bg.queueProbe(7, `https://cdn.example.com/p${i}.m3u8`);
  }
  assert.equal(calls, 12);
  await bg.queueProbe(7, 'https://cdn.example.com/too-many.m3u8');
  assert.equal(calls, 12, '窗口内超过 12 次应停止探测');
  probeCount[7] = probeCount[7].map(() => Date.now() - 61000);
  bg.prune();
  assert.equal(probeCount[7], undefined, 'prune 应回收过期窗口');
});

test('13. P3: 消息分发表与统一错误处理、调试开关', async () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  const handlers = lexical(bg, 'handlers');
  const types = ['getNonce', 'setDebug', 'blobDownload', 'report', 'reportText', 'mse',
    'grabFile', 'retest', 'diagnoseUrl', 'pageFetch', 'pageDownload', 'pageOpen',
    'getStreams', 'getDebug', 'clear', 'download', 'downloadFile', 'progress', 'done', 'error'];
  for (const t of types) assert.equal(typeof handlers[t], 'function', `缺少 handler: ${t}`);
  const res = await dispatchMessage(mock, 'background', { type: 'setDebug', enabled: true });
  assert.equal(res.ok, true);
  assert.equal(res.enabled, true);
  assert.equal(mock.session.get('debugLog:v1'), true);
  handlers.retest = () => { throw new Error('boom'); };
  const errRes = await dispatchMessage(mock, 'background', { type: 'retest' });
  assert.equal(errRes.ok, false);
  assert.match(errRes.error, /boom/);
});

test('14. P3: HLS 与分段抓取共用 deliverBlob', async () => {
  const mock = createMockChrome();
  const revoked = [];
  const offSandbox = {
    chrome: mock.chrome,
    document: createDomMock().doc,
    URL: sandboxUrl((u) => revoked.push(u)), URLSearchParams, TextDecoder, AbortController, DOMException, Uint8Array,
    Blob: class Blob { constructor(parts, opts) { this.parts = parts; this.type = opts?.type; } },
    crypto: { subtle: {} },
    fetch: async (url) => {
      if (url.endsWith('.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\nseg0.ts\n', { status: 200 });
      }
      return new Response('abcd', { status: 200 });
    },
    setTimeout, clearTimeout, console,
  };
  loadParsers(offSandbox);
  loadScript('offscreen.js', offSandbox);
  assert.equal(typeof offSandbox.deliverBlob, 'function');
  await offSandbox.run({ url: 'https://cdn.example.com/live.m3u8', title: '直播', ruleId: 5, tabId: 7 });
  assert.ok(mock.messages.some((m) => m.type === 'blobDownload' && m.title === '直播'));
  assert.ok(mock.messages.some((m) => m.type === 'done' && m.ruleId === 5));
  mock.chrome.runtime.sendMessage = async () => ({ ok: false, error: '拒绝' });
  await assert.rejects(
    () => offSandbox.deliverBlob({ parts: [], type: 'video/mp4', ext: '.mp4', title: 'x' }),
    /拒绝/
  );
  assert.ok(revoked.includes('blob:mock'), '下载启动失败应立即释放 Blob');
});

/* ================= 追加：HLS 正确性 / DASH / OPFS / 体验 ================= */

const FIX_DIR = path.resolve('tests/fixtures');
const fixture = (name) => fs.readFileSync(path.join(FIX_DIR, name), 'utf8');
const plain = (x) => JSON.parse(JSON.stringify(x)); // vm 跨 realm 对象转本地对象再比较
const enc = new TextEncoder();

function makeOffscreenSandbox(mock, { fetchImpl, extras = {} } = {}) {
  const offSandbox = {
    chrome: mock.chrome,
    document: createDomMock().doc,
    window: { __ccdlDebug: false },
    URL: sandboxUrl(),
    URLSearchParams,
    TextDecoder,
    AbortController,
    DOMException,
    Uint8Array,
    Blob: globalThis.Blob,
    crypto: { subtle: webcrypto.subtle },
    fetch: fetchImpl || (async () => ({ ok: false, status: 0 })),
    setTimeout,
    clearTimeout,
    console,
    ...extras,
  };
  loadParsers(offSandbox);
  const before = mock.listeners.runtimeMessage.length;
  loadScript('offscreen.js', offSandbox);
  markContext(mock, before, 'offscreen');
  return offSandbox;
}

function makeCaptureUrl() {
  const blobs = new Map();
  let n = 0;
  const U = class extends URL {};
  U.createObjectURL = (b) => {
    const u = 'blob:cap-' + ++n;
    blobs.set(u, b);
    return u;
  };
  U.revokeObjectURL = () => {};
  return { U, blobs };
}

async function aesEncryptBytes(data, keyBytes, iv) {
  const k = await webcrypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt']);
  const out = await webcrypto.subtle.encrypt({ name: 'AES-CBC', iv }, k, enc.encode(data));
  return new Uint8Array(out);
}

const concatBytes = (arr) => {
  const bufs = arr.map((b) => (b instanceof Uint8Array ? b : new Uint8Array(b)));
  const total = bufs.reduce((s, b) => s + b.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of bufs) {
    out.set(b, off);
    off += b.length;
  }
  return out;
};

test('15. P0: HLS 主清单/媒体清单解析（fixtures）', () => {
  const sb = { URL };
  loadParsers(sb);
  const base = 'https://cdn.example.com/vod/master.m3u8';

  const master = sb.parseMaster(fixture('hls-master.m3u8'), base);
  assert.equal(master.variants.length, 2);
  assert.deepEqual(plain(master.variants.map((v) => v.url)), [
    'https://cdn.example.com/vod/360p/index.m3u8',
    'https://cdn.example.com/vod/1080p/index.m3u8',
  ]);
  const high = master.variants.find((v) => v.bw === 4500000);
  assert.equal(high.width, 1920);
  assert.equal(high.height, 1080);
  assert.equal(high.audioGroup, 'aud');
  assert.equal(master.audio.aud.length, 2);
  assert.equal(master.audio.aud[0].url, 'https://cdn.example.com/vod/audio/zh.m3u8');
  assert.equal(master.audio.aud[0].isDefault, true);
  assert.equal(master.audio.aud[1].isDefault, false);
  assert.equal(sb.pickVariant(fixture('hls-master.m3u8'), base), 'https://cdn.example.com/vod/1080p/index.m3u8');

  const fmp4 = sb.parseMedia(fixture('hls-fmp4.m3u8'), 'https://cdn.example.com/vod/1080p/index.m3u8');
  assert.equal(fmp4.endList, true);
  assert.equal(fmp4.unsupported, null);
  assert.equal(fmp4.segments.length, 2);
  assert.deepEqual(plain(fmp4.segments.map((s) => s.seq)), [5, 6]);
  assert.equal(fmp4.segments[0].init.url, 'https://cdn.example.com/vod/1080p/init.mp4');
  assert.equal(fmp4.segments[0].key.method, 'AES-128');
  assert.equal(fmp4.segments[0].key.uri, 'https://cdn.example.com/vod/1080p/key.bin');
  assert.deepEqual(Array.from(fmp4.segments[0].key.iv), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);

  const kc = sb.parseMedia(fixture('hls-keychange.m3u8'), 'https://cdn.example.com/k/index.m3u8');
  assert.equal(kc.segments.length, 4);
  assert.equal(kc.segments[0].key.uri, 'https://cdn.example.com/k/key1.bin');
  assert.equal(kc.segments[1].key.uri, 'https://cdn.example.com/k/key1.bin');
  assert.equal(kc.segments[2].key.uri, 'https://cdn.example.com/k/key2.bin');
  assert.deepEqual(Array.from(kc.segments[2].key.iv), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x42]);
  assert.equal(kc.segments[3].key, null, 'METHOD=NONE 后分片应为明文');
  assert.equal(kc.segments[0].key !== kc.segments[2].key, true, '每个分片持有自己的 KEY 快照');

  const br = sb.parseMedia(fixture('hls-byterange.m3u8'), 'https://cdn.example.com/b/index.m3u8');
  assert.deepEqual(plain(br.segments.map((s) => s.byterange)), [
    { length: 1000, offset: 721 },
    { length: 1200, offset: 1721 },
    null,
    { length: 500, offset: 0 },
  ]);
  assert.deepEqual(plain(br.segments[0].init), {
    url: 'https://cdn.example.com/b/main.mp4',
    byterange: { length: 721, offset: 0 },
  });
  assert.equal(br.segments[3].init.url, 'https://cdn.example.com/b/main.mp4', 'EXT-X-MAP 对后续分片持续生效');

  const live = sb.parseMedia(fixture('hls-live.m3u8'), 'https://cdn.example.com/live/index.m3u8');
  assert.equal(live.endList, false);
  assert.deepEqual(plain(live.segments.map((s) => s.seq)), [100, 101]);

  const sa = sb.parseMedia(fixture('hls-sample-aes.m3u8'), 'https://cdn.example.com/drm/index.m3u8');
  assert.match(sa.unsupported, /SAMPLE-AES/);
});

test('16. P0: fMP4（EXT-X-MAP）装配 + AES-128 解密 + 分片级 KEY 轮换', async () => {
  const mock = createMockChrome();
  const keyK = new Uint8Array(16).fill(7);
  const ivFmp4 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const seg1 = await aesEncryptBytes('SEG1', keyK, ivFmp4);
  const seg2 = await aesEncryptBytes('SEG2', keyK, ivFmp4);
  const { U, blobs } = makeCaptureUrl();

  const sb = makeOffscreenSandbox(mock, {
    extras: { URL: U },
    fetchImpl: async (url) => {
      if (url.endsWith('index.m3u8')) return new Response(fixture('hls-fmp4.m3u8'), { status: 200 });
      if (url.endsWith('init.mp4')) return new Response('INIT', { status: 200 });
      if (url.endsWith('key.bin')) return new Response(keyK, { status: 200 });
      if (url.endsWith('seg1.m4s')) return new Response(seg1, { status: 200 });
      if (url.endsWith('seg2.m4s')) return new Response(seg2, { status: 200 });
      return new Response('nope', { status: 404 });
    },
  });

  await sb.run({ url: 'https://cdn.example.com/vod/1080p/index.m3u8', title: 'FMP4', ruleId: 2, tabId: 7 });
  const blobMsg = mock.messages.find((m) => m.type === 'blobDownload');
  assert.ok(blobMsg, '应发起 blobDownload');
  assert.equal(blobMsg.ext, '.mp4', '有 EXT-X-MAP 应输出 mp4 而非 ts');
  const blob = blobs.get(blobMsg.url);
  assert.equal(await blob.text(), 'INITSEG1SEG2', '初始化段在前，解密后按序拼接');
  const done = mock.messages.find((m) => m.type === 'done' && m.total === 2);
  assert.ok(done, '应上报完成与分片数');
  assert.ok(!done.note, '完整 ENDLIST 不应带直播快照提示');

  // 分片级 KEY 轮换（key1 → key2 → 明文）
  const mock2 = createMockChrome();
  const k1 = new Uint8Array(16).fill(1);
  const k2 = new Uint8Array(16).fill(2);
  const iv2 = new Uint8Array(16);
  iv2[15] = 0x42;
  const enc0 = await aesEncryptBytes('A0', k1, new Uint8Array(16));
  const enc1 = await aesEncryptBytes('A1', k1, (() => { const v = new Uint8Array(16); v[15] = 1; return v; })());
  const enc2 = await aesEncryptBytes('A2', k2, iv2);
  const cap2 = makeCaptureUrl();
  const sb2 = makeOffscreenSandbox(mock2, {
    extras: { URL: cap2.U },
    fetchImpl: async (url) => {
      if (url.endsWith('index.m3u8')) return new Response(fixture('hls-keychange.m3u8'), { status: 200 });
      if (url.endsWith('key1.bin')) return new Response(k1, { status: 200 });
      if (url.endsWith('key2.bin')) return new Response(k2, { status: 200 });
      if (url.endsWith('seg0.ts')) return new Response(enc0, { status: 200 });
      if (url.endsWith('seg1.ts')) return new Response(enc1, { status: 200 });
      if (url.endsWith('seg2.ts')) return new Response(enc2, { status: 200 });
      if (url.endsWith('seg3.ts')) return new Response('A3', { status: 200 });
      return new Response('nope', { status: 404 });
    },
  });
  await sb2.run({ url: 'https://cdn.example.com/k/index.m3u8', title: 'KEY', ruleId: 3, tabId: 7 });
  const msg2 = mock2.messages.find((m) => m.type === 'blobDownload');
  assert.equal(await cap2.blobs.get(msg2.url).text(), 'A0A1A2A3', '换 KEY 与 METHOD=NONE 都应正确解密');
  assert.equal(msg2.ext, '.ts');
});

test('17. P0: EXT-X-BYTERANGE 带 Range 拉取，隐式 offset 续接正确', async () => {
  const mock = createMockChrome();
  const ranges = [];
  const full = new Uint8Array(4000).fill(65); // 'A'*4000
  const { U } = makeCaptureUrl();
  const sb = makeOffscreenSandbox(mock, {
    extras: { URL: U },
    fetchImpl: async (url, opts = {}) => {
      const range = opts.headers?.Range;
      if (url.endsWith('index.m3u8')) return new Response(fixture('hls-byterange.m3u8'), { status: 200 });
      ranges.push({ path: new URL(url).pathname, range });
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d+)/);
        return new Response(full.slice(Number(m[1]), Number(m[2]) + 1), { status: 206 });
      }
      return new Response('PLAIN', { status: 200 });
    },
  });
  await sb.run({ url: 'https://cdn.example.com/b/index.m3u8', title: 'BR', ruleId: 4, tabId: 7 });
  const mainRanges = ranges.filter((r) => r.path.endsWith('/main.mp4')).map((r) => r.range).sort();
  assert.deepEqual(mainRanges, ['bytes=0-720', 'bytes=1721-2920', 'bytes=721-1720']);
  const segRanges = ranges.filter((r) => r.path.endsWith('/seg.ts')).map((r) => r.range).sort();
  assert.deepEqual(segRanges, ['bytes=0-499', undefined]);
  const done = mock.messages.find((m) => m.type === 'done');
  assert.equal(done.total, 4);
});

test('18. P0: 主清单带独立音轨组时，视频与音频分别交付', async () => {
  const mock = createMockChrome();
  const sb = makeOffscreenSandbox(mock, {
    fetchImpl: async (url) => {
      if (url.endsWith('/vod/master.m3u8')) return new Response(fixture('hls-master.m3u8'), { status: 200 });
      if (url.endsWith('1080p/index.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\nv0.ts\nv1.ts\n#EXT-X-ENDLIST\n', { status: 200 });
      }
      if (url.endsWith('audio/zh.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\na0.aac\n#EXT-X-ENDLIST\n', { status: 200 });
      }
      if (url.endsWith('.ts') || url.endsWith('.aac')) return new Response('data', { status: 200 });
      return new Response('nope', { status: 404 });
    },
  });
  await sb.run({ url: 'https://cdn.example.com/vod/master.m3u8', title: '电影', ruleId: 5, tabId: 7 });
  const downloads = mock.messages.filter((m) => m.type === 'blobDownload');
  assert.equal(downloads.length, 2, '视频 + 独立音轨应各交付一次');
  assert.equal(downloads[0].title, '电影');
  assert.equal(downloads[0].ext, '.ts');
  assert.equal(downloads[1].title, '电影 - 音频');
  assert.equal(downloads[1].ext, '.aac');
  assert.match(downloads[1].playlistUrl || '', /audio\/zh\.m3u8$/);
  const videoDone = mock.messages.find((m) => m.type === 'done' && m.ruleId === 5);
  assert.match(videoDone?.note || '', /独立音轨/);

  // 指定 variantUrl 时按用户选择下载对应码率（含其音轨组）
  const mock2 = createMockChrome();
  const requested = [];
  const sb2 = makeOffscreenSandbox(mock2, {
    fetchImpl: async (url) => {
      requested.push(url);
      if (url.endsWith('/vod/master.m3u8')) return new Response(fixture('hls-master.m3u8'), { status: 200 });
      if (url.endsWith('360p/index.m3u8')) return new Response('#EXTM3U\n#EXT-X-ENDLIST\nv0.ts\n', { status: 200 });
      if (url.endsWith('audio/zh.m3u8')) return new Response('#EXTM3U\nv0.ts\n#EXT-X-ENDLIST\n', { status: 200 });
      if (url.endsWith('.ts')) return new Response('data', { status: 200 });
      return new Response('nope', { status: 404 });
    },
  });
  await sb2.run({
    url: 'https://cdn.example.com/vod/master.m3u8',
    variantUrl: 'https://cdn.example.com/vod/360p/index.m3u8',
    title: '低清',
    ruleId: 6,
    tabId: 7,
  });
  assert.ok(requested.includes('https://cdn.example.com/vod/360p/index.m3u8'), '应使用用户选择的码率');
  assert.ok(!requested.includes('https://cdn.example.com/vod/1080p/index.m3u8'));
});

test('19. P0: DASH MPD 解析（SegmentTemplate / SegmentTimeline / SegmentList）', () => {
  const sb = { URL };
  loadParsers(sb);

  const t1 = sb.parseMpd(fixture('dash-template.mpd'), 'https://cdn.example.com/dash/manifest.mpd');
  assert.equal(t1.duration, 12);
  assert.equal(t1.video.bandwidth, 2000000, '应选最高带宽视频轨');
  assert.equal(t1.video.width, 1280);
  assert.equal(t1.video.segments.length, 3);
  assert.equal(t1.video.init.url, 'https://cdn.example.com/dash/video-v1-init.mp4');
  assert.deepEqual(
    plain(t1.video.segments.map((s) => s.url)),
    [
      'https://cdn.example.com/dash/video-v1-00001.m4s',
      'https://cdn.example.com/dash/video-v1-00002.m4s',
      'https://cdn.example.com/dash/video-v1-00003.m4s',
    ]
  );
  assert.equal(t1.audio.bandwidth, 128000);
  assert.equal(t1.audio.segments.length, 3);

  const t2 = sb.parseMpd(fixture('dash-timeline.mpd'), 'https://cdn.example.com/dash/manifest.mpd');
  assert.deepEqual(
    plain(t2.video.segments.map((s) => s.url)),
    [0, 2000, 4000, 9000].map((t) => `https://cdn.example.com/dash/chunk-v-${t}.m4s`)
  );
  assert.equal(t2.video.init.url, 'https://cdn.example.com/dash/init-v.mp4');
  assert.equal(t2.audio, null);

  const t3 = sb.parseMpd(fixture('dash-list.mpd'), 'https://cdn.example.com/dash/manifest.mpd');
  assert.equal(t3.video, null);
  assert.equal(t3.audio.init.url, 'https://cdn.example.com/dash/a-init.mp4');
  assert.deepEqual(plain(t3.audio.init.byterange), { offset: 0, length: 100 });
  assert.equal(t3.audio.segments.length, 2);
  assert.deepEqual(plain(t3.audio.segments[0].byterange), { offset: 100, length: 500 });
  assert.equal(t3.audio.segments[1].byterange, null);

  assert.throws(() => sb.parseMpd('<MPD type="dynamic"><Period/></MPD>', 'https://x.com/m.mpd'), /直播/);
  assert.throws(() => sb.parseMpd('<html></html>', 'https://x.com/m.mpd'), /不是有效的 MPD/);
});

test('20. P1: DASH 下载交付视频与音轨', async () => {
  const mock = createMockChrome();
  const fetched = [];
  const sb = makeOffscreenSandbox(mock, {
    fetchImpl: async (url, opts = {}) => {
      fetched.push({ url, range: opts.headers?.Range });
      if (url.endsWith('manifest.mpd')) return new Response(fixture('dash-template.mpd'), { status: 200 });
      if (url.endsWith('-init.mp4')) return new Response('INIT', { status: 200 });
      if (url.endsWith('.m4s')) return new Response('SEG', { status: 200 });
      return new Response('nope', { status: 404 });
    },
  });
  await sb.runDash({ url: 'https://cdn.example.com/dash/manifest.mpd', title: 'DASH片', ruleId: 6, tabId: 7 });
  const downloads = mock.messages.filter((m) => m.type === 'blobDownload');
  assert.equal(downloads.length, 2);
  assert.equal(downloads[0].title, 'DASH片');
  assert.equal(downloads[0].ext, '.mp4');
  assert.equal(downloads[1].title, 'DASH片 - 音频');
  assert.equal(downloads[1].ext, '.m4a');
  const vUrls = fetched.filter((f) => f.url.includes('video-v1-')).map((f) => f.url);
  assert.ok(vUrls.includes('https://cdn.example.com/dash/video-v1-init.mp4'));
  assert.equal(vUrls.filter((u) => u.endsWith('.m4s')).length, 3);
  const done = mock.messages.find((m) => m.type === 'done' && m.ruleId === 6);
  assert.match(done?.note || '', /音频轨/);
});

test('21. P1: OPFS 流式写盘并按序装配，下载落地后清理临时文件', async () => {
  const mock = createMockChrome();
  const opfs = makeOpfsMock();
  const { U, blobs } = makeCaptureUrl();
  const sb = makeOffscreenSandbox(mock, {
    extras: { URL: U, navigator: opfs.navigator },
    fetchImpl: async (url) => {
      if (url.endsWith('index.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-ENDLIST\n'.replace('#EXT-X-ENDLIST\n', '') + 's0.ts\ns1.ts\ns2.ts\n#EXT-X-ENDLIST\n', { status: 200 });
      }
      if (url.endsWith('s0.ts')) return new Response('AAA', { status: 200 });
      if (url.endsWith('s1.ts')) return new Response('BBB', { status: 200 });
      if (url.endsWith('s2.ts')) return new Response('CCC', { status: 200 });
      return new Response('nope', { status: 404 });
    },
  });
  await sb.run({ url: 'https://cdn.example.com/o/index.m3u8', title: 'OPFS', ruleId: 7, tabId: 7 });
  assert.equal(opfs.removed.length, 0, '下载落地前不应删除临时文件');
  const msg = mock.messages.find((m) => m.type === 'blobDownload');
  assert.ok(blobs.get(msg.url), '应生成 object URL');
  assert.equal(await blobs.get(msg.url).text(), 'AAABBBCCC', '写入顺序应与分片顺序一致');
  sb.releaseBlob(msg.url);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(opfs.removed.length, 1, '释放后应清理 OPFS 临时文件');
  assert.equal(opfs.files.size, 0);
});

test('22. P2: getVariants 返回按带宽排序的清晰度与默认音轨', async () => {
  const mock = createMockChrome();
  const bg = makeBackground(mock);
  bg.fetch = async (url) => {
    assert.match(url, /master\.m3u8$/);
    return new Response(fixture('hls-master.m3u8'), { status: 200 });
  };
  const res = await dispatchMessage(mock, 'background', {
    type: 'getVariants',
    url: 'https://cdn.example.com/vod/master.m3u8',
  });
  assert.equal(res.ok, true);
  assert.equal(res.master, true);
  assert.equal(res.variants.length, 2);
  assert.equal(res.variants[0].resolution, '1920x1080', '最高码率排在最前');
  assert.equal(res.variants[0].url, 'https://cdn.example.com/vod/1080p/index.m3u8');
  assert.equal(res.variants[0].audioUrl, 'https://cdn.example.com/vod/audio/zh.m3u8');
  assert.equal(res.variants[1].resolution, '640x360');

  const bad = await dispatchMessage(mock, 'background', { type: 'getVariants', url: 'javascript:alert(1)' });
  assert.equal(bad.ok, false);
});

test('23. P2: 完成/失败时发系统通知', async () => {
  const mock = createMockChrome();
  const notes = [];
  mock.chrome.notifications = {
    create: async (opts) => {
      notes.push(opts);
      return 'n1';
    },
  };
  const bg = makeBackground(mock);
  await bg.ensureReady();
  await dispatchMessage(mock, 'background', { type: 'done', tabId: 7, total: 10, note: '视频已保存' });
  await dispatchMessage(mock, 'background', { type: 'error', tabId: 7, error: '分片失败' });
  assert.equal(notes.length, 2);
  assert.equal(notes[0].title, '下载完成');
  assert.equal(notes[0].message, '视频已保存');
  assert.match(notes[0].iconUrl, /icons\/icon128\.png$/);
  assert.equal(notes[1].title, '下载失败');
  assert.equal(notes[1].message, '分片失败');
});

test('24. P3: 主世界 hook 遮蔽 toString 原生特征', () => {
  const { doc, win } = createDomMock();
  const origFetch = async function nativeFetch() {};
  const origOpen = function nativeOpen() {};
  function XHR() {}
  XHR.prototype.open = origOpen;
  XHR.prototype.send = function nativeSend() {};
  const sandbox = {
    document: doc, location: win.location,
    addEventListener() {},
    fetch: origFetch,
    XMLHttpRequest: XHR,
    HTMLMediaElement: { prototype: {} },
    Element: { prototype: { setAttribute: function nativeSetAttribute() {} } },
    MediaSource: { prototype: { addSourceBuffer: function nativeAddSourceBuffer() {} } },
    performance: { getEntriesByType: () => [] },
    setInterval, clearInterval, console, URL,
  };
  sandbox.window = sandbox;
  loadScript('inject.js', sandbox);
  const ts = (fn) => vm.runInContext('Function.prototype.toString', sandbox).call(fn);
  const origTs = vm.runInContext('Function.prototype.toString', sandbox);
  assert.notEqual(sandbox.fetch, origFetch, 'fetch 应被包装');
  assert.equal(ts(sandbox.fetch), ts(origFetch), '包装后的 fetch 应伪装成原函数');
  assert.equal(ts(XHR.prototype.open), ts(origOpen));
  assert.equal(ts(sandbox.Element.prototype.setAttribute).includes('nativeSetAttribute'), true);
  const fpt = vm.runInContext('Function.prototype.toString.toString()', sandbox);
  assert.match(fpt, /\[native code\]/);
});

test('25. P0: 不支持加密（SAMPLE-AES）与直播清单给出明确提示', async () => {
  const mock = createMockChrome();
  const sb = makeOffscreenSandbox(mock, {
    fetchImpl: async (url) => {
      if (url.endsWith('drm.m3u8')) return new Response(fixture('hls-sample-aes.m3u8'), { status: 200 });
      if (url.endsWith('live.m3u8')) return new Response(fixture('hls-live.m3u8'), { status: 200 });
      if (url.endsWith('key.bin')) return new Response(new Uint8Array(16).fill(1), { status: 200 });
      if (url.endsWith('seg.ts')) return new Response('PLAINWIRE', { status: 200 });
      return new Response('nope', { status: 404 });
    },
  });

  await assert.rejects(
    () => sb.run({ url: 'https://cdn.example.com/drm/drm.m3u8', ruleId: 8, tabId: 7 }),
    /SAMPLE-AES/
  );

  // 直播清单：无 ENDLIST → 抓当前快照并在完成提示中说明
  const livePlaylist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:100\nseg.ts\nseg2.ts\n';
  const liveMock = createMockChrome();
  const sb2 = makeOffscreenSandbox(liveMock, {
    fetchImpl: async (url) => {
      if (url.endsWith('live.m3u8')) return new Response(livePlaylist, { status: 200 });
      if (url.endsWith('seg.ts') || url.endsWith('seg2.ts')) return new Response('PLAINWIRE', { status: 200 });
      return new Response('nope', { status: 404 });
    },
  });
  await sb2.run({ url: 'https://cdn.example.com/live/live.m3u8', title: '直播', ruleId: 9, tabId: 7 });
  const liveDone = liveMock.messages.find((m) => m.type === 'done');
  assert.equal(liveDone.total, 2);
  assert.match(liveDone.note || '', /直播快照/);
});
