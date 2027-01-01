// m3u8.js — HLS 清单解析（纯函数，无副作用）
// 供 offscreen.js / background.js / popup.js 共用；浏览器下为普通全局脚本，测试可在 vm 中直接加载。
// 覆盖：主清单（多码率 + 独立音轨组）、媒体清单（分片级 KEY、EXT-X-MAP 初始化段、EXT-X-BYTERANGE、直播判定）

function parseAttrs(line) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(line))) {
    out[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  return out;
}

function resolveUrl(base, rel) {
  try {
    return new URL(rel, base).href;
  } catch {
    return rel;
  }
}

/** "length@offset" 或 "length"（offset 缺省表示接在同一资源的上一段之后） */
function parseByteRange(str) {
  const s = String(str || '').trim();
  const m = s.match(/^(\d+)(?:@(\d+))?$/);
  if (!m) return null;
  return { length: Number(m[1]), offset: m[2] != null ? Number(m[2]) : null };
}

function hexToBytes(hex) {
  const clean = String(hex || '').length % 2 ? '0' + hex : String(hex || '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

/**
 * 主清单：多码率变体 + 独立音轨组
 * @returns {{variants: Array<{url:string,bw:number,avgBw:number,width:number,height:number,resolution:string,codecs:string,frameRate:number,audioGroup:string}>,
 *            audio: Record<string, Array<{url:string,name:string,lang:string,isDefault:boolean,autoselect:boolean,channels:string}>>}}
 */
function parseMaster(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim());
  const variants = [];
  const audio = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(line.slice(line.indexOf(':') + 1));
      if ((a.TYPE || '').toUpperCase() === 'AUDIO' && a.URI) {
        const g = a['GROUP-ID'] || '';
        (audio[g] = audio[g] || []).push({
          url: resolveUrl(baseUrl, a.URI),
          name: a.NAME || '',
          lang: a.LANGUAGE || '',
          isDefault: (a.DEFAULT || '').toUpperCase() === 'YES',
          autoselect: (a.AUTOSELECT || '').toUpperCase() === 'YES',
          channels: a.CHANNELS || '',
        });
      }
      continue;
    }
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const a = parseAttrs(line.slice(line.indexOf(':') + 1));
    let j = i + 1;
    while (j < lines.length && (lines[j] === '' || lines[j].startsWith('#'))) j++;
    if (!lines[j]) continue;
    const res = String(a.RESOLUTION || '').match(/^(\d+)x(\d+)$/i);
    variants.push({
      url: resolveUrl(baseUrl, lines[j]),
      bw: Number(a.BANDWIDTH || a['AVERAGE-BANDWIDTH'] || 0),
      avgBw: Number(a['AVERAGE-BANDWIDTH'] || 0),
      width: res ? Number(res[1]) : 0,
      height: res ? Number(res[2]) : 0,
      resolution: a.RESOLUTION || '',
      codecs: a.CODECS || '',
      frameRate: Number(a['FRAME-RATE'] || 0),
      audioGroup: a.AUDIO || '',
    });
  }
  return { variants, audio };
}

/** 主清单：挑带宽最高的一路（返回 URL，兼容旧调用） */
function pickVariant(text, baseUrl) {
  const { variants } = parseMaster(text, baseUrl);
  if (!variants.length) return null;
  let best = variants[0];
  for (const v of variants) {
    if (v.bw > best.bw) best = v;
  }
  return best.url;
}

/**
 * 媒体清单：分片列表，每个分片自带当时的 KEY 快照、EXT-X-MAP 初始化段、字节范围
 * @returns {{segments: Array<{url:string,seq:number,key:object|null,init:{url:string,byterange:object|null}|null,byterange:object|null}>,
 *            endList:boolean, unsupported:string|null}}
 */
function parseMedia(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim());
  let mediaSequence = 0;
  let key = null;
  let map = null;
  let pendingRange = null;
  let endList = false;
  let unsupported = null;
  const rangeEnd = new Map(); // 同一 URL 的隐式 offset 续接
  const segments = [];

  for (const line of lines) {
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1]) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(line.slice(line.indexOf(':') + 1));
      const method = String(a.METHOD || '').toUpperCase();
      if (!method || method === 'NONE') {
        key = null;
      } else {
        if (method !== 'AES-128' || (a.KEYFORMAT && a.KEYFORMAT !== 'identity')) {
          if (!unsupported) {
            unsupported = `不支持的加密方式 ${method}${a.KEYFORMAT ? ` (${a.KEYFORMAT})` : ''}`;
          }
        }
        key = {
          method,
          uri: a.URI ? resolveUrl(baseUrl, a.URI) : null,
          iv: a.IV ? hexToBytes(a.IV.replace(/^0x/i, '')) : null,
          keyformat: a.KEYFORMAT || 'identity',
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice(line.indexOf(':') + 1));
      if (a.URI) {
        map = {
          url: resolveUrl(baseUrl, a.URI),
          byterange: a.BYTERANGE ? parseByteRange(a.BYTERANGE) : null,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = parseByteRange(line.slice(line.indexOf(':') + 1));
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }

    if (line.startsWith('#')) continue;

    const url = resolveUrl(baseUrl, line);
    let byterange = pendingRange;
    pendingRange = null;
    if (byterange) {
      if (byterange.offset == null) byterange = { ...byterange, offset: rangeEnd.get(url) || 0 };
      rangeEnd.set(url, byterange.offset + byterange.length);
    }

    segments.push({
      url,
      seq: mediaSequence + segments.length,
      key,
      init: map,
      byterange,
    });
  }

  return { segments, endList, unsupported };
}
