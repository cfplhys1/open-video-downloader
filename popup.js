// popup.js — v1.3.0：五路嗅探结果 + 清晰度选择 + 诊断面板 + 导出诊断 + 进度恢复

const listEl = document.getElementById('list');
const statusEl = document.getElementById('status');
const diagEl = document.getElementById('diag');
const diagBtn = document.getElementById('diagBtn');
let pageReferer = '';
let pageTitle = '';
let activeTabId = null;

const SRC_LABEL = { net: '网络', page: '页面', body: '内容', probe: '探测' };
const SRC_TIP = {
  net: '网络层：靠响应头 Content-Type 或 .m3u8 后缀识别',
  page: '页面层：从播放器的 fetch/XHR、video.src 里拿到的地址',
  body: '内容层：读取响应体后发现是 #EXTM3U',
  probe: '探测层：后台自己拉前 2KB 判断出来的（MIME 不可信时生效）',
};

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.className = isError ? 'err' : '';
}

function render(streams, mse) {
  if (!streams.length) {
    let hint =
      '<div class="muted">还没嗅到流。<br>1) 先在这个页面播放视频<br>2) 仍为空就刷新页面，让页面层脚本重新接管</div>';
    if (mse) {
      hint +=
        '<div class="note">这页在用 <b>MSE 分片</b>（blob:）播放，没有可下载的 .m3u8 清单。<br>点「诊断」可以看到它实际请求了哪些分片。</div>';
    }
    listEl.innerHTML = hint;
    return;
  }

  listEl.innerHTML = '';
  for (const s of streams) {
    const el = document.createElement('div');
    el.className = 'item';

    const url = document.createElement('div');
    url.className = 'url';
    url.textContent = s.url.replace(/\?.*$/, '').slice(0, 160);
    url.title = s.url;

    const row = document.createElement('div');
    row.className = 'row';

    const tag = document.createElement('span');
    tag.className = 'tag' + (s.type === 'file' ? ' file' : '');
    tag.textContent = s.type === 'hls' ? 'HLS' : s.type === 'dash' ? 'DASH' : '直链';

    const from = document.createElement('span');
    from.className = 'src';
    from.textContent = SRC_LABEL[s.src] || '网络';
    from.title = SRC_TIP[s.src] || '';

    const dl = document.createElement('button');
    dl.className = 'primary';
    dl.textContent = '下载';
    dl.onclick = () => startDownload(s.url, s.type);

    const cp = document.createElement('button');
    cp.textContent = '复制';
    cp.onclick = () =>
      navigator.clipboard.writeText(s.url).then(() => setStatus('已复制'));

    const gb = document.createElement('button');
    gb.textContent = '分段';
    gb.title = '不走浏览器下载，扩展自己按块把文件拉下来';
    gb.onclick = () => {
      setStatus('开始分段抓取…');
      chrome.runtime.sendMessage(
        { type: 'grabFile', url: s.url, title: pageTitle, tabId: activeTabId },
        (r) => {
          if (r && r.ok === false) {
            setStatus('分段抓取启动失败：' + r.error, true);
          } else if (r && r.secApplied === false) {
            setStatus('已开始分段抓取，但浏览器拒绝了 Sec-Fetch 改写——这条 CDN 基本没戏了', true);
          } else {
            setStatus('已开始分段抓取（已伪装成播放器请求）…');
          }
        }
      );
    };

    const rt = document.createElement('button');
    rt.textContent = '复测';
    rt.title = '让页面用 <video> 再拉一次，判断地址是否还有效';
    rt.onclick = () => {
      setStatus('复测中…');
      chrome.runtime.sendMessage({ type: 'retest', tabId: activeTabId, url: s.url }, (r) => {
        if (r?.ok) setStatus('复测通过：' + r.info + '（地址有效，问题在请求特征）');
        else setStatus('复测失败：' + (r?.info || '无响应') + '（地址可能已失效，或需要登录态）', true);
      });
    };

    if (s.type === 'file') row.append(tag, from, dl, gb, cp, rt);
    else row.append(tag, from, dl, cp, rt);
    el.append(url, row);
    listEl.append(el);
  }
}

function baseName(url) {
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean).pop() || 'video.mp4';
    return decodeURIComponent(p);
  } catch {
    return 'video.mp4';
  }
}

// 扩展被 Cloudflare 这类机器人防护挡住时，改用页面自己的身份发请求
function showPageFallback(url, reason, mode = 'both') {
  statusEl.className = 'err';
  statusEl.textContent = reason;
  const box = document.createElement('div');
  box.className = 'row';

  const b1 = document.createElement('button');
  b1.className = 'primary';
  b1.textContent = '页面内抓取';
  b1.title = '让页面自己 fetch，浏览器自带 Referer，CORS 按站点放行';
  b1.onclick = () => {
    setStatus('页面内抓取中…');
    chrome.runtime.sendMessage(
      { type: 'pageFetch', tabId: activeTabId, url, title: pageTitle },
      (r) => {
        if (r?.ok) setStatus(`页面代下成功（${(r.size / 1048576).toFixed(1)} MB），看浏览器下载栏`);
        else setStatus('页面内抓取失败：' + (r?.error || '未知'), true);
      }
    );
  };

  const b2 = document.createElement('button');
  b2.textContent = '新标签打开';
  b2.onclick = () => {
    chrome.runtime.sendMessage({ type: 'pageOpen', tabId: activeTabId, url }, (res) => {
      if (!res?.ok) setStatus('打开失败：' + (res?.error || '未知'), true);
      else setStatus('已打开新标签，能播放就点右下角 ⋮ → 下载');
    });
  };

  if (mode === 'both') box.append(b1, b2);
  else box.append(b2);
  statusEl.after(box);
}

function fmtBw(bw) {
  if (!bw) return '';
  return bw >= 1e6 ? (bw / 1e6).toFixed(1) + ' Mbps' : Math.round(bw / 1000) + ' kbps';
}

function clearQualityBox() {
  const old = document.getElementById('qualityBox');
  if (old) old.remove();
}

function renderQualityChoices(variants, origUrl, kind) {
  clearQualityBox();
  const box = document.createElement('div');
  box.id = 'qualityBox';
  box.className = 'row';
  box.style.flexWrap = 'wrap';
  const label = document.createElement('span');
  label.className = 'src';
  label.textContent = '选择清晰度：';
  box.append(label);
  for (const v of variants) {
    const b = document.createElement('button');
    const res = v.resolution || (v.height ? `${v.width}x${v.height}` : '');
    const bw = fmtBw(v.bw);
    b.textContent = [res, bw].filter(Boolean).join(' · ') || '线路';
    b.onclick = () => {
      clearQualityBox();
      startHlsDownload(v.url, v.audioUrl || '', kind, origUrl);
    };
    box.append(b);
  }
  statusEl.after(box);
}

function startHlsDownload(variantUrl, audioUrl, kind, origUrl) {
  setStatus('开始下载…');
  chrome.runtime.sendMessage(
    {
      type: 'download',
      url: variantUrl || origUrl || '',
      variantUrl: variantUrl || '',
      audioUrl: audioUrl || '',
      kind: kind || 'hls',
      referer: pageReferer,
      title: pageTitle,
      tabId: activeTabId,
    },
    (res) => {
      if (res && res.ok === false) setStatus('启动失败：' + res.error, true);
    }
  );
}

function startDownload(url, type) {
  clearQualityBox();

  // 直链媒体：浏览器原生下载，支持断点与大文件
  if (type === 'file') {
    setStatus('开始下载直链…');
    chrome.runtime.sendMessage(
      { type: 'downloadFile', url, referer: pageReferer, title: pageTitle, tabId: activeTabId },
      (res) => {
        if (res?.ok === false) {
          if (res.code === 'cloudflare' || res.code === 'blocked') {
            // 地址还活着 → 给「新标签打开」在播放页里下；地址已死 → 只提示重播
            if (res.urlAlive === true) showPageFallback(url, res.error, 'openOnly');
            else {
              statusEl.className = 'err';
              statusEl.textContent = res.error;
            }
          } else {
            setStatus('无法下载：' + res.error, true);
          }
          return;
        }
        if (res?.note) setStatus(res.note);
        else {
          const ct = res?.info?.ct ? `（${res.info.ct}）` : '';
          setStatus('已交给浏览器下载' + ct);
        }
      }
    );
    return;
  }

  // DASH：由 offscreen 解析 MPD 并按分片装配
  if (type === 'dash' || /\.mpd(\?|#|$)/i.test(url)) {
    setStatus('开始下载 DASH…');
    chrome.runtime.sendMessage(
      { type: 'download', url, kind: 'dash', referer: pageReferer, title: pageTitle, tabId: activeTabId },
      (res) => {
        if (res && res.ok === false) setStatus('启动失败：' + res.error, true);
      }
    );
    return;
  }

  // HLS：先看是否多码率主清单，多码率让用户选清晰度
  setStatus('读取清晰度列表…');
  chrome.runtime.sendMessage({ type: 'getVariants', url }, (vr) => {
    if (vr?.ok && vr.master && Array.isArray(vr.variants) && vr.variants.length > 1) {
      setStatus('检测到多码率，请选择清晰度');
      renderQualityChoices(vr.variants, url, 'hls');
      return;
    }
    const v = vr?.ok && vr.master && vr.variants?.[0];
    if (v) startHlsDownload(v.url, v.audioUrl || '', 'hls', url);
    else startHlsDownload(url, '', 'hls', url);
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'popup') return;
  if (msg.type === 'progress') {
    const fmt = (n) =>
      n >= 1073741824
        ? (n / 1073741824).toFixed(2) + ' GB'
        : n >= 1048576
          ? (n / 1048576).toFixed(1) + ' MB'
          : Math.round((n || 0) / 1024) + ' KB';
    const pct = msg.total ? Math.round((msg.done / msg.total) * 100) : 0;
    if (msg.mode === 'grab' || (msg.total || 0) > 1048576) {
      setStatus(`分段抓取中 ${fmt(msg.done)} / ${fmt(msg.total)}（${pct}%）`);
    } else {
      setStatus(`下载中 ${msg.done}/${msg.total}（${pct}%）`);
    }
  } else if (msg.type === 'done') {
    setStatus(
      msg.note ||
        (msg.mode === 'grab'
          ? '分段抓取完成，文件已交给浏览器保存'
          : `完成，共 ${msg.total} 个分片，已交给浏览器下载`)
    );
  } else if (msg.type === 'error') {
    setStatus('失败：' + msg.error, true);
  }
});

/* ---------------- 诊断面板 ---------------- */

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderDiag(rows) {
  if (!rows.length) {
    diagEl.innerHTML = '<div class="muted">还没有媒体类请求记录。先播放视频再点开。</div>';
    return;
  }
  // 诊断数据来自 webRequest，不能直接拼进 HTML，先转义
  const html = rows
    .map((r) => {
      const u = String(r.url || '').replace(/^https?:\/\//, '').slice(0, 90);
      const ct = r.ct ? r.ct.split(';')[0] : '—';
      const warn = /text\/plain|octet-stream/i.test(r.ct) ? ' warn' : '';
      return `<div class="drow"><span class="dt">${escapeHtml(r.type)}</span><span class="dct${warn}">${escapeHtml(ct)}</span><span class="du" title="${escapeHtml(r.url)}">${escapeHtml(u)}</span></div>`;
    })
    .join('');
  diagEl.innerHTML = `<div class="dhead">最近媒体请求（type / Content-Type / URL）</div>${html}`;
}

diagBtn.onclick = () => {
  const open = diagEl.style.display !== 'block';
  diagEl.style.display = open ? 'block' : 'none';
  diagBtn.classList.toggle('on', open);
  if (open) {
    chrome.runtime.sendMessage({ type: 'getDebug', tabId: activeTabId }, (res) => {
      renderDiag(res?.rows ?? []);
    });
  }
};


/* ---------------- 进度状态恢复（关面板/切标签不丢） ---------------- */

const JOB_MAX_AGE = 15 * 60 * 1000; // 超过 15 分钟的状态视为过期

function fmtBytes(n) {
  if (!n) return '0';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return Math.round(n / 1024) + ' KB';
}

async function restoreJob(tabId) {
  const key = 'job:' + tabId;
  const got = await chrome.storage.session.get(key).catch(() => ({}));
  const st = got?.[key];
  if (!st) return;
  if (Date.now() - (st.at || 0) > JOB_MAX_AGE) {
    chrome.storage.session.remove(key).catch(() => {});
    return;
  }

  document.getElementById('pickBlock').style.display = 'block';

  if (st.type === 'progress') {
    const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
    if (st.mode === 'grab') {
      setStatus(`上次的分段抓取进行到这里：${fmtBytes(st.done)} / ${fmtBytes(st.total)}（${pct}%）—— 切走面板不会中断，进度会继续更新`);
    } else {
      setStatus(`上次的下载进行到这里：第 ${st.done}/${st.total} 片（${pct}%）—— 切走面板不会中断`);
    }
  } else if (st.type === 'error') {
    setStatus('上次失败：' + st.error, true);
  } else if (st.type === 'done') {
    setStatus(st.note || '上次下载已完成');
  }
}

/* ---------------- 初始化 ---------------- */

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  activeTabId = tab.id;
  pageReferer = tab.url || '';
  // 去掉标题尾部的站点名（"…… – 臻享视听"），只留内容标题
  pageTitle =
    (tab.title || '').replace(/\s*[-–—|｜]\s*[^-–—|｜]{0,22}$/, '').trim() ||
    tab.title ||
    '';

  chrome.runtime.sendMessage({ type: 'getStreams', tabId: tab.id }, (res) => {
    render(res?.streams ?? [], res?.mse);
  });

  restoreJob(tab.id);

  document.getElementById('clear').onclick = () => {
    chrome.runtime.sendMessage({ type: 'clear', tabId: tab.id }, () => {
      render([], false);
      setStatus('已清空');
    });
  };

  document.getElementById('manualBtn').onclick = () => {
    const v = document.getElementById('manual').value.trim();
    if (!v) return;
    startDownload(v, v.includes('.mpd') ? 'dash' : 'hls');
  };

  const exportBtn = document.getElementById('exportBtn');
  if (exportBtn) {
    exportBtn.onclick = () => {
      chrome.runtime.sendMessage({ type: 'getDebug', tabId: activeTabId }, (res) => {
        chrome.runtime.sendMessage({ type: 'getStreams', tabId: activeTabId }, async (sres) => {
          const data = {
            at: new Date().toISOString(),
            tabUrl: pageReferer,
            title: pageTitle,
            streams: sres?.streams ?? [],
            debug: res?.rows ?? [],
          };
          try {
            await navigator.clipboard.writeText(JSON.stringify(data, null, 2));
            setStatus('诊断 JSON 已复制到剪贴板');
          } catch (e) {
            setStatus('复制失败：' + e, true);
          }
        });
      });
    };
  }
})();