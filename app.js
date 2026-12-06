/**
 * 口袋影之诗 · 卡组编辑器  v3
 *
 * 卡组码算法还原自 app（bundle 内 decryGroupCode / generateGroupCode）：
 *   code = Base64( AES-CBC-Pkcs7( JSON.stringify({
 *            1: 卡池名, 2: 主战者shortId, 3: [基础卡shortId...], 4: [进化卡shortId...]
 *          }), key, iv ) )
 * key/IV 按普通字符串的 UTF-8 字节使用（非 base64 解码），必须用 CryptoJS 复现。
 *
 * v3 变更：新建卡组走「选卡池 → 选主战者 → 组卡」向导；联动主题限定卡盒；卡图走本地代理并带加载诊断。
 */
(function () {
  'use strict';

  const KEY = 'kcrsJtKRaoxBQSaPD1qO/IWKza0AfzLauCv7RgEbPyM=';
  const IV = 'g6rMfAsWbbacxpMyR7wGfA==';
  const VERSION = 'v68';

  // 联动主题 -> 卡盒
  // 注意：主题归属以 cards.json 里预计算好的 card.theme 为准（构建时由 tools/add-theme.mjs 写入）。
  //       只看盒号是不够的 —— PR 卡的 box 是 'PR'，但 PR-430SC 其实是 CP04 的复刻
  //       （官方配表的 card_id_jpn 指向 CP04-048SC）；灰姑娘女孩还有 CSD02a/b/c 三个基本牌组盒。
  //       boxes 字段保留作说明与兜底，判定优先走 card.theme。
  const THEME_POOLS = [
    { id: 'uma', name: '赛马娘', boxes: ['CP01', 'CSD01', 'ECP01'] },
    { id: 'imas', name: '灰姑娘女孩', boxes: ['CP02', 'CSD02a', 'CSD02b', 'CSD02c'] },
    { id: 'pcr', name: '公主连结', boxes: ['CP04'] },
  ];
  /** 卡是否属于某主题：优先用预计算的 theme，缺失时退回按盒号 */
  function cardInTheme(card, themeId) {
    if (!card) return false;
    if (card.theme) return card.theme === themeId;
    const t = THEME_POOLS.find((x) => x.id === themeId);
    return !!t && t.boxes.includes(card.box);
  }
  /** 反查卡所属主题 id（没有则 null） */
  function themeIdOf(card) {
    if (!card) return null;
    if (card.theme) return card.theme;
    const t = THEME_POOLS.find((x) => x.boxes.includes(card.box));
    return t ? t.id : null;
  }

  // 职业 / 主题图标：取自官方包 Resources.assets.game.button.classButtonNN{On,Off}Png
  //   00 中立 · 01 精灵 · 02 皇家护卫 · 03 巫师 · 04 龙族 · 05 梦魇 · 06 主教
  //   07 赛马娘 · 08 灰姑娘女孩 · 09 公主连结
  const POOL_ICON = {
    中立: 0, 精灵: 1, 皇家护卫: 2, 巫师: 3, 龙族: 4, 梦魇: 5, 主教: 6,
    赛马娘: 7, 灰姑娘女孩: 8, 公主连结: 9,
  };
  // 07/08/09 只有 On 图，为统一效果一律用 On 图，未选时靠 CSS 调暗
  const poolIconUrl = (name) => {
    const idx = POOL_ICON[name];
    return idx === undefined ? '' : `icons/classButton${String(idx).padStart(2, '0')}.on.png?v=${VERSION}`;
  };

  // ============================================================ 卡图加载
  // 纯静态方案：浏览器直连网易 CDN 取图，无需后端。
  // CDN 返回的不是图片字节，而是「路径前缀 + base64」文本（如 "152/a/a/iVBORw0KGgo…"），
  // 因此必须在浏览器端剥前缀 → base64 解码 → Blob → 交给 <img>。
  // 解码结果写入 Cache API，二次访问直接命中，不再走网络。
  // 若 CDN 连续失败，自动回退到同源 /img/ 代理（本地开发或自建服务器时可用）。
  const CDN_BASE = 'https://betasystem.gsf.netease.com/';
  // v5：剥离 <c>/a/a/ 末尾 AES 密文段并补齐 JPEG EOI / PNG IEND（移除右下角镜像修补）
  const IMG_CACHE_NAME = 'sve-img-v5';
  const IMG_CONCURRENCY = 6;
  const IMG_MEMORY_LIMIT = 24 * 1024 * 1024;
  const CARD_THUMB_PATH = 'data/card-thumbs/v2/';

  let imgCacheStore = null;       // Cache API 句柄（不可用时为 null）
  let imgCdnFails = 0;            // CDN 连续失败次数，超过阈值改走同源代理
  const imgJobs = new Map();
  const imgBlobs = new Map();
  let imgBlobBytes = 0;
  let imgRunning = 0;
  const imgQueue = [];
  let cardThumbnails;
  let loadedCardThumbnails = null;

  async function loadCardThumbnails() {
    try {
      const options = { cache: 'no-cache' };
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) options.signal = AbortSignal.timeout(2500);
      const response = await fetch(CARD_THUMB_PATH + 'manifest.json', options);
      if (response.ok) {
        const keys = await response.json();
        if (Array.isArray(keys)) {
          loadedCardThumbnails = new Set(keys);
          return loadedCardThumbnails;
        }
      }
    } catch (e) { /* 没有缩略图时按需取原图 */ }
    loadedCardThumbnails = new Set();
    return loadedCardThumbnails;
  }

  async function openImgCache() {
    if (imgCacheStore) return imgCacheStore;
    try {
      // Cache API 只在安全上下文可用（https / localhost / 127.0.0.1）
      if (typeof caches !== 'undefined') imgCacheStore = await caches.open(IMG_CACHE_NAME);
    } catch (e) { imgCacheStore = null; }
    return imgCacheStore;
  }

  /**
   * 解码 GSF 文本资源：<c>/a/a/<明文 base64 主体><c 字符 AES-ECB 密文尾段>。
   * 剥掉末尾密文后再做 base64 解码，避免密文作为图片尾流被解出右下角噪点或触发解码异常。
   */
  function decodeGsfText(txt) {
    let source = txt;
    let strippedTail = false;
    const sep = txt.indexOf('/a/a/');
    if (sep > 0 && sep <= 8) {
      const prefix = txt.slice(0, sep);
      if (/^\d+$/.test(prefix)) {
        const cipherLen = Number(prefix);
        const body = txt.slice(sep + 5);
        if (cipherLen > 0 && body.length > cipherLen) {
          source = body.slice(0, body.length - cipherLen);
          strippedTail = true;
        } else {
          source = body;
        }
      }
    }
    const pngAt = source.indexOf('iVBORw0KGgo');
    const jpgAt = source.indexOf('/9j/');
    let at = -1;
    let mime = 'image/png';
    if (pngAt >= 0 && (jpgAt < 0 || pngAt < jpgAt)) { at = pngAt; mime = 'image/png'; }
    else if (jpgAt >= 0) { at = jpgAt; mime = 'image/jpeg'; }
    if (at < 0) return null;
    try {
      let b64 = source.slice(at).replace(/[^A-Za-z0-9+/=]/g, '');
      if (strippedTail) {
        b64 = b64.replace(/=/g, '');
        b64 = b64.slice(0, b64.length - (b64.length % 4));
      } else {
        if (b64.length % 4 === 1) b64 = b64.slice(0, -1);
        if (b64.length % 4 !== 0) b64 += '='.repeat(4 - (b64.length % 4));
      }
      if (!b64) return null;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      if (bytes[0] === 0xFF && bytes[1] === 0xD8) mime = 'image/jpeg';
      else if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = 'image/png';
      return { bytes, mime };
    } catch (e) { return null; }
  }

  // ============================================================ 图片格式补全
  // 剥离末尾 AES 密文后，JPEG 仅缺少 EOI (FF D9)，PNG 可能缺少最后一个 IDAT 的完整长度/IEND。
  // 这里按真实字节格式补齐结构标记，保证 Chrome / Safari / Firefox 都能作为完整帧即时渲染。
  const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
  const PNG_END = Uint8Array.of(0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82);
  let crcTable = null;

  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
      }
    }
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i += 1) {
      crc = crcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function ensureJpegEoi(bytes) {
    if (bytes.length >= 2 && bytes[bytes.length - 2] === 0xFF && bytes[bytes.length - 1] === 0xD9) {
      return bytes;
    }
    const out = new Uint8Array(bytes.length + 2);
    out.set(bytes, 0);
    out[bytes.length] = 0xFF;
    out[bytes.length + 1] = 0xD9;
    return out;
  }

  function isAsciiAlpha4(bytes, offset) {
    for (let i = 0; i < 4; i += 1) {
      const ch = bytes[offset + i];
      if (!((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122))) return false;
    }
    return true;
  }

  function readUint32BE(bytes, offset) {
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16)
      | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  }

  function writeUint32BE(bytes, offset, value) {
    bytes[offset] = (value >>> 24) & 0xFF;
    bytes[offset + 1] = (value >>> 16) & 0xFF;
    bytes[offset + 2] = (value >>> 8) & 0xFF;
    bytes[offset + 3] = value & 0xFF;
  }

  function concatBytes(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  function normalizePng(bytes) {
    if (bytes.length < PNG_SIGNATURE.length) return { bytes, complete: false };
    for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
      if (bytes[i] !== PNG_SIGNATURE[i]) return { bytes, complete: false };
    }
    let pos = PNG_SIGNATURE.length;
    let hasPixels = false;
    while (pos + 8 <= bytes.length) {
      if (!isAsciiAlpha4(bytes, pos + 4)) break;
      const size = readUint32BE(bytes, pos);
      const end = pos + 12 + size;
      const isIdat = bytes[pos + 4] === 0x49 && bytes[pos + 5] === 0x44
        && bytes[pos + 6] === 0x41 && bytes[pos + 7] === 0x54;
      const isIend = bytes[pos + 4] === 0x49 && bytes[pos + 5] === 0x45
        && bytes[pos + 6] === 0x4E && bytes[pos + 7] === 0x44;
      if (end > bytes.length) {
        if (isIdat) {
          const pixels = bytes.subarray(pos + 8);
          const out = new Uint8Array(pos + 12 + pixels.length + PNG_END.length);
          out.set(bytes.subarray(0, pos), 0);
          writeUint32BE(out, pos, pixels.length);
          out.set(bytes.subarray(pos + 4, pos + 8), pos + 4);
          out.set(pixels, pos + 8);
          const crcVal = crc32(out.subarray(pos + 4, pos + 8 + pixels.length));
          writeUint32BE(out, pos + 8 + pixels.length, crcVal);
          out.set(PNG_END, pos + 12 + pixels.length);
          return { bytes: out, complete: false };
        }
        break;
      }
      if (isIend) return { bytes: bytes.subarray(0, end), complete: true };
      if (isIdat) hasPixels = true;
      pos = end;
    }
    return hasPixels
      ? { bytes: concatBytes(bytes.subarray(0, pos), PNG_END), complete: false }
      : { bytes, complete: false };
  }

  /** 把 blob 载入成可 drawImage 的 <img>；失败返回 null */
  function blobToImg(blob, signal) {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        img.onload = img.onerror = null;
        URL.revokeObjectURL(url);
        resolve(v);
      };
      const cancel = () => { finish(null); img.removeAttribute('src'); };
      const timer = setTimeout(cancel, 8000);
      signal?.addEventListener('abort', cancel, { once: true });
      img.onload = () => finish(img.naturalWidth ? img : null);
      img.onerror = () => finish(null);
      img.decoding = 'async';
      img.src = url;
    });
  }

  async function finalizeCardImage(bytes, mime, signal) {
    const isJpeg = mime === 'image/jpeg' || (bytes[0] === 0xFF && bytes[1] === 0xD8);
    if (isJpeg) {
      return { blob: new Blob([ensureJpegEoi(bytes)], { type: 'image/jpeg' }), cacheable: true };
    }
    const isPng = mime === 'image/png' || (bytes[0] === 0x89 && bytes[1] === 0x50);
    if (!isPng) {
      return { blob: new Blob([bytes], { type: mime }), cacheable: true };
    }
    const { bytes: normalized, complete } = normalizePng(bytes);
    const pngBlob = new Blob([normalized], { type: 'image/png' });
    if (complete) return { blob: pngBlob, cacheable: true };
    if (typeof document === 'undefined' || typeof CanvasRenderingContext2D === 'undefined') {
      return { blob: pngBlob, cacheable: false };
    }
    // 截断的 PNG（末尾可能少最后一行或缺完整 zlib 尾流）：在浏览器里用 <img> 容错解码并重编码为标准 JPEG
    const img = await blobToImg(pngBlob, signal);
    if (!img) return { blob: null, cacheable: false };
    try {
      const cv = document.createElement('canvas');
      cv.width = img.naturalWidth;
      cv.height = img.naturalHeight;
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const out = await new Promise((resolve) => {
        try { cv.toBlob((b) => resolve(b), 'image/jpeg', 0.92); }
        catch (e) { resolve(null); }
      });
      if (out && out.size) return { blob: out, cacheable: true };
      return { blob: pngBlob, cacheable: false };
    } catch (e) {
      return { blob: pngBlob, cacheable: false };
    }
  }

  // 简单的并发闸门，避免 200 张卡同时发请求把连接打满
  function withSlot(fn) {
    return new Promise((resolve) => {
      const run = async () => {
        imgRunning += 1;
        try { resolve(await fn()); } catch (e) { resolve(null); } finally {
          imgRunning -= 1;
          const next = imgQueue.shift();
          if (next) next();
        }
      };
      if (imgRunning < IMG_CONCURRENCY) run();
      else imgQueue.push(run);
    });
  }

  async function readCardImage(key, signal) {
    if (signal.aborted) return null;
    const cache = await openImgCache();
    const reqUrl = CDN_BASE + key;

    // 1) Cache API
    if (cache) {
      try {
        const cached = await cache.match(reqUrl);
        if (cached) return await cached.blob();
      } catch (e) { /* 继续走网络 */ }
    }
    if (signal.aborted) return null;

    // 2) 本地优先从 serve.mjs 取图。GitHub Pages 直接使用 CDN。
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    const hasFallback = !location.hostname.endsWith('.github.io') && imgCdnFails >= 3;
    const useProxy = location.protocol !== 'file:' && (isLocal || hasFallback);
    const src = useProxy ? `/img/${key}` : reqUrl;
    try {
      const r = await fetch(src, { signal });
      if (!r.ok) throw new Error('http ' + r.status);
      const buf = new Uint8Array(await r.arrayBuffer());
      if (signal.aborted) return null;
      let bytes = buf;
      let mime = 'image/jpeg';
      // 同源代理返回的已是解码好的图片；CDN 原始内容是 base64 文本
      if (buf[0] === 0xFF || buf[0] === 0x89) {
        mime = buf[0] === 0x89 ? 'image/png' : 'image/jpeg';
      } else {
        const dec = decodeGsfText(new TextDecoder('ascii').decode(buf));
        if (!dec) throw new Error('decode failed');
        bytes = dec.bytes;
        mime = dec.mime;
      }
      if (!useProxy) imgCdnFails = 0;
      const { blob, cacheable } = await finalizeCardImage(bytes, mime, signal);
      if (signal.aborted || !blob) return null;
      if (cache && cacheable) {
        cache.put(reqUrl, new Response(blob, { headers: { 'content-type': blob.type || mime } })).catch(() => {});
      }
      return blob;
    } catch (e) {
      if (!useProxy && !signal.aborted) imgCdnFails += 1;
      return null;
    }
  }

  function cacheImageBlob(key, blob) {
    if (blob.size > IMG_MEMORY_LIMIT) return;
    imgBlobs.set(key, blob);
    imgBlobBytes += blob.size;
    while (imgBlobBytes > IMG_MEMORY_LIMIT) {
      const oldest = imgBlobs.keys().next().value;
      imgBlobBytes -= imgBlobs.get(oldest).size;
      imgBlobs.delete(oldest);
    }
  }

  function cardImageBlob(md5, ext, signal) {
    if (!md5 || signal?.aborted) return Promise.resolve(null);
    const key = md5 + (ext || '.jpg');
    const cached = imgBlobs.get(key);
    if (cached) {
      imgBlobs.delete(key);
      imgBlobs.set(key, cached);
      return Promise.resolve(cached);
    }
    let job = imgJobs.get(key);
    if (!job) {
      const controller = new AbortController();
      job = { controller, readers: 0, promise: null };
      imgJobs.set(key, job);
      job.promise = withSlot(() => readCardImage(key, controller.signal)).then((blob) => {
        if (imgJobs.get(key) === job) {
          imgJobs.delete(key);
          if (blob) cacheImageBlob(key, blob);
        }
        return blob;
      });
    }
    job.readers += 1;
    return new Promise((resolve) => {
      const finish = (blob) => {
        signal?.removeEventListener('abort', cancel);
        job.readers -= 1;
        resolve(blob);
      };
      const cancel = () => {
        finish(null);
        if (!job.readers && imgJobs.get(key) === job) {
          imgJobs.delete(key);
          job.controller.abort();
        }
      };
      signal?.addEventListener('abort', cancel, { once: true });
      job.promise.then((blob) => {
        if (!signal?.aborted) finish(blob);
      });
    });
  }

  const displayedImageUrls = new Map();
  const originalImageRequests = new WeakMap();
  let imageRemovalObserver;

  function releaseImageUrl(element) {
    const url = displayedImageUrls.get(element);
    if (!url) return;
    displayedImageUrls.delete(element);
    URL.revokeObjectURL(url);
    if (!displayedImageUrls.size) imageRemovalObserver?.disconnect();
  }

  function assignImageUrl(element, blob, useUrl) {
    releaseImageUrl(element);
    if (!imageRemovalObserver && typeof MutationObserver !== 'undefined') {
      imageRemovalObserver = new MutationObserver(() => {
        for (const el of displayedImageUrls.keys()) {
          if (!el.isConnected) releaseImageUrl(el);
        }
      });
    }
    if (!displayedImageUrls.size) imageRemovalObserver?.observe(document.body, { childList: true, subtree: true });
    const url = URL.createObjectURL(blob);
    displayedImageUrls.set(element, url);
    useUrl(url);
  }

  function clearOriginalImage(img) {
    originalImageRequests.delete(img);
    img.removeAttribute('src');
    releaseImageUrl(img);
  }

  async function showOriginalImage(img, md5, ext, { keepCurrent = false, onError = null } = {}) {
    if (keepCurrent) originalImageRequests.delete(img);
    else clearOriginalImage(img);
    const request = {};
    originalImageRequests.set(img, request);
    const blob = await cardImageBlob(md5, ext);
    if (originalImageRequests.get(img) !== request || !img.isConnected) return true;
    originalImageRequests.delete(img);
    if (!blob) return false;
    if (onError) img.onerror = onError;
    assignImageUrl(img, blob, (url) => { img.src = url; });
    return true;
  }

  /** 把图片挂到 <img> 上（懒加载：进入视口才开始取图） */
  function attachCardImage(img, md5, ext, onFail) {
    const load = async () => {
      if (!await showOriginalImage(img, md5, ext)) onFail?.();
    };
    if (typeof IntersectionObserver === 'undefined') { load(); return; }
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) { io.disconnect(); load(); return; }
      }
    }, { rootMargin: '300px' });
    io.observe(img);
  }

  // 基础卡组 40~50 张；进化卡组 0~10 张；同名卡（两个分区合计）最多 3 张
  const LIMIT = { basicMin: 40, basicMax: 50, evoMin: 0, evoMax: 10, per: 3 };

  // ------------------------------------------------------------ 设备判定
  // 触摸设备没有右键，卡片点击改为弹出「数量选择层」；
  // 窄屏（手机/平板竖屏）把左右两栏改成覆盖式抽屉。
  const IS_TOUCH = (typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches)
    || ('ontouchstart' in window && navigator.maxTouchPoints > 0);

  // 费用档位（筛选与费用曲线共用）：1- 表示 1 费及以下，8+ 表示 8 费及以上
  const COST_LABELS = ['1-', '2', '3', '4', '5', '6', '7', '8+'];
  function costBucket(raw) {
    const v = typeof raw === 'number' ? raw : 0;
    if (v <= 1) return COST_LABELS[0];
    if (v >= 8) return COST_LABELS[COST_LABELS.length - 1];
    return COST_LABELS[v - 1];
  }

  const LS_DECKS = 'sve-editor-decks';
  const LS_CUR = 'sve-editor-current';

  const $ = (id) => document.getElementById(id);
  const state = {
    all: [], bySid: new Map(), byId: new Map(),
    cls: [], types: [], rares: [], troops: [], boxes: [],
    clsOptions: [], clsExclusive: false,
    filter: { text: '', costs: new Set(), types: new Set(), troops: new Set(), rares: new Set(), boxes: new Set(), classes: new Set(), troopText: '' },
    side: 'basic',
    deck: null, decks: [],
    wizard: { poolId: null, masterSid: null, mode: 'new' },
  };

  // ------------------------------------------------------------ 卡组码
  function encryptDeckCode(obj) {
    return CryptoJS.AES.encrypt(JSON.stringify(obj), CryptoJS.enc.Utf8.parse(KEY), {
      iv: CryptoJS.enc.Utf8.parse(IV), mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7,
    }).toString();
  }
  function decryptDeckCode(code) {
    const norm = CryptoJS.enc.Base64.stringify(CryptoJS.enc.Base64.parse(String(code).trim()));
    const plain = CryptoJS.AES.decrypt(norm, CryptoJS.enc.Utf8.parse(KEY), {
      iv: CryptoJS.enc.Utf8.parse(IV), mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7,
    }).toString(CryptoJS.enc.Utf8);
    if (!plain) throw new Error('解密结果为空（卡组码不正确？）');
    return JSON.parse(plain);
  }

  // ------------------------------------------------------------ 卡池
  function listPools() {
    // 只统计「真正能组进卡组」的卡：基础卡组 + 进化卡组（排除 token / 主战者）
    const stat = (cards) => {
      const bt = cards.filter((c) => sideOf(c) === 'basic');
      const et = cards.filter((c) => sideOf(c) === 'evo');
      return {
        total: bt.length + et.length,
        usable: bt.filter((c) => c.sid).length,
        usableEvo: et.filter((c) => c.sid).length,
        usableAll: bt.filter((c) => c.sid).length + et.filter((c) => c.sid).length,
      };
    };
    const pools = [];
    for (const t of THEME_POOLS) {
      const cards = state.all.filter((c) => cardInTheme(c, t.id));
      pools.push(Object.assign({
        id: 'theme:' + t.id, kind: 'theme', name: t.name,
        sub: t.boxes.join(' / '), cards,
      }, stat(cards)));
    }
    // 职业卡池只按真正的职业生成，中立不作为卡池
    for (const cl of state.cls.filter((c) => c !== '中立')) {
      // 职业卡池 = 该职业 + 中立
      const cards = state.all.filter((c) => c.cls === cl || c.cls === '中立');
      pools.push(Object.assign({
        id: 'cls:' + cl, kind: 'class', name: cl, sub: `${cl} + 中立`, cards,
      }, stat(cards)));
    }
    return pools;
  }

  let POOLS = [];
  function getPool(poolId) { return POOLS.find((p) => p.id === poolId) || null; }
  function poolMatch(poolId, card) {
    const p = getPool(poolId);
    if (!p) return true;
    if (p.kind === 'theme') return cardInTheme(card, poolId.slice('theme:'.length));
    const cl = poolId.slice(4);
    return card.cls === cl || card.cls === '中立';
  }
  function poolDisplayName(poolId) {
    const p = getPool(poolId);
    return p ? p.name : (poolId || '—');
  }
  // 卡组码字段1 = 卡池名（app 侧使用的名字）
  function poolCodeName(poolId) {
    const p = getPool(poolId);
    if (!p) return poolId;
    return p.kind === 'theme' ? p.name : p.name;   // 职业卡池直接用职业名（已用「精灵」验证）
  }

  // ------------------------------------------------------------ 工具
  function toast(msg, ms) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), ms || 1800);
  }

  // ------------------------------------------------------------ 视图切换
  function showView(name) {
    $('viewHome').classList.toggle('hidden', name !== 'home');
    $('viewEditor').classList.toggle('hidden', name !== 'editor');
    try { localStorage.setItem('sve-view', name); } catch (e) { /* ignore */ }
    if (name === 'home') {
      closeQtyCard();
      clearGridRows();
      updateHome();
    } else {
      scheduleGridWindow(true);
    }
  }
  function updateHome() {
    // 计数与「我的卡组」列表保持一致：所有有内容的卡组
    const mine = state.decks.filter((d) => d && d.id && isDraft(d));
    $('homeDeckCount').textContent = mine.length;
    const d = state.deck;
    const draft = isDraft(d);
    const n = d ? deckCounts(d) : { total: 0 };
    $('homeDeckInfo').textContent = draft
      ? `（编辑中：${d.name} · ${poolDisplayName(d.poolId)} · 基础 ${n.basic} · 进化 ${n.evo}`
        + (d.masterSid ? '' : ' · 未选主战者') + '）'
      : '（暂无编辑中的卡组）';
    // 没有内容时禁用「继续组卡」
    const btn = $('btnResume');
    btn.disabled = !draft;
    btn.title = draft ? `继续编辑「${d.name}」（基础 ${n.basic} · 进化 ${n.evo}）` : '当前没有编辑中的卡组';
    // 没有保存过的卡组时禁用「我的卡组」
    const my = $('btnMyDecks');
    my.disabled = mine.length === 0;
    my.title = mine.length ? `查看我的 ${mine.length} 副卡组` : '还没有保存过卡组';
  }
  // 诊断信息已移除（原先在页面角落显示版本/图片计数/元素尺寸）
  function updateDiag() { /* no-op：保留调用点以降低改动风险 */ }
  // mode: 'input' 可编辑输入框 / 'code' 只读显示（自动全选）/ 'plain' 纯确认框
  function modal(title, desc, text, mode) {
    $('modalTitle').textContent = title;
    $('modalDesc').textContent = desc || '';
    const ta = $('modalText');
    ta.value = text || '';
    const show = mode !== 'plain';
    ta.classList.toggle('hidden', !show);
    ta.readOnly = mode !== 'input';
    // 只读展示时也允许选中复制，因此仍然聚焦并全选
    if (show) { ta.focus(); ta.select(); }
    $('modal').classList.remove('hidden');
  }
  function closeModal() { $('modal').classList.add('hidden'); }
  function newDeck(poolId) {
    return {
      id: 'd' + Date.now().toString(36), name: '新卡组',
      poolId: poolId || 'theme:pcr', masterSid: null,
      basic: {}, evo: {}, saved: false,
    };
  }
  function deckCounts(deck) {
    const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
    const basic = sum(deck.basic), evo = sum(deck.evo);
    return { basic, evo, total: basic + evo };
  }

  // ------------------------------------------------------------ 持久化
  // 两个判据，用途不同：
  //   isDraft —— 有内容（≥1 张）：算「编辑中的卡组」，自动保存、下次可继续、列表里可见
  //   isLegal —— 张数达标且已选主战者：才允许导出卡组码
  function isDraft(d) { return !!d && deckCounts(d).total > 0; }
  function isLegal(d) {
    if (!d || !d.masterSid) return false;
    const n = deckCounts(d);
    return n.basic >= LIMIT.basicMin && n.basic <= LIMIT.basicMax
      && n.evo >= LIMIT.evoMin && n.evo <= LIMIT.evoMax;
  }

  function loadStore() {
    try { state.decks = JSON.parse(localStorage.getItem(LS_DECKS) || '[]'); } catch { state.decks = []; }
    state.decks = state.decks.filter((d) => d && d.id);
    // 丢弃历史遗留的空卡组（只保留一份空卡组作为新建容器）
    if (!state.decks.length) state.decks = [newDeck()];
    const cur = localStorage.getItem(LS_CUR);
    const found = state.decks.find((d) => d.id === cur);
    // 上次编辑的卡组若为 0 张，不加载它
    state.deck = (found && isDraft(found)) ? found : (state.decks.find(isDraft) || state.decks[0]);
    state.hasDraft = isDraft(state.deck);
  }
  function saveStore() {
    localStorage.setItem(LS_DECKS, JSON.stringify(state.decks));
    // 只有真正有内容的卡组才记为「上次编辑」
    if (isDraft(state.deck)) localStorage.setItem(LS_CUR, state.deck.id);
    else localStorage.removeItem(LS_CUR);
    state.hasDraft = isDraft(state.deck);
  }

  // ------------------------------------------------------------ 备份：导出 / 导入
  // 卡组只存在浏览器 localStorage 里（按域名隔离），清站点数据或换设备就没了。
  // 这里提供全量 JSON 备份：导出下载一个文件，导入按「合并」处理（只增不减）。
  const BACKUP_VERSION = 1;

  /** 申请持久化存储，降低被浏览器自动清理的概率（不支持时静默跳过） */
  async function requestPersistentStorage() {
    try {
      if (!navigator.storage || !navigator.storage.persist) return;
      if (await navigator.storage.persisted()) return;   // 已经是持久化的
      const ok = await navigator.storage.persist();
      console.log(`[SVE ${VERSION}] 持久化存储: ${ok ? '已授予' : '未授予（数据仍可用，但可能被自动清理）'}`);
    } catch (e) { /* 忽略 */ }
  }

  /** 卡组内容指纹：用于判断「这是同一副卡组」，避免重复导入造成无限副本 */
  function deckSig(d) {
    const flat = (o) => Object.entries(o || {})
      .map(([k, v]) => [Number(k), v])
      .sort((a, b) => a[0] - b[0]);
    return JSON.stringify([d.poolId, Number(d.masterSid) || null, flat(d.basic), flat(d.evo)]);
  }

  function exportBackup() {
    const decks = state.decks.filter((d) => d && d.id);
    if (!decks.length) { toast('还没有可导出的卡组'); return; }
    const payload = {
      app: 'sve-deckeditor',
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      count: decks.length,
      decks,
    };
    const blob = new Blob([JSON.stringify(payload, null, 1)], { type: 'application/json' });
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
      + `-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `sve-decks-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast(`已导出 ${decks.length} 副卡组`);
  }

  /** 规范化导入的一条卡组：只保留已知字段，防止脏数据写坏 store */
  function sanitizeDeck(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const numMap = (o) => {
      const out = {};
      if (o && typeof o === 'object') {
        for (const [k, v] of Object.entries(o)) {
          const sid = Number(k);
          const n = Math.max(0, Math.min(LIMIT.per, Math.floor(Number(v) || 0)));
          if (Number.isFinite(sid) && sid > 0 && n > 0) out[sid] = n;
        }
      }
      return out;
    };
    const basic = numMap(raw.basic);
    const evo = numMap(raw.evo);
    if (!Object.keys(basic).length && !Object.keys(evo).length) return null;  // 空卡组不导
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : (`d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`),
      name: String(raw.name || '未命名').slice(0, 20),
      poolId: getPool(raw.poolId) ? raw.poolId : (state.decks[0] ? state.decks[0].poolId : 'theme:pcr'),
      masterSid: raw.masterSid ? Number(raw.masterSid) : null,
      basic,
      evo,
      saved: !!raw.saved,
    };
  }

  /** 合并导入：同内容跳过，同 id 不同内容另存为副本 */
  function mergeBackup(list) {
    const sigs = new Set(state.decks.filter((d) => d && d.id).map(deckSig));
    const ids = new Set(state.decks.filter((d) => d && d.id).map((d) => d.id));
    let added = 0; let skipped = 0; let copied = 0;
    for (const raw of list) {
      const d = sanitizeDeck(raw);
      if (!d) { skipped += 1; continue; }
      const sig = deckSig(d);
      if (sigs.has(sig)) { skipped += 1; continue; }     // 已有同一副，跳过
      if (ids.has(d.id)) {                               // id 撞了但内容不同 -> 另存为副本
        d.id = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        d.name = `${d.name}（导入）`.slice(0, 20);
        copied += 1;
      }
      state.decks.push(d);
      sigs.add(sig);
      ids.add(d.id);
      added += 1;
    }
    if (added) {
      // 当前没有正在编辑的卡组时，把导入进来的第一副设为当前
      if (!isDraft(state.deck)) {
        const first = state.decks.find((d) => d && d.id && isDraft(d));
        if (first) state.deck = first;
      }
      saveStore();
      renderAll();
    }
    return { added, skipped, copied };
  }

  async function importBackup(file) {
    let text;
    try { text = await file.text(); } catch (e) { toast('读取文件失败'); return; }
    let data;
    try { data = JSON.parse(text); } catch (e) { toast('不是合法的 JSON 文件'); return; }

    const list = Array.isArray(data) ? data
      : (data && Array.isArray(data.decks) ? data.decks : null);
    if (!list) { toast('备份格式不对（缺少 decks 数组）'); return; }
    if (!list.length) { toast('备份里没有卡组'); return; }

    const r = mergeBackup(list);
    if (r.added) {
      toast(`导入完成：新增 ${r.added} 副`
        + (r.copied ? `（${r.copied} 副重名已另存为副本）` : '')
        + (r.skipped ? `，跳过 ${r.skipped} 副已有/无效` : ''), 3600);
    } else {
      toast(`没有新增：${r.skipped} 副都已存在或无效`, 3000);
    }
    renderMyDecks();
  }

  // ------------------------------------------------------------ 卡牌归类
  // 规则以官方真实卡组码为准（已用 3 个真实卡组验证）：
  //   基础卡组 = type ∈ {随从, 护符, 法术} 且 非进化
  //   进化卡组 = is_evolve == '进化'（「萝卜」=胡萝卜 这类进化法术也在此列）
  //   主战者 / token / 装备 / 进化点 一律不参与组卡
  function sideOf(c) {
    // token 的可靠标记是 category_2 = '衍生物'：
    // 不少 token（BP09-T03SC 妖精、PR-165SC 妖精…）的 card_mode 是"基础"甚至为空，
    // 只按 mode 判会漏掉；进化卡的 category_2 是"进化"，不受影响。
    if (c.type2 === '衍生物') return null;
    if (c.evo === '进化') return 'evo';
    if (c.mode === '主战者' || c.type === '主战者') return null;
    if (c.mode === '衍生物') return null;
    if (c.type === '进化点' || c.type === '装备') return null;
    if (c.type === '随从' || c.type === '法术' || c.type === '护符') return 'basic';
    return null;
  }
  function cardKind(c) {
    const s = sideOf(c);
    if (s === 'evo') return 'evocard';
    if (s === 'basic') return 'basic';
    if (c.type2 === '衍生物' || c.mode === '衍生物') return 'token';
    if (c.mode === '主战者' || c.type === '主战者') return 'master';
    if (c.type === '进化点') return 'evopoint';
    return 'other';
  }
  const KIND_LABEL = { basic: '随从/法术/护符', evocard: '进化卡', token: 'token', master: '主战者', evopoint: '进化点' };
  // 兵种（type 列 / category_3）：多兵种用 ・ 分隔，例如「精灵族·公主」。
  // 注意排除「公主连结·〈吉奥·矶汉拿〉」这类势力/地名的尖括号片段（不是兵种）。
  function troopList(c) {
    return String(c.type3 == null ? '' : c.type3)
      .split(/[・·、,，/]/)
      .map((s) => s.trim())
      .filter((s) => s && s !== 'nan' && !/[〈〉<>]/.test(s));
  }

  // ------------------------------------------------------------ 渲染：卡池
  function inDeckCount(sid) { return (state.deck.basic[sid] || 0) + (state.deck.evo[sid] || 0); }
  function sideCount(sid, side) { return state.deck[side][sid] || 0; }
  // 同名卡计数：不同卡号但卡名相同的算同一张，跨基础/进化两个分区合计
  function sameNameCount(name) {
    if (!name) return 0;
    let n = 0;
    for (const side of ['basic', 'evo']) {
      for (const [sid, cnt] of Object.entries(state.deck[side])) {
        const cc = state.bySid.get(Number(sid));
        if (cc && cc.name === name) n += cnt;
      }
    }
    return n;
  }

  function filteredCards() {
    const f = state.filter;
    const txt = f.text.trim().toLowerCase();
    const side = state.side;                       // basic | evo
    return state.all.filter((c) => {
      if (sideOf(c) !== side) return false;        // 分类过滤：基础卡组 / 进化卡组
      if (!poolMatch(state.deck.poolId, c)) return false;
      if (f.costs.size && !f.costs.has(costBucket(c.cost))) return false;
      if (f.types.size && !f.types.has(c.type)) return false;
      if (f.rares.size && !f.rares.has(c.rare)) return false;
      if (f.boxes.size && !f.boxes.has(c.box)) return false;
      if (f.classes.size && !f.classes.has(c.cls)) return false;
      if (f.troops.size && !troopList(c).some((t) => f.troops.has(t))) return false;
      if (txt) {
        const hay = `${c.name || ''} ${c.id} ${c.no || ''}`;
        if (!hay.toLowerCase().includes(txt)) return false;
      }
      return true;
    });
  }

  // 卡图缺失时的占位：显示卡名 + 一行小字说明，比只显示卡号有用
  function makeNoImg(text, sub) {
    const d = document.createElement('div');
    d.className = 'noimg';
    const n = document.createElement('span');
    n.className = 'ni-name';
    n.textContent = text;
    d.appendChild(n);
    const s = document.createElement('span');
    s.className = 'ni-sub';
    s.textContent = sub || '暂无卡图';
    d.appendChild(s);
    return d;
  }

  // ------------------------------------------------------------ 长按放大卡图
  function showZoom(c) {
    const img = $('zoomImg');
    img.onerror = null;
    clearOriginalImage(img);
    if (c.md5) {
      const key = c.md5 + (c.imgExt || '.jpg');
      const thumbUrl = loadedCardThumbnails?.has(key) ? CARD_THUMB_PATH + key + '.webp' : '';
      const fallbackToThumb = () => {
        img.onerror = null;
        releaseImageUrl(img);
        if (thumbUrl) img.src = thumbUrl;
        else img.removeAttribute('src');
      };
      if (imgBlobs.has(key)) {
        showOriginalImage(img, c.md5, c.imgExt, { onError: fallbackToThumb });
      } else {
        if (thumbUrl) img.src = thumbUrl;
        showOriginalImage(img, c.md5, c.imgExt, {
          keepCurrent: Boolean(thumbUrl),
          onError: fallbackToThumb,
        });
      }
    }
    const troops = troopList(c);
    $('zoomInfo').innerHTML = `<b>${c.name || c.id}</b>　${c.id}<br>`
      + `费用 ${c.cost ?? '-'} · ${c.cls || '-'} · ${c.rare || '-'}`
      + (troops.length ? ` · ${troops.join('・')}` : '')
      + (c.skillText ? `<div class="zoom-skill">${c.skillText}</div>` : '<div class="t-none">（暂无效果文本）</div>')
      + '<div class="zoom-close">点击任意处关闭</div>';
    $('zoom').classList.remove('hidden');
  }
  function hideZoom() {
    $('zoom').classList.add('hidden');
    const img = $('zoomImg');
    img.onerror = null;
    clearOriginalImage(img);
  }

  // 悬停效果提示（不含 shortId）
  function showTip(c, e) {
    const t = $('tip');
    const troops = troopList(c);
    t.innerHTML = `<div class="t-name">${c.name || c.id}</div>`
      + `<div class="t-meta">${c.id} · 费用 ${c.cost ?? '-'} · ${c.cls || '-'} · ${c.rare || '-'}`
      + (troops.length ? ` · ${troops.join('・')}` : '') + '</div>'
      + (c.skillText ? `<div class="t-skill">${c.skillText}</div>` : '<div class="t-none">（暂无效果文本）</div>');
    t.classList.remove('hidden');
    moveTip(e);
  }
  function moveTip(e) {
    const t = $('tip');
    if (t.classList.contains('hidden')) return;
    const pad = 16;
    const r = t.getBoundingClientRect();
    let x = e.clientX + pad;
    let y = e.clientY + pad;
    if (x + r.width > window.innerWidth - 8) x = Math.max(8, e.clientX - r.width - pad);
    if (y + r.height > window.innerHeight - 8) y = Math.max(8, e.clientY - r.height - pad);
    t.style.left = `${x}px`;
    t.style.top = `${y}px`;
  }
  function hideTip() { $('tip').classList.add('hidden'); }

  // 长按(400ms)放大预览；长按之后松手不会再触发加卡
  function bindCardPress(el, c) {
    // 悬停 1 秒后才显示效果提示（避免鼠标扫过时乱弹）
    let tipTimer = null;
    let lastX = 0;
    let lastY = 0;
    el.addEventListener('mouseenter', (e) => {
      lastX = e.clientX; lastY = e.clientY;
      if (tipTimer) clearTimeout(tipTimer);
      tipTimer = setTimeout(() => {
        tipTimer = null;
        showTip(c, { clientX: lastX, clientY: lastY });
      }, 1000);
    });
    el.addEventListener('mousemove', (e) => {
      lastX = e.clientX; lastY = e.clientY;
      if (!tipTimer) moveTip(e);
    });
    el.addEventListener('mouseleave', () => {
      if (tipTimer) { clearTimeout(tipTimer); tipTimer = null; }
      hideTip();
    });

    let timer = null;
    let longPressed = false;
    let sx = 0;
    let sy = 0;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };

    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      sx = e.clientX; sy = e.clientY;
      longPressed = false;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        longPressed = true;
        if (tipTimer) { clearTimeout(tipTimer); tipTimer = null; }
        hideTip();
        showZoom(c);
      }, 400);
    });
    el.addEventListener('pointermove', (e) => {
      if (timer && (Math.abs(e.clientX - sx) > 10 || Math.abs(e.clientY - sy) > 10)) cancel();
    });
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('pointerleave', () => { cancel(); hideTip(); });
    // 阻止长按时被文本选中 / 图片拖拽打断
    el.addEventListener('dragstart', (e) => e.preventDefault());
    el.addEventListener('selectstart', (e) => e.preventDefault());

    el.addEventListener('click', (e) => {
      if (longPressed) { longPressed = false; return; }
      // 触摸设备没有右键，改为在卡片上浮出增减控件
      if (IS_TOUCH) { openQtyCard(el, c); return; }
      addCard(c, e.shiftKey ? -1 : 1);
    });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (IS_TOUCH) return;            // 移动端长按是放大卡图，不触发移除
      addCard(c, -1);
    });
    return () => {
      cancel();
      clearTimeout(tipTimer);
    };
  }

  // ============================================================ 数量浮层（移动端）
  // 触摸设备没有右键，点卡片时在**图片中间浮出增减控件**，
  // 点其他地方收起、恢复纯粹卡图显示。
  let openCardEl = null;      // 当前展开的卡片元素
  let openCardData = null;

  function qtyCount(c) {
    if (!c || !c.sid) return 0;
    return (state.deck.basic[c.sid] || 0) + (state.deck.evo[c.sid] || 0);
  }

  function closeQtyCard() {
    if (openCardEl) {
      openCardEl.classList.remove('qty-open');
      const ov = openCardEl.querySelector('.qty-overlay');
      if (ov) ov.remove();
    }
    openCardEl = null;
    openCardData = null;
  }

  // 列数或筛选结果变化时，浮层可以跟随仍在已挂载区域内的卡片。
  function restoreQtyCard() {
    if (!openCardData) return;
    const sid = openCardData.sid;
    const el = $('grid').querySelector(`.card[data-sid="${sid}"]`);
    if (!el) { closeQtyCard(); return; }
    if (el === openCardEl) { refreshQtyCard(); return; }
    openCardEl = null;                     // 旧元素已失效
    attachQtyOverlay(el, openCardData);
  }

  function refreshQtyCard() {
    if (!openCardEl || !openCardData) return;
    const n = qtyCount(openCardData);
    const num = openCardEl.querySelector('.qty-overlay .qty-n');
    if (num) num.textContent = n;
  }

  function openQtyCard(el, c) {
    if (openCardEl === el) { closeQtyCard(); return; }   // 再点一次收起
    closeQtyCard();
    if (!c.sid || sideOf(c) === null) return;            // 不可组卡的不展开
    openCardData = c;
    attachQtyOverlay(el, c);
  }

  // 把增减浮层挂到卡片上（独立出来，便于重绘后复用）
  function attachQtyOverlay(el, c) {
    const side = sideOf(c);
    const n = qtyCount(c);
    const old = el.querySelector('.qty-overlay');
    if (old) old.remove();

    const ov = document.createElement('div');
    ov.className = 'qty-overlay';
    ov.innerHTML = '<button class="qty-b" data-q="-1" aria-label="减一">−</button>'
      + `<span class="qty-n">${n}</span>`
      + '<button class="qty-b" data-q="1" aria-label="加一">＋</button>';

    ov.addEventListener('click', (e) => {
      const b = e.target.closest('.qty-b');
      if (!b) return;
      e.stopPropagation();
      const cur = qtyCount(c);
      const d = Number(b.dataset.q);
      if (d > 0 && cur >= LIMIT.per) { toast(`每张卡最多 ${LIMIT.per} 张`); return; }
      if (d < 0 && cur <= 0) return;
      state.side = side;                 // 始终加到该卡所属的分区
      addCard(c, d);                     // 增量更新卡组、角标与浮层数字
      restoreQtyCard();                  // 网格重挂载时挂回浮层，否则就地刷新数字
    });
    // 浮层自身吞掉点击，避免冒泡到「点别处关闭」
    ov.addEventListener('pointerdown', (e) => e.stopPropagation());

    el.appendChild(ov);
    el.classList.add('qty-open');
    openCardEl = el;
    openCardData = c;
  }

  // 点空白处 / 滚动时收起
  function bindQtyDismiss() {
    document.addEventListener('pointerdown', (e) => {
      if (!openCardEl) return;
      if (e.target.closest('.qty-overlay')) return;
      if (e.target.closest('.card') === openCardEl) return;
      closeQtyCard();
    }, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeQtyCard(); });
  }

  const GRID_OVERSCAN = 3;
  const GRID_PREFETCH_LIMIT = 2;
  const gridRows = new Map();    // 行号 -> 已挂载的行
  const gridCards = new Map();
  let gridContent;
  let gridList = [];
  let gridColumns = 0;
  let gridRowStep = 0;
  let gridPaddingTop = 0;
  let gridVisibleStart = -1;
  let gridVisibleEnd = -1;
  let gridFrame = null;
  let gridNeedsMeasure = true;
  let gridImageQueue = [];
  let gridImagesRunning = 0;

  function renderGrid() {
    const list = filteredCards();
    if (list.length === gridList.length && list.every((card, i) => card === gridList[i])) {
      for (const sid of gridCards.keys()) updateCardBadge(sid);
      refreshQtyCard();
      return;
    }
    gridList = list;
    clearGridRows();
    $('grid').scrollTop = 0;
    scheduleGridWindow(true);
  }

  function bindGrid() {
    const grid = $('grid');
    gridContent = document.createElement('div');
    gridContent.className = 'grid-content';
    grid.appendChild(gridContent);
    grid.addEventListener('scroll', () => {
      closeQtyCard();
      hideTip();
      scheduleGridWindow();
    }, { passive: true });
    const resize = () => scheduleGridWindow(true);
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resize).observe(grid);
    window.addEventListener('resize', resize);
  }

  function scheduleGridWindow(measure = false) {
    gridNeedsMeasure ||= measure;
    if (gridFrame !== null) return;
    gridFrame = requestAnimationFrame(() => {
      gridFrame = null;
      const grid = $('grid');
      if ($('viewEditor').classList.contains('hidden') || !grid.clientWidth || !grid.clientHeight) return;
      if (gridNeedsMeasure) {
        measureGrid(grid);
        gridNeedsMeasure = false;
      }
      updateGridWindow(grid);
    });
  }

  function measureGrid(grid) {
    const style = getComputedStyle(grid);
    const gap = parseFloat(style.getPropertyValue('--card-gap'));
    const height = parseFloat(style.getPropertyValue('--card-height'));
    const minWidth = parseFloat(style.getPropertyValue('--card-min-width'));
    const width = grid.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const columns = Math.max(1, Math.floor((width + gap) / (minWidth + gap)));
    const paddingTop = parseFloat(style.paddingTop);
    const step = height + gap;

    // 改变列数时，以原来第一条可见行的第一张卡为锚点。
    const layoutChanged = columns !== gridColumns || step !== gridRowStep;
    let anchorTop = grid.scrollTop;
    if (layoutChanged && gridColumns && anchorTop > gridPaddingTop) {
      const oldOffset = anchorTop - gridPaddingTop;
      const oldRow = Math.floor(oldOffset / gridRowStep);
      const newRow = Math.floor(oldRow * gridColumns / columns);
      anchorTop = newRow * step + Math.min(oldOffset % gridRowStep, step - 1) + paddingTop;
    }
    if (layoutChanged) clearGridRows();
    gridColumns = columns;
    gridRowStep = step;
    gridPaddingTop = paddingTop;
    gridContent.style.setProperty('--card-columns', columns);
    const rowCount = Math.ceil(gridList.length / columns);
    gridContent.style.height = `${Math.max(0, rowCount * step - gap)}px`;
    if (layoutChanged) grid.scrollTop = anchorTop;
  }

  function updateGridWindow(grid) {
    if (!gridList.length) {
      closeQtyCard();
      return;
    }
    const lastRow = Math.ceil(gridList.length / gridColumns) - 1;
    const offset = grid.scrollTop - gridPaddingTop;
    const visibleStart = Math.max(0, Math.min(lastRow, Math.floor(offset / gridRowStep)));
    const visibleEnd = Math.max(visibleStart, Math.min(lastRow, Math.ceil((offset + grid.clientHeight) / gridRowStep) - 1));
    if (visibleStart === gridVisibleStart && visibleEnd === gridVisibleEnd) return;
    const movingUp = visibleStart < gridVisibleStart || visibleEnd < gridVisibleEnd;
    gridVisibleStart = visibleStart;
    gridVisibleEnd = visibleEnd;
    const start = Math.max(0, visibleStart - GRID_OVERSCAN);
    const end = Math.min(lastRow, visibleEnd + GRID_OVERSCAN);
    for (const [index, row] of gridRows) {
      if (index < start || index > end) removeGridRow(index, row);
    }
    let next = null;
    for (let index = end; index >= start; index -= 1) {
      let row = gridRows.get(index);
      if (!row) {
        row = mountGridRow(index);
        gridContent.insertBefore(row.el, next);
      }
      next = row.el;
    }
    restoreQtyCard();

    gridImageQueue = [];
    const queueRow = (index, prefetch) => {
      for (const card of gridRows.get(index)?.cards || []) {
        if (card.loadImage) gridImageQueue.push({ card, prefetch });
      }
    };
    for (let index = visibleStart; index <= visibleEnd; index += 1) queueRow(index, false);
    queueRow(movingUp ? visibleStart - 1 : visibleEnd + 1, true);
    loadGridImages();
  }

  function mountGridRow(index) {
    const el = document.createElement('div');
    el.className = 'grid-row';
    el.style.top = `${index * gridRowStep}px`;
    const start = index * gridColumns;
    const cards = gridList.slice(start, start + gridColumns).map((c) => {
      const card = createGridCard(c);
      el.appendChild(card.el);
      return card;
    });
    const row = { el, cards };
    gridRows.set(index, row);
    return row;
  }

  function removeGridRow(index, row) {
    for (const card of row.cards) card.dispose();
    row.el.remove();
    gridRows.delete(index);
  }

  function clearGridRows() {
    for (const [index, row] of gridRows) removeGridRow(index, row);
    gridVisibleStart = gridVisibleEnd = -1;
    gridImageQueue = [];
    hideTip();
  }

  function loadGridImages() {
    // 只提交当前窗口的请求，快速滚动时用新窗口替换等待队列。
    while (gridImagesRunning < IMG_CONCURRENCY && gridImageQueue.length) {
      const { card, prefetch } = gridImageQueue[0];
      if (prefetch && gridImagesRunning >= GRID_PREFETCH_LIMIT) break;
      gridImageQueue.shift();
      const load = card.loadImage;
      card.loadImage = null;
      gridImagesRunning += 1;
      load(prefetch ? 'low' : 'high').finally(() => {
        gridImagesRunning -= 1;
        loadGridImages();
      });
    }
  }

  function waitForGridImage(img, assign, signal) {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (ready) => {
        img.removeEventListener('load', readyImage);
        img.removeEventListener('error', failedImage);
        signal.removeEventListener('abort', cancelImage);
        resolve(ready);
      };
      const readyImage = () => finish(true);
      const failedImage = () => finish(false);
      const cancelImage = () => {
        finish(false);
        img.removeAttribute('src');
      };
      img.addEventListener('load', readyImage);
      img.addEventListener('error', failedImage);
      signal.addEventListener('abort', cancelImage, { once: true });
      assign();
    });
  }

  function createGridCard(c) {
    const el = document.createElement('div');
    el.className = 'card' + (c.sid ? '' : ' nosid');
    el.draggable = false;
    let loadImage = null;
    let controller;
    let img;

    if (c.md5) {
      img = document.createElement('img');
      img.decoding = 'async';
      img.alt = '';
      loadImage = async (priority) => {
        controller = new AbortController();
        const { signal } = controller;
        const key = c.md5 + (c.imgExt || '.jpg');
        img.fetchPriority = priority;
        try {
          const thumbnails = await cardThumbnails;
          if (signal.aborted) return;
          if (thumbnails.has(key)) {
            const ready = await waitForGridImage(img, () => { img.src = CARD_THUMB_PATH + key + '.webp'; }, signal);
            if (ready || signal.aborted) return;
          }
          const blob = await cardImageBlob(c.md5, c.imgExt, signal);
          if (blob && !signal.aborted) {
            const ready = await waitForGridImage(img, () => {
              assignImageUrl(img, blob, (url) => { img.src = url; });
            }, signal);
            if (ready || signal.aborted) return;
          }
        } catch (e) { /* 卡图不可用时显示占位 */ }
        if (!signal.aborted) {
          releaseImageUrl(img);
          img.replaceWith(makeNoImg(c.name || c.id, '卡图加载失败'));
        }
      };
      el.appendChild(img);
    } else {
      el.appendChild(makeNoImg(c.name || c.id, '暂无卡图'));
    }

    const cost = document.createElement('div');
    cost.className = 'cost';
    cost.textContent = c.cost ?? '-';
    el.appendChild(cost);

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `<div class="nm">${c.name || c.id}</div><div class="sub"><span>${c.cls || ''}</span><span>${c.rare || ''}</span></div>`;
    el.appendChild(meta);
    if (c.sid) {
      el.dataset.sid = c.sid;
      gridCards.set(String(c.sid), el);
      updateCardBadge(c.sid);
    }
    const cancelPress = bindCardPress(el, c);
    return {
      el, loadImage,
      dispose() {
        controller?.abort();
        if (img) releaseImageUrl(img);
        cancelPress();
        if (c.sid) gridCards.delete(String(c.sid));
      },
    };
  }

  // 增删卡牌时只更新那一张卡的角标，避免整块重绘 —— 重绘会让所有 <img> 重新走一遍
  // 懒加载与解码，表现为「所有卡图闪一下 + 卡顿」。
  function updateCardBadge(sid) {
    if (!sid) return;
    const el = gridCards.get(String(sid));
    if (!el) return;
    const n = inDeckCount(sid);
    let cnt = el.querySelector('.cnt');
    if (n === 0) { if (cnt) cnt.remove(); return; }
    if (!cnt) {
      cnt = document.createElement('div');
      cnt.className = 'cnt';
      el.appendChild(cnt);
    }
    cnt.textContent = n;
  }

  function addCard(c, delta) {
    if (!state.deck.masterSid) { toast('请先选择主战者', 2200); return; }
    if (!c.sid) { toast('该卡没有 shortId 映射，无法加入卡组'); return; }
    const side = state.side;
    const belong = sideOf(c);
    // 只在「加入」时校验分区归属；移除时允许（可能在另一个分区里）
    if (delta > 0 && belong !== side) {
      toast(`「${c.name || c.id}」属于${belong === 'evo' ? '进化卡组' : '基础卡组'}，不能放入当前分区`, 2600);
      return;
    }
    const cur = sideCount(c.sid, side);
    const total = deckCounts(state.deck);
    if (delta > 0) {
      // 按「卡号」限 3 张（与官方 app 一致：同名但不同卡号不共享名额，两个分区也各自独立）
      if (cur >= LIMIT.per) { toast(`该卡最多 ${LIMIT.per} 张`); return; }
      const max = side === 'basic' ? LIMIT.basicMax : LIMIT.evoMax;
      if (total[side] >= max) {
        toast(`${side === 'basic' ? '基础' : '进化'}卡组最多 ${max} 张`, 2200);
        return;
      }
      state.deck[side][c.sid] = cur + 1;
    } else {
      if (cur <= 0) return;
      if (cur === 1) delete state.deck[side][c.sid]; else state.deck[side][c.sid] = cur - 1;
    }
    saveStore();
    // 只更新这一张卡的角标：整块重绘会让所有卡图重新加载（闪一下 + 卡顿）
    updateCardBadge(c.sid);
    refreshQtyCard();
    renderDeck();
  }

  // ------------------------------------------------------------ 渲染：卡组
  // 右侧卡组栏已取消，这里只更新右下角悬浮球的基础/进化张数。
  // 卡组详情统一在「查看卡组」弹窗里呈现（打开时重新渲染）。
  function renderDeck() {
    const d = state.deck;
    renderClsFilter();     // 职业筛选项取决于当前卡池是职业还是主题

    const n = deckCounts(d);
    $('fabBasic').textContent = n.basic;
    $('fabEvo').textContent = n.evo;
    $('btnDeckBall').classList.toggle('full', isLegal(d));
  }

  // ------------------------------------------------------------ 向导
  function openWizard(mode) {
    state.wizard.mode = mode || 'new';
    state.wizard.poolId = (mode === 'pool') ? state.deck.poolId : null;
    state.wizard.masterSid = null;
    renderWizard();          // 标题与按钮文案由 renderWizard 统一决定
    $('wizard').classList.remove('hidden');
  }
  function closeWizard() { $('wizard').classList.add('hidden'); }

  // 职业与主战者同层展示：选完职业后主战者区即时刷新
  function renderWizard() {
    const w = state.wizard;

    // 职业 / 联动主题：官方按钮图，选中打勾（按官方编号排序，中立不列出）
    const pl = $('poolList');
    pl.replaceChildren();
    const order = [...POOLS]
      .filter((p) => POOL_ICON[p.name] !== 0)          // 中立不作为卡池
      .sort((a, b) => (POOL_ICON[a.name] ?? 99) - (POOL_ICON[b.name] ?? 99));
    for (const p of order) {
      const el = document.createElement('div');
      const on = p.id === w.poolId;
      const icon = poolIconUrl(p.name);
      el.className = 'pool-tile' + (on ? ' on' : '') + (p.usableAll ? '' : ' disabled');
      el.innerHTML = `<div class="pt-iconwrap">${icon ? `<img class="pt-icon" src="${icon}" alt="" loading="lazy">` : ''}</div>`
        + `<div class="pt-name">${p.name}</div>`
        + '<span class="pt-tick">✓</span>';
      if (p.usableAll) {
        el.onclick = () => { w.poolId = p.id; w.masterSid = null; renderWizard(); };
      } else {
        el.title = '该卡池暂时没有可组卡（缺少 shortId 映射）';
      }
      pl.appendChild(el);
    }

    // 主战者
    const pool = w.poolId ? getPool(w.poolId) : null;
    $('wizPoolTag').textContent = pool ? `· ${pool.name}` : '';
    const ml = $('masterList');
    ml.replaceChildren();
    if (!w.poolId) {
      ml.innerHTML = '<div class="empty">请先在上方选择职业或主题</div>';
    } else {
      const masters = state.all.filter((c) => c.mode === '主战者' && c.sid && poolMatch(w.poolId, c));
      if (!masters.length) ml.innerHTML = '<div class="empty">该卡池暂无可选主战者（缺 shortId 映射）</div>';
      for (const m of masters) {
        const el = document.createElement('div');
        el.className = 'master-item' + (String(m.sid) === String(w.masterSid) ? ' on' : '');
        if (m.md5) {
          const im = document.createElement('img');
          im.loading = 'lazy';
          im.alt = '';
          attachCardImage(im, m.md5, m.imgExt);
          el.appendChild(im);
        }
        const nm = document.createElement('div');
        nm.className = 'mn';
        nm.textContent = m.name || m.id;
        el.appendChild(nm);
        el.onclick = () => { w.masterSid = m.sid; renderWizard(); };
        ml.appendChild(el);
      }
    }

    $('wizOk').disabled = !(w.poolId && w.masterSid);
  }

  function commitWizard() {
    const w = state.wizard;
    if (w.mode === 'master') {
      state.deck.masterSid = w.masterSid;
      saveStore(); closeWizard(); renderDeck();
      toast('已更换主战者');
      return;
    }
    if (w.mode === 'pool') {
      state.deck.poolId = w.poolId;
      state.deck.masterSid = w.masterSid;
      state.deck.basic = {}; state.deck.evo = {};
      saveStore(); closeWizard(); renderGrid(); renderDeck();
      toast('已更换卡池并清空卡组');
      return;
    }
    const d = newDeck(w.poolId);
    d.masterSid = w.masterSid;
    state.decks.push(d);
    state.deck = d;
    saveStore(); closeWizard(); renderAll();
    toast('卡组已创建，开始组卡吧');
  }

  // ------------------------------------------------------------ 卡组码
  function exportCode() {
    const d = state.deck;
    const n = deckCounts(d);
    const problems = [];
    if (!d.masterSid) problems.push('未选择主战者');
    if (n.basic < LIMIT.basicMin || n.basic > LIMIT.basicMax) problems.push(`基础卡组需 ${LIMIT.basicMin}-${LIMIT.basicMax} 张（当前 ${n.basic}）`);
    if (n.evo < LIMIT.evoMin || n.evo > LIMIT.evoMax) problems.push(`进化卡组需 ${LIMIT.evoMin}-${LIMIT.evoMax} 张（当前 ${n.evo}）`);
    if (problems.length) { toast('卡组不完整：' + problems.join('；'), 2600); return; }

    const expand = (o) => {
      const arr = [];
      for (const [sid, cnt] of Object.entries(o)) for (let i = 0; i < cnt; i += 1) arr.push(Number(sid));
      return arr;
    };
    const obj = { 1: poolCodeName(d.poolId), 2: Number(d.masterSid), 3: expand(d.basic), 4: expand(d.evo) };
    const code = encryptDeckCode(obj);
    modal('卡组码（可直接在官方 app 导入）',
      `${poolCodeName(d.poolId)} · 基础 ${obj[3].length} + 进化 ${obj[4].length} · 长度 ${code.length}`,
      code, 'code');
  }

  function importCode() {
    modal('导入卡组码', '粘贴卡组码后点「确定」。卡池与主战者将由卡组码决定。', '', 'input');
    $('modalOk').dataset.mode = 'import';
  }

  // ------------------------------------------------------------ 查看卡组
  // 展开成「逐张」列表。排序以卡名为单位：同名卡必定相邻，
  // 组与组之间按该卡名的最小费用排（同一张卡的不同版本/异画费用可能不一致）。
  function expandDeckList(map) {
    const items = [];
    for (const [sid, cnt] of Object.entries(map)) {
      for (let i = 0; i < cnt; i += 1) items.push({ sid, c: state.bySid.get(Number(sid)) });
    }
    const nameOf = (it) => (it.c ? (it.c.name || it.c.id) : `#${it.sid}`);
    const costOf = (it) => (it.c && typeof it.c.cost === 'number' ? it.c.cost : 99);

    const nameCost = new Map();
    for (const it of items) {
      const n = nameOf(it);
      const c = costOf(it);
      if (!nameCost.has(n) || c < nameCost.get(n)) nameCost.set(n, c);
    }

    items.sort((a, b) => {
      const na = nameOf(a);
      const nb = nameOf(b);
      const ga = nameCost.get(na);
      const gb = nameCost.get(nb);
      if (ga !== gb) return ga - gb;
      if (na !== nb) return na.localeCompare(nb, 'zh');
      return costOf(a) - costOf(b) || Number(a.sid) - Number(b.sid);
    });
    return items;
  }

  // 每张卡一行：左侧数量增减，卡名，背景用卡图做「剪影」水印，便于辨认
  function renderPreviewList(id, map, side) {
    const box = $(id);
    // expandDeckList 是「一张一份」，这里按 sid 合并成「每卡一行 + 数量」
    const grouped = new Map();
    for (const it of expandDeckList(map)) {
      const g = grouped.get(it.sid);
      if (g) g.n += 1; else grouped.set(it.sid, { sid: it.sid, c: it.c, n: 1 });
    }
    const items = [...grouped.values()];
    if (!items.length) { box.innerHTML = '<div class="preview-empty">（空）</div>'; return; }

    box.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const it of items) {
      const c = it.c;
      const sid = it.sid;
      const row = document.createElement('div');
      row.className = 'di';
      row.dataset.sid = sid;
      if (!c) row.classList.add('unknown');

      // 剪影：用卡图做低透明度底纹（拿不到图时退化为纯色块）
      if (c && c.md5) {
        cardImageBlob(c.md5, c.imgExt).then((blob) => {
          if (blob && row.isConnected) {
            assignImageUrl(row, blob, (url) => row.style.setProperty('--sil', `url("${url}")`));
          }
        });
      }

      const minus = document.createElement('button');
      minus.className = 'di-b';
      minus.textContent = '−';
      minus.title = '减少一张';

      const plus = document.createElement('button');
      plus.className = 'di-b';
      plus.textContent = '＋';
      plus.title = '增加一张';

      const cnt = document.createElement('span');
      cnt.className = 'di-c';
      cnt.textContent = it.n;

      const body = document.createElement('div');
      body.className = 'di-body';
      const nm = document.createElement('div');
      nm.className = 'di-name';
      nm.textContent = c ? (c.name || c.id) : `未知卡 ${sid}`;
      const sub = document.createElement('div');
      sub.className = 'di-sub';
      sub.textContent = c
        ? `${c.id} · 费用 ${c.cost ?? '-'} · ${c.cls || '-'}`
        : `sid ${sid}`;
      body.append(nm, sub);

      minus.onclick = () => {
        if (!c) return;
        state.side = side;
        addCard(c, -1);
        renderPreview();
      };
      plus.onclick = () => {
        if (!c) return;
        state.side = side;
        addCard(c, 1);
        renderPreview();
      };

      row.append(body, minus, cnt, plus);
      frag.appendChild(row);
    }
    box.appendChild(frag);
  }

  // 重新渲染「查看卡组」的内容（不改开关状态），供数量增减后调用
  function renderPreview() {
    const d = state.deck;
    const n = deckCounts(d);
    const mc = d.masterSid ? state.bySid.get(Number(d.masterSid)) : null;

    $('pvName').textContent = d.name || '未命名卡组';
    // 不用「总张数/50」—— 并非所有卡池都以 50 张为准，展示基础/进化各自的数量更有意义
    $('pvCountBasic').textContent = n.basic;
    $('pvCountEvo').textContent = n.evo;

    // 主战者卡图（信息区左侧）。新布局不再单列主战者名，名字放进悬停提示。
    const mImg = $('pvMasterImg');
    if (mc && mc.md5) {
      mImg.alt = mc.name || mc.id;
      mImg.title = `${mc.name || mc.id}（${mc.id}）`;
      showOriginalImage(mImg, mc.md5, mc.imgExt);
    } else {
      clearOriginalImage(mImg);
      mImg.alt = '未选择主战者';
      mImg.title = '未选择主战者';
    }

    // 卡牌构成（基础卡组按类型统计）+ 进化张数
    const byType = { 随从: 0, 法术: 0, 护符: 0 };
    for (const [sid, cnt] of Object.entries(d.basic)) {
      const c = state.bySid.get(Number(sid));
      if (c && byType[c.type] !== undefined) byType[c.type] += cnt;
    }
    $('pvCls').textContent = poolDisplayName(d.poolId);
    $('pvFollower').textContent = byType['随从'];
    $('pvSpell').textContent = byType['法术'];
    $('pvAmulet').textContent = byType['护符'];
    $('pvEvoCnt').textContent = n.evo;

    // 费用曲线：只统计基础卡组，档位与筛选用同一套（1- / 2..7 / 8+）
    const curve = new Array(COST_LABELS.length).fill(0);
    for (const [sid, cnt] of Object.entries(d.basic)) {
      const c = state.bySid.get(Number(sid));
      if (!c) continue;
      curve[COST_LABELS.indexOf(costBucket(c.cost))] += cnt;
    }
    const max = Math.max(1, ...curve);
    $('pvCurveChart').innerHTML = curve.map((v, i) =>
      `<div class="curve-bar" title="${COST_LABELS[i]} 费：${v} 张">`
      + `<span class="cb-n">${v || ''}</span>`
      + `<div class="cb-track"><div class="cb-fill" style="height:${v ? Math.max(4, (v / max) * 100) : 0}%"></div></div>`
      + `<span class="cb-x">${COST_LABELS[i]}</span></div>`).join('');

    // 只有合规的卡组才能导出卡组码
    const legal = isLegal(d);
    const btn = $('pvExport');
    btn.disabled = !legal;
    btn.textContent = legal ? '生成卡组码' : '未达组卡要求，无法生成';
    btn.title = legal ? '' : `需要 基础 ${LIMIT.basicMin}-${LIMIT.basicMax} 张、进化 ${LIMIT.evoMin}-${LIMIT.evoMax} 张，且已选主战者`;

    renderPreviewList('pvBasic', d.basic, 'basic');
    renderPreviewList('pvEvo', d.evo, 'evo');
    $('pvBasicN').textContent = n.basic;
    $('pvEvoN').textContent = n.evo;
  }

  function openPreview() {
    renderPreview();
    $('preview').classList.remove('hidden');
  }

  function closePreview() { $('preview').classList.add('hidden'); }

  // ------------------------------------------------------------ 卡组图片
  // 只展示卡图：基础在上、进化在下，紧凑平铺，不带任何文字信息
  function openDeckImage() {
    const d = state.deck;
    const basic = expandDeckList(d.basic);
    const evo = expandDeckList(d.evo);
    const grid = (items) => {
      const g = document.createElement('div');
      g.className = 'di-grid';
      for (const it of items) {
        const im = document.createElement('img');
        im.loading = 'lazy';
        im.alt = '';
        if (it.c && it.c.md5) attachCardImage(im, it.c.md5, it.c.imgExt);
        g.appendChild(im);
      }
      return g;
    };
    $('diTitle').textContent = `${d.name} · ${basic.length + evo.length} 张`;
    const body = $('diBody');
    body.replaceChildren();
    if (basic.length || evo.length) {
      if (basic.length) body.appendChild(grid(basic));
      if (evo.length) body.appendChild(grid(evo));
    } else {
      const e = document.createElement('div');
      e.className = 'preview-empty';
      e.textContent = '（空）';
      body.appendChild(e);
    }
    $('deckImage').classList.remove('hidden');
  }
  function closeDeckImage() { $('deckImage').classList.add('hidden'); }

  // 把整套卡图画到 canvas 上，再导出为 PNG 下载
  async function downloadDeckImage() {
    const d = state.deck;
    const basic = expandDeckList(d.basic);
    const evo = expandDeckList(d.evo);
    if (!basic.length && !evo.length) { toast('卡组是空的'); return; }

    const btn = $('diSaveImg');
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '生成中…';

    const COLS = 10;
    const CW = 150;
    const CH = 209;
    const GAP = 4;
    const PAD = 18;
    const SEC = 24;
    const rowsOf = (n) => Math.ceil(n / COLS);
    const bRows = basic.length ? rowsOf(basic.length) : 0;
    const eRows = evo.length ? rowsOf(evo.length) : 0;

    let H = PAD * 2;
    if (bRows) H += bRows * CH + (bRows - 1) * GAP + GAP;
    if (eRows) H += SEC + eRows * CH + (eRows - 1) * GAP;
    const W = PAD * 2 + COLS * CW + (COLS - 1) * GAP;

    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#11151b';
    ctx.fillRect(0, 0, W, H);

    const drawBlock = async (items, y0) => {
      for (let i = 0; i < items.length; i += 1) {
        const x = PAD + (i % COLS) * (CW + GAP);
        const y = y0 + Math.floor(i / COLS) * (CH + GAP);
        const c = items[i].c;
        const blob = c?.md5 ? await cardImageBlob(c.md5, c.imgExt) : null;
        const im = blob ? await blobToImg(blob) : null;
        if (im) ctx.drawImage(im, x, y, CW, CH);
        else { ctx.fillStyle = '#232a34'; ctx.fillRect(x, y, CW, CH); }
      }
      return y0 + rowsOf(items.length) * CH + (rowsOf(items.length) - 1) * GAP;
    };

    let y = PAD;
    if (basic.length) { y = await drawBlock(basic, y) + GAP; }
    if (evo.length) { y += SEC; await drawBlock(evo, y); }

    cv.toBlob((blob) => {
      btn.disabled = false;
      btn.textContent = oldText;
      if (!blob) { toast('图片生成失败'); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${d.name || '卡组'}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('已下载卡组图片');
    }, 'image/png');
  }

  // 清空当前卡组（二次确认）
  function clearDeck() {
    const d = state.deck;
    const n = deckCounts(d);
    if (n.total === 0) { toast('卡组已经是空的'); return; }
    modal('清空卡组', `确定要清空「${d.name}」的全部 ${n.total} 张卡吗？此操作不可撤销。`, '', 'plain');
    $('modalOk').dataset.mode = 'clear';
  }

  // 直接清空，不走确认框（用于「查看卡组」里的清空按钮）
  function clearDeckNow() {
    if (deckCounts(state.deck).total === 0) { toast('卡组已经是空的'); return false; }
    state.deck.basic = {};
    state.deck.evo = {};
    saveStore();
    renderDeck();
    renderGrid();
    return true;
  }

  // 保存：合法 → 正式保存（会出现在「我的卡组」）；不合法 → 暂存（半成品，可继续编辑）
  function saveDeck() {
    const d = state.deck;
    const n = deckCounts(d);
    const legal = isLegal(d);
    d.saved = legal;
    saveStore();
    if (legal) toast(`已保存「${d.name}」（基础 ${n.basic} · 进化 ${n.evo}）`);
    else if (n.total) toast(`已暂存「${d.name}」（基础 ${n.basic} · 进化 ${n.evo}，未完成）`, 2400);
    else toast('卡组为空，已回首页');
  }

  // 新建卡组：丢弃旧草稿（编辑中的卡组只保留一份），并走向导选卡池+主战者
  function startNewDeck() {
    // 只丢弃「空壳」（0 张卡）。
    // 有内容的卡组一律保留 —— 包括当前正在编辑的那副：它可能是刚从「我的卡组」
    // 载入的正式卡组，也可能是还没完成的草稿，两者都不该被新建动作删掉。
    const keep = state.decks.filter((d) => d && d.id && isDraft(d));
    const fresh = newDeck(null);
    state.decks = keep.concat(fresh);
    state.deck = fresh;
    saveStore();
    renderAll();
    showView('editor');
    openWizard('pool');
  }

  function doImport() {
    const code = $('modalText').value.replace(/\s+/g, '');
    if (!code) { toast('请输入卡组码'); return; }
    let obj;
    try { obj = decryptDeckCode(code); } catch (e) { toast('卡组码解析失败：' + e.message, 2800); return; }
    const basic = {}, evo = {};
    for (const sid of obj['3'] || []) basic[sid] = (basic[sid] || 0) + 1;
    for (const sid of obj['4'] || []) evo[sid] = (evo[sid] || 0) + 1;

    // 依据主战者所在卡盒判断卡池
    const mc = state.bySid.get(Number(obj['2']));
    let poolId = state.deck.poolId;
    const theme = THEME_POOLS.find((t) => t.name === obj['1']);
    if (theme) poolId = 'theme:' + theme.id;
    else if (mc) {
      const tid = themeIdOf(mc);
      if (tid) poolId = 'theme:' + tid;
      else if (mc.cls && state.cls.includes(mc.cls)) poolId = 'cls:' + mc.cls;
    }

    state.deck = {
      id: 'd' + Date.now().toString(36),
      name: obj['1'] || '导入卡组',
      poolId, masterSid: Number(obj['2']) || null, basic, evo,
    };
    state.decks.push(state.deck);
    saveStore(); closeModal(); renderAll();
    const nb = Object.values(basic).reduce((a, b) => a + b, 0);
    const ne = Object.values(evo).reduce((a, b) => a + b, 0);
    const unknown = [...Object.keys(basic), ...Object.keys(evo)].filter((s) => !state.bySid.has(Number(s))).length;
    toast(`已导入：卡池 ${obj['1']}，基础 ${nb} + 进化 ${ne} 张` + (unknown ? `（${unknown} 种卡本地无数据）` : ''), 3000);
    showView('editor');   // 导入完成后再进入组卡界面
  }

  // ------------------------------------------------------------ 我的卡组
  // 列出所有「有内容」的卡组：正式保存的和未完成的草稿都在这里，
  // 保证不会有卡组因为「不是当前编辑的那副」而变得无处可寻。
  // 列表里用「可导出 / 未完成」徽标区分状态。
  function renderMyDecks() {
    const list = state.decks.filter((d) => d && d.id && isDraft(d)).slice().reverse();
    const box = $('myList');
    if (!list.length) {
      box.innerHTML = '<div class="mysaved-empty">还没有保存过卡组，点「开始组卡」新建一副吧</div>';
      return;
    }
    box.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const d of list) {
      const n = deckCounts(d);
      const legal = isLegal(d);
      const mc = d.masterSid ? state.bySid.get(Number(d.masterSid)) : null;

      const row = document.createElement('div');
      row.className = 'my-deck';
      row.dataset.id = d.id;

      const im = document.createElement('img');
      im.loading = 'lazy';
      im.alt = '';
      if (mc && mc.md5) attachCardImage(im, mc.md5, mc.imgExt);
      row.appendChild(im);

      const info = document.createElement('div');
      info.className = 'md-info';
      const nm = document.createElement('div');
      nm.className = 'md-name';
      nm.textContent = d.name;
      const sub = document.createElement('div');
      sub.className = 'md-sub';
      sub.innerHTML = `${poolDisplayName(d.poolId)} · ${mc ? (mc.name || mc.id) : '未选主战者'}`
        + ` · 基础 <b>${n.basic}</b> · 进化 <b>${n.evo}</b>`;
      info.append(nm, sub);
      row.appendChild(info);

      const badge = document.createElement('span');
      badge.className = `md-badge ${legal ? 'ok' : 'no'}`;
      badge.textContent = legal ? '可导出' : '未完成';
      row.appendChild(badge);

      const del = document.createElement('button');
      del.className = 'md-del';
      del.dataset.del = '1';
      del.title = '删除这副卡组';
      del.textContent = '删除';
      row.appendChild(del);

      frag.appendChild(row);
    }
    box.appendChild(frag);

    box.querySelectorAll('.my-deck').forEach((el) => {
      el.onclick = (e) => {
        const id = el.dataset.id;
        if (e.target.dataset.del) {
          state.decks = state.decks.filter((d) => d.id !== id);
          if (state.deck.id === id) {
            state.deck = state.decks.find(isDraft) || state.decks[0] || newDeck();
            if (!state.decks.length) state.decks = [state.deck];
          }
          saveStore(); renderMyDecks(); updateHome();
          toast('已删除该卡组');
          return;
        }
        const d = state.decks.find((x) => x.id === id);
        if (!d) return;
        state.deck = d;
        saveStore();
        closeMyDecks();
        showView('editor');
        renderAll();
      };
    });
  }

  function openMyDecks() { renderMyDecks(); $('myDecks').classList.remove('hidden'); }
  function closeMyDecks() { $('myDecks').classList.add('hidden'); }

  // ------------------------------------------------------------ 初始化
  function buildStaticOptions() {
    // 筛选项只从「可组卡」里生成（随从/护符/法术，排除主战者、token、萝卜、adv），
    // 避免 LD(主战者稀有度)、nan 等噪声进入筛选器。
    const playable = state.all.filter((c) => ['随从', '法术', '护符'].includes(c.type));

    // 类型：与官方筛选一致的可组卡类型（衍生物不参与组卡，故不列出）
    state.types = ['随从', '法术', '护符'];

    // 稀有度：按官方 app 筛选面板的顺序与种类（BR SR GR LG SL UR SP SSP），
    // 数据里额外出现的稀有度（如 SLG）追加在末尾，避免有卡筛不到。
    const RARE_ORDER = ['BR', 'SR', 'GR', 'LG', 'SL', 'UR', 'SP', 'SSP'];
    const rareSet = new Set(playable.map((c) => c.rare).filter((r) => r && r !== 'nan'));
    state.rares = RARE_ORDER.filter((r) => rareSet.has(r))
      .concat([...rareSet].filter((r) => !RARE_ORDER.includes(r)).sort());

    // 兵种（category_3，多兵种用 ・ 分隔）
    const troops = new Set();
    for (const c of playable) {
      for (const s of troopList(c)) troops.add(s);
    }
    state.troops = [...troops].sort((a, b) => a.localeCompare(b, 'zh'));

    // 卡盒：PR 单独一盒（官方就是这么分的），按卡盒号排序
    const boxSet = new Set(playable.map((c) => c.box).filter(Boolean));
    state.boxes = [...boxSet].sort((a, b) => {
      if (a === 'PR') return 1;           // PR 促销卡排最后
      if (b === 'PR') return -1;
      return a.localeCompare(b);
    });

    // 职业：真正的职业 + 中立（用于筛选标签）
    state.cls = [...new Set(state.all.filter((c) => c.cls).map((c) => c.cls))].sort();

    $('fType').innerHTML = state.types.map((t) => `<span class="chip" data-v="${t}">${t}</span>`).join('');
    // 卡盒 / 兵种 / 职业：一行一个，行末打勾标记
    const pick = (t) => `<div class="pick" data-v="${t}"><span class="pn">${t}</span><i class="tick"></i></div>`;
    $('fBox').innerHTML = state.boxes.map(pick).join('');
    renderTroopOptions();
    $('fRare').innerHTML = state.rares.map((t) => `<span class="chip" data-v="${t}">${t}</span>`).join('');
    // 费用档位与费用曲线保持一致：1- / 2..7 / 8+
    $('fCost').innerHTML = COST_LABELS.map((t) => `<span class="chip" data-v="${t}">${t}</span>`).join('');
    $('fBoxCount').textContent = `(${state.boxes.length})`;
    POOLS = listPools();
  }

  // 职业筛选项随卡池类型变化：
  //   职业卡池 → 两个互斥标签（所选职业 + 中立）
  //   主题卡池 → 六个职业 + 中立，可多选
  function renderClsFilter() {
    const pool = getPool(state.deck.poolId);
    if (!pool) { state.clsOptions = []; $('fCls').innerHTML = ''; $('fClsCount').textContent = ''; return; }
    if (pool.kind === 'class') {
      const own = pool.name;
      state.clsOptions = [own, '中立'].filter((x) => state.cls.includes(x));
      state.clsExclusive = true;
    } else {
      state.clsOptions = state.cls;          // 已含中立
      state.clsExclusive = false;
    }
    $('fCls').innerHTML = state.clsOptions
      .map((t) => `<div class="pick" data-v="${t}"><span class="pn">${t}</span><i class="tick"></i></div>`)
      .join('');
    $('fClsCount').textContent = `(${state.clsOptions.length})`;
    // 卡池切换后清掉不再可用的选择
    for (const v of [...state.filter.classes]) {
      if (!state.clsOptions.includes(v)) state.filter.classes.delete(v);
    }
  }

  // 兵种列表：支持关键词过滤，重建时保留已选状态
  function renderTroopOptions() {
    const kw = (state.filter.troopText || '').toLowerCase();
    const list = kw ? state.troops.filter((t) => t.toLowerCase().includes(kw)) : state.troops;
    $('fTroop').innerHTML = list.map((t) => {
      const on = state.filter.troops.has(t) ? ' on' : '';
      return `<div class="pick${on}" data-v="${t}"><span class="pn">${t}</span><i class="tick"></i></div>`;
    }).join('');
    $('fTroopCount').textContent = state.filter.troops.size
      ? `(${state.filter.troops.size}/${state.troops.length})`
      : `(${state.troops.length})`;
  }

  function bindEvents() {
    // 设备类名：驱动移动端样式与交互
    document.body.classList.toggle('is-touch', IS_TOUCH);
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) {
      document.body.classList.add('is-mobile');
    }
    bindQtyDismiss();
    bindGrid();

    $('fText').oninput = (e) => { state.filter.text = e.target.value; renderGrid(); };

    // 兵种关键词搜索
    $('fTroopSearch').oninput = (e) => {
      state.filter.troopText = e.target.value.trim().toLowerCase();
      renderTroopOptions();
    };

    // 费用 / 类型（chips）与 卡盒 / 兵种 / 职业（pick 列表）统一多选，全部未选 = 全部
    // exclusive=true 时互斥（职业卡池下只允许「所选职业」与「中立」二选一）
    const bindChips = (id, set, exclusive) => {
      $(id).onclick = (e) => {
        const t = e.target.closest('.chip, .pick');
        if (!t || t.dataset.v === undefined) return;
        const v = t.dataset.v;
        if (exclusive) {
          const had = set.has(v);
          set.clear();
          if (!had) set.add(v);
          $(id).querySelectorAll('.on').forEach((x) => x.classList.remove('on'));
          if (!had) t.classList.add('on');
        } else {
          if (set.has(v)) set.delete(v); else set.add(v);
          t.classList.toggle('on');
        }
        renderGrid();
      };
    };
    bindChips('fCost', state.filter.costs);
    bindChips('fType', state.filter.types);
    bindChips('fTroop', state.filter.troops);
    bindChips('fRare', state.filter.rares);
    bindChips('fBox', state.filter.boxes);
    $('fCls').onclick = (e) => {
      const t = e.target.closest('.pick');
      if (!t || t.dataset.v === undefined) return;
      const v = t.dataset.v;
      const set = state.filter.classes;
      if (state.clsExclusive) {
        const had = set.has(v);
        set.clear();
        if (!had) set.add(v);
        $('fCls').querySelectorAll('.on').forEach((x) => x.classList.remove('on'));
        if (!had) t.classList.add('on');
      } else {
        if (set.has(v)) set.delete(v); else set.add(v);
        t.classList.toggle('on');
      }
      renderGrid();
    };

    $('btnClearFilter').onclick = () => {
      state.filter.text = '';
      state.filter.troopText = '';
      state.filter.costs.clear();
      state.filter.types.clear();
      state.filter.troops.clear();
      state.filter.rares.clear();
      state.filter.boxes.clear();
      state.filter.classes.clear();
      $('fText').value = '';
      $('fTroopSearch').value = '';
      renderTroopOptions();
      document.querySelectorAll('.filters .chip.on, .filters .pick.on').forEach((c) => c.classList.remove('on'));
      renderGrid();
    };

    document.querySelectorAll('.tab').forEach((t) => {
      t.onclick = () => {
        document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
        t.classList.add('active');
        state.side = t.dataset.side;
        renderGrid();          // 切换分区要重新过滤卡池
      };
    });

    // ---------------- 筛选抽屉（左下角悬浮球开关，覆盖在卡池上方）----------------
    const setFilters = (open) => {
      document.body.classList.toggle('filters-open', open);
      $('btnFilterBall').classList.toggle('fab-active', open);
    };
    $('btnFilterBall').onclick = (e) => {
      e.stopPropagation();
      setFilters(!document.body.classList.contains('filters-open'));
    };
    $('btnFiltersClose').onclick = () => setFilters(false);
    // 点抽屉以外的任何地方都收起（遮罩、卡池、其它按钮都算）
    document.addEventListener('pointerdown', (e) => {
      if (!document.body.classList.contains('filters-open')) return;
      if (e.target.closest('.filters')) return;          // 抽屉内部
      if (e.target.closest('#btnFilterBall')) return;    // 悬浮球自己处理开关
      setFilters(false);
    }, true);

    // ---------------- 卡组悬浮球（右下角，点开查看卡组）----------------
    $('btnDeckBall').onclick = () => openPreview();

    // 首页「继续组卡」：回到上次编辑中的那份卡组
    $('btnResume').onclick = () => {
      if (!isDraft(state.deck)) { toast('没有正在编辑的卡组'); return; }
      showView('editor');
      renderAll();
    };

    // 首页「开始组卡」：新建卡组。
    // 合规的卡组会自动保存，新建不会丢内容，无需提示；
    // 只有「已经放了卡但还不合规」的半成品才需要确认。
    $('btnStart').onclick = () => {
      const d = state.deck;
      const n = deckCounts(d);
      if (!isLegal(d) && n.total > 0) {
        modal('新建卡组',
          `当前「${d.name}」放了 ${n.total} 张卡，还未达到组卡要求`
          + `（基础 ${LIMIT.basicMin}-${LIMIT.basicMax} 张、进化 ${LIMIT.evoMin}-${LIMIT.evoMax} 张）。`
          + '新建后会把它留在「我的卡组」里，不会丢失。', '', 'plain');
        $('modalOk').dataset.mode = 'newdeck';
        return;
      }
      startNewDeck();
    };
    $('btnBackHome').onclick = () => { saveStore(); showView('home'); };

    // 顶栏「清空卡组」：命名与保存都挪到「查看卡组」弹窗里
    $('btnClearTop').onclick = clearDeck;

    // 卡组码只从「查看卡组」弹窗里生成，组卡界面不再放导出按钮
    $('btnImport').onclick = importCode;

    // 首页「我的卡组」
    $('btnMyDecks').onclick = openMyDecks;
    $('myClose').onclick = closeMyDecks;
    $('myClose2').onclick = closeMyDecks;
    $('myDecks').addEventListener('click', (e) => { if (e.target.id === 'myDecks') closeMyDecks(); });

    // 备份：导出下载 JSON / 导入按「合并」处理
    $('myExport').onclick = exportBackup;
    $('myImport').onclick = () => $('myFile').click();
    $('myFile').onchange = async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';                 // 允许连续导入同一个文件
      if (f) await importBackup(f);
    };

    // 查看卡组弹窗（入口是右下角悬浮球）
    $('pvClose').onclick = closePreview;
    // 清空卡组：清掉后立刻关闭窗口，回到卡池
    $('pvClear').onclick = () => {
      if (!clearDeckNow()) return;
      closePreview();
      toast('已清空卡组');
    };
    // 保存：先让用户给卡组命名，再落库
    $('pvSave').onclick = () => {
      modal('保存卡组', '给这副卡组起个名字（最多 20 字）', state.deck.name || '', 'input');
      $('modalOk').dataset.mode = 'saveNamed';
    };
    // 生成卡组码时不关闭查看卡组窗口
    $('pvExport').onclick = () => exportCode();
    $('preview').addEventListener('click', (e) => { if (e.target.id === 'preview') closePreview(); });

    // 卡组图片弹窗
    $('pvImage').onclick = openDeckImage;
    $('diClose').onclick = closeDeckImage;
    $('diSaveImg').onclick = downloadDeckImage;
    $('deckImage').addEventListener('click', (e) => { if (e.target.id === 'deckImage') closeDeckImage(); });

    // 向导在选定职业+主战者之前不能被关掉（不响应 ESC、不响应点遮罩），
    // 只能通过「返回」离开，且返回后回到 index。
    $('wizCancel').onclick = () => {
      closeWizard();
      // 取消新建时，当前这个空壳卡组没有意义；若还有别的卡组，切回最近一副有内容的，
      // 这样首页的「继续组卡」不会因为刚点过「开始组卡」而无故变灰。
      if (!isDraft(state.deck)) {
        const back = state.decks.filter((d) => d && d.id && d.id !== state.deck.id && isDraft(d)).pop();
        if (back) { state.deck = back; saveStore(); }
      }
      showView('home');
    };
    $('wizOk').onclick = commitWizard;
    // 故意不绑定遮罩点击关闭

    $('modalOk').onclick = () => {
      const mode = $('modalOk').dataset.mode;
      $('modalOk').dataset.mode = '';
      if (mode === 'import') doImport();
      else if (mode === 'clear') {
        clearDeckNow(); closeModal(); toast('已清空卡组');
      } else if (mode === 'newdeck') { closeModal(); startNewDeck(); }
      else if (mode === 'saveNamed') {
        const name = ($('modalText').value || '').trim().slice(0, 20);
        if (!name) { toast('请填写卡组名称'); return; }
        state.deck.name = name;
        saveDeck();
        closeModal();
        closePreview();
        showView('home');
      }
      else closeModal();
    };
    $('modalCopy').onclick = async () => {
      const t = $('modalText');
      t.select();
      try { await navigator.clipboard.writeText(t.value); toast('已复制到剪贴板'); }
      catch { document.execCommand('copy'); toast('已复制'); }
    };
    $('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
    $('zoom').addEventListener('click', hideZoom);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      hideZoom();
      // 向导必须先完成「职业 + 主战者」的选择，ESC 不允许关掉它
      if (!$('wizard').classList.contains('hidden')) return;
      closeModal();
      closeDeckImage();
      closePreview();
      closeMyDecks();
    });
  }

  function renderAll() {
    renderGrid();
    renderDeck();
  }

  // Metadata is fetched afresh so a data-only release does not need a JavaScript version bump.
  // Retry the pair if an edge cache briefly serves files from different deployments.
  async function loadCardPool() {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let metadata = null;
      try {
        const response = await fetch('data/pool-version.json', { cache: 'no-store' });
        if (response.ok) {
          const candidate = await response.json();
          if (candidate.schemaVersion === 1 && /^[a-f0-9]{64}$/.test(candidate.dataVersion)
            && Number.isSafeInteger(candidate.count) && candidate.count > 0) metadata = candidate;
        }
      } catch (e) { /* Older deployments can still load without metadata. */ }
      const response = await fetch('data/cards.json?v=' + (metadata ? metadata.dataVersion : VERSION), { cache: 'no-cache' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      // Use the original bytes for the integrity check, before parsing or reformatting JSON.
      const bytes = await response.arrayBuffer();
      const cards = JSON.parse(new TextDecoder().decode(bytes));
      if (!Array.isArray(cards) || !cards.length) throw new Error('卡表格式错误');
      let matched = !metadata || cards.length === metadata.count;
      if (metadata && typeof crypto !== 'undefined' && crypto.subtle) {
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        const hash = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
        matched = matched && hash === metadata.dataVersion;
      }
      if (matched) return { cards, metadata };
      if (attempt === 1) throw new Error('卡表版本不一致，请稍后刷新');
    }
  }

  async function boot() {
    cardThumbnails = loadCardThumbnails();
    let cards, metadata;
    try {
      ({ cards, metadata } = await loadCardPool());
    } catch (e) {
      document.body.innerHTML = `<pre style="color:#ff6b6b;padding:20px;white-space:pre-wrap">数据加载失败：${e.message}

请通过 HTTP 打开本页（不要直接双击 index.html）：
  http://127.0.0.1:8099/</pre>`;
      return;
    }
    const poolStatus = $('cardPoolStatus');
    if (poolStatus) {
      const date = metadata && /^\d{4}-\d{2}-\d{2}/.exec(metadata.updatedAt || '');
      poolStatus.textContent = metadata && metadata.latestBox
        ? `卡池：${metadata.latestBox.id} ${metadata.latestBox.name} · ${cards.length} 张` + (date ? ` · 更新于 ${date[0]}` : '')
        : `卡池：${cards.length} 张`;
    }
    state.all = cards;
    for (const c of state.all) {
      if (c.sid) state.bySid.set(Number(c.sid), c);
      state.byId.set(c.id, c);
    }
    buildStaticOptions();
    loadStore();
    if (!getPool(state.deck.poolId)) state.deck.poolId = 'theme:pcr';
    bindEvents();
    requestPersistentStorage();     // 申请持久化，降低数据被自动清理的概率
    renderAll();
    // 刷新后回到上次所在的界面（只有已选定主战者的卡组才允许直接进组卡界面）
    let savedView = 'home';
    try { savedView = localStorage.getItem('sve-view') || 'home'; } catch (e) { /* ignore */ }
    // 只有「有内容且已选主战者」的草稿才允许直接回到组卡界面
    const canResume = isDraft(state.deck) && state.deck.masterSid;
    showView(savedView === 'editor' && canResume ? 'editor' : 'home');
    updateDiag();
    console.log(`[SVE ${VERSION}] cards=${state.all.length} indexed=${state.bySid.size} pools=${POOLS.length}`);
  }

  boot();
})();
