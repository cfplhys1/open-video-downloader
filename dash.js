// dash.js — 轻量 MPD 解析（纯函数，无外部依赖）
// 支持静态 VOD：SegmentTemplate（@duration / SegmentTimeline）、SegmentList、无分段单文件（BaseURL）。
// 输出与 HLS 相同的分片结构，复用 offscreen.js 的装配管线。

function xmlUnescape(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 极简 XML 解析为 {name, attrs, text, children} 树（够 MPD 用，不依赖 DOMParser） */
function parseXml(text) {
  const src = String(text || '');
  const root = { name: '#root', attrs: {}, text: '', children: [] };
  const stack = [root];
  const re =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  let last = 0;
  let m;
  const appendText = (s) => {
    const t = s.trim();
    if (t) stack[stack.length - 1].text = (stack[stack.length - 1].text || '') + t;
  };
  while ((m = re.exec(src))) {
    appendText(src.slice(last, m.index));
    last = re.lastIndex;
    if (m[1]) {
      const name = m[1].split(':').pop();
      while (stack.length > 1) {
        const top = stack.pop();
        if (top.name === name) break;
      }
    } else if (m[2]) {
      const attrs = {};
      const are = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let am;
      while ((am = are.exec(m[3] || ''))) {
        attrs[am[1].split(':').pop()] = xmlUnescape(am[2] != null ? am[2] : am[3] || '');
      }
      const node = { name: m[2].split(':').pop(), attrs, text: '', children: [] };
      stack[stack.length - 1].children.push(node);
      if (!m[4]) stack.push(node);
    }
  }
  appendText(src.slice(last));
  return root;
}

function childNodes(node, name) {
  return (node?.children || []).filter((c) => c.name === name);
}

function firstChild(node, name) {
  return childNodes(node, name)[0] || null;
}

/** ISO 8601 时长 → 秒：PT1H2M3.5S / P1DT2H */
function parseIsoDuration(s) {
  if (!s) return null;
  const m = String(s).match(/^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (!m) return null;
  const num = (x) => (x ? Number(x) : 0);
  return num(m[1]) * 31536000 + num(m[2]) * 2592000 + num(m[3]) * 86400 + num(m[4]) * 3600 + num(m[5]) * 60 + num(m[6]);
}

/** "start-end" 形式 range → {length, offset} */
function parseRangeHeader(str) {
  const m = String(str || '').trim().match(/^(\d+)-(\d+)$/);
  if (!m) return null;
  return { offset: Number(m[1]), length: Number(m[2]) - Number(m[1]) + 1 };
}

function joinBase(...parts) {
  let cur = '';
  for (const p of parts) {
    if (!p) continue;
    cur = cur ? resolveUrl(cur, p) : p;
  }
  return cur;
}

function dashFillTemplate(tpl, vars) {
  return String(tpl || '').replace(/\$(\$|[A-Za-z]+)(?:%0(\d+)d)?\$/g, (all, name, width) => {
    if (name === '$') return '$';
    const v = vars[name];
    if (v == null) return all;
    let s = String(v);
    if (name === 'Number' && width) s = s.padStart(Number(width), '0');
    return s;
  });
}

function buildTrackFromRep(rep, adaptSet, period, baseUrl, periodDuration) {
  const attrs = rep.attrs || {};
  const baseOf = (node) => firstChild(node, 'BaseURL')?.text || '';
  const fullBase = joinBase(baseUrl, baseOf(period), baseOf(adaptSet), baseOf(rep));
  const template =
    firstChild(rep, 'SegmentTemplate') ||
    firstChild(adaptSet, 'SegmentTemplate') ||
    firstChild(period, 'SegmentTemplate');
  const segList =
    firstChild(rep, 'SegmentList') ||
    firstChild(adaptSet, 'SegmentList') ||
    firstChild(period, 'SegmentList');
  const repId = attrs.id || '';
  const bandwidth = attrs.bandwidth || adaptSet.attrs?.bandwidth || '0';
  const track = {
    mime: attrs.mimeType || adaptSet.attrs?.mimeType || '',
    codecs: attrs.codecs || adaptSet.attrs?.codecs || '',
    bandwidth: Number(bandwidth) || 0,
    width: Number(attrs.width || adaptSet.attrs?.width || 0) || 0,
    height: Number(attrs.height || adaptSet.attrs?.height || 0) || 0,
    init: null,
    segments: [],
  };

  if (template) {
    const t = template.attrs || {};
    const vars = { RepresentationID: repId, Bandwidth: bandwidth };
    const initTpl = t.initialization;
    if (initTpl) {
      track.init = { url: resolveUrl(fullBase, dashFillTemplate(initTpl, vars)), byterange: null };
    }
    const timescale = Number(t.timescale || 1) || 1;
    const startNumber = t.startNumber != null ? Number(t.startNumber) : 1;
    const pto = t.presentationTimeOffset != null ? Number(t.presentationTimeOffset) : 0;
    const timeline = firstChild(template, 'SegmentTimeline');

    if (timeline) {
      let time = 0;
      let num = startNumber;
      const ss = childNodes(timeline, 'S');
      for (let si = 0; si < ss.length; si++) {
        const s = ss[si].attrs || {};
        if (s.t != null) time = Number(s.t);
        const d = Number(s.d || 0);
        if (!d) continue;
        let repeat = s.r != null ? Number(s.r) : 0;
        if (repeat < 0) {
          const nextT = ss[si + 1]?.attrs?.t != null ? Number(ss[si + 1].attrs.t) : null;
          const remain = nextT != null ? nextT - time : periodDuration ? periodDuration * timescale - (time - pto) : 0;
          repeat = Math.max(0, Math.ceil(remain / d) - 1);
        }
        for (let r = 0; r <= repeat; r++) {
          const v = { ...vars, Number: num, Time: time };
          track.segments.push({
            url: resolveUrl(fullBase, dashFillTemplate(t.media, v)),
            byterange: null,
            init: track.init,
          });
          num++;
          time += d;
        }
      }
    } else if (t.media && t.duration) {
      const durTicks = Number(t.duration);
      if (!durTicks) throw new Error('DASH SegmentTemplate 缺少有效 duration');
      const segSec = durTicks / timescale;
      const count = periodDuration ? Math.ceil(periodDuration / segSec - 1e-6) : 0;
      if (!count) throw new Error('DASH 缺少总时长，无法推算分片数');
      for (let i = 0; i < count; i++) {
        const n = startNumber + i;
        const v = { ...vars, Number: n, Time: pto + i * durTicks };
        track.segments.push({
          url: resolveUrl(fullBase, dashFillTemplate(t.media, v)),
          byterange: null,
          init: track.init,
        });
      }
    }
    return track;
  }

  if (segList) {
    const initNode = firstChild(segList, 'Initialization');
    if (initNode) {
      const src = initNode.attrs?.sourceURL;
      const range = parseRangeHeader(initNode.attrs?.range);
      track.init = { url: src ? resolveUrl(fullBase, src) : fullBase, byterange: range };
    }
    for (const su of childNodes(segList, 'SegmentURL')) {
      const a = su.attrs || {};
      track.segments.push({
        url: a.media ? resolveUrl(fullBase, a.media) : fullBase,
        byterange: parseRangeHeader(a.mediaRange),
        init: track.init,
      });
    }
    return track;
  }

  if (fullBase) {
    track.init = null;
    track.segments.push({ url: fullBase, byterange: null, init: null });
  }
  return track;
}

/**
 * 解析 MPD，挑选最高带宽的视频轨与音频轨
 * @returns {{duration:number|null, video:object|null, audio:object|null}}
 *   track = {mime, codecs, bandwidth, width, height, init, segments:[{url,byterange,init}]}
 */
function parseMpd(xmlText, baseUrl) {
  const tree = parseXml(xmlText);
  const mpd = tree.children.find((c) => c.name === 'MPD') || null;
  if (!mpd) throw new Error('不是有效的 MPD（找不到 <MPD> 根节点）');
  if ((mpd.attrs?.type || 'static').toLowerCase() === 'dynamic') {
    throw new Error('DASH 直播清单（type="dynamic"）暂不支持');
  }
  const mpdDuration = parseIsoDuration(mpd.attrs?.mediaPresentationDuration);
  const period = firstChild(mpd, 'Period');
  if (!period) throw new Error('MPD 中没有 Period');
  const periodDuration = parseIsoDuration(period.attrs?.duration) || mpdDuration;

  const videoTracks = [];
  const audioTracks = [];
  for (const as of childNodes(period, 'AdaptationSet')) {
    for (const rep of childNodes(as, 'Representation')) {
      let track;
      try {
        track = buildTrackFromRep(rep, as, period, baseUrl, periodDuration);
      } catch {
        track = null;
      }
      if (!track || !track.segments.length) continue;
      const kind = String(as.attrs?.contentType || track.mime || '').toLowerCase();
      if (kind.startsWith('video') || /video/i.test(track.mime)) videoTracks.push(track);
      else if (kind.startsWith('audio') || /audio/i.test(track.mime)) audioTracks.push(track);
    }
  }
  const best = (arr) => (arr.length ? arr.reduce((a, b) => (b.bandwidth > a.bandwidth ? b : a)) : null);
  const video = best(videoTracks);
  const audio = best(audioTracks);
  if (!video && !audio) throw new Error('MPD 里没有可下载的视频或音频轨');
  return { duration: periodDuration, video, audio };
}
