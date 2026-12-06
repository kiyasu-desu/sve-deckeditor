/**
 * 卡组编辑器静态服务器（无依赖）。
 *
 * 除静态文件外，还提供卡图代理：
 *   GET /img/<md5>.jpg  →  本地缓存命中则直接返回，否则回源网易 CDN 并落盘缓存。
 * 这样浏览器只访问本地，避免直连内测域名可能出现的解析/证书/网络问题，
 * 第二次加载起即为本地读取，滚动不再卡。
 *
 * 用法: node serve.mjs   （PORT 环境变量可改端口，默认 8099）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.dirname(path.resolve(process.argv[1] || '.'));
const PORT = Number(process.env.PORT || 8099);
const CACHE_DIR = path.join(ROOT, '.imgcache', 'img-v2');
const CDN = 'https://betasystem.gsf.netease.com/';

fs.mkdirSync(CACHE_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

let cacheHits = 0;
let cacheMiss = 0;

/**
 * GSF 的图片资源并不是真正的图片文件：
 *   文件内容 = base64 文本 → 解码后 = [若干字节资源前缀] + [真正的 JPEG 或 PNG]
 * 两种格式都要认（BP14/BP15/ECP01 等新卡盒的资源就是 PNG）。
 * 返回 { buf, mime }。
 */
const JPEG_MAGIC = Buffer.from([0xFF, 0xD8, 0xFF]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const PNG_END = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function ensureJpegEoi(buf) {
  if (buf.length >= 2 && buf[buf.length - 2] === 0xFF && buf[buf.length - 1] === 0xD9) return buf;
  return Buffer.concat([buf, Buffer.from([0xFF, 0xD9])]);
}

function normalizePng(buf) {
  if (buf.length < PNG_MAGIC.length || !buf.subarray(0, 8).equals(PNG_MAGIC)) return buf;
  let pos = 8;
  let hasPixels = false;
  while (pos + 8 <= buf.length) {
    const typeBuf = buf.subarray(pos + 4, pos + 8);
    if (!/^[A-Za-z]{4}$/.test(typeBuf.toString('ascii'))) break;
    const size = buf.readUInt32BE(pos);
    const type = typeBuf.toString('ascii');
    const end = pos + 12 + size;
    if (end > buf.length) {
      if (type === 'IDAT') {
        const pixels = buf.subarray(pos + 8);
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(pixels.length, 0);
        const chunk = Buffer.concat([typeBuf, pixels]);
        const crcBuf = Buffer.allocUnsafe(4);
        crcBuf.writeUInt32BE(crc32(chunk), 0);
        return Buffer.concat([buf.subarray(0, pos), lenBuf, chunk, crcBuf, PNG_END]);
      }
      break;
    }
    if (type === 'IEND') return buf.subarray(0, end);
    if (type === 'IDAT') hasPixels = true;
    pos = end;
  }
  return hasPixels ? Buffer.concat([buf.subarray(0, pos), PNG_END]) : buf;
}

function sniff(buf) {
  if (buf.length > 3 && buf.subarray(0, 3).equals(JPEG_MAGIC)) return { buf: ensureJpegEoi(buf), mime: 'image/jpeg' };
  if (buf.length > 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) return { buf: normalizePng(buf), mime: 'image/png' };
  return null;
}

function decodeGsfImage(buf) {
  const direct = sniff(buf);
  if (direct) return direct;                       // 已是标准图片
  try {
    const txt = buf.toString('ascii').trim();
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
    const pngAt = source.indexOf('iVBORw0KGgo');      // PNG 的 base64 开头
    const jpgAt = source.indexOf('/9j/');             // JPEG 的 base64 开头
    let at = -1;
    let mime = 'image/png';
    if (pngAt >= 0 && (jpgAt < 0 || pngAt < jpgAt)) { at = pngAt; mime = 'image/png'; }
    else if (jpgAt >= 0) { at = jpgAt; mime = 'image/jpeg'; }
    if (at < 0) return { buf, mime: 'application/octet-stream' };

    let b64 = source.slice(at).replace(/[^A-Za-z0-9+/=]/g, '');
    if (strippedTail) {
      b64 = b64.replace(/=/g, '');
      b64 = b64.slice(0, b64.length - (b64.length % 4));
    }
    const bin = Buffer.from(b64, 'base64');
    const got = sniff(bin);
    return got || { buf: bin, mime };
  } catch (e) {
    return { buf, mime: 'application/octet-stream' };
  }
}

function sendImage(res, file) {
  const buf = fs.readFileSync(file);
  const { mime } = sniff(buf) || { mime: 'image/jpeg' };
  res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=604800' });
  res.end(buf);
}

async function imageProxy(res, md5, ext) {
  if (!/^[0-9a-f]{32}$/.test(md5)) {
    res.writeHead(400, { 'content-type': 'text/plain' }).end('bad md5');
    return;
  }
  const cached = path.join(CACHE_DIR, `${md5}${ext === '.png' ? '.png' : '.jpg'}`);
  if (fs.existsSync(cached)) {
    cacheHits += 1;
    sendImage(res, cached);
    return;
  }
  cacheMiss += 1;
  // 部分卡图在 CDN 上是 .png，按「指定扩展名 → jpg → png」依次尝试
  const exts = [...new Set([ext, '.jpg', '.png'].filter(Boolean))];
  try {
    for (const e of exts) {
      const r = await fetch(`${CDN}${md5}${e}`);
      if (!r.ok) continue;
      const { buf, mime } = decodeGsfImage(Buffer.from(await r.arrayBuffer()));
      fs.writeFileSync(cached, buf);
      res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=604800' });
      res.end(buf);
      if (cacheMiss % 50 === 0) {
        console.log(`[img] fetched ${cacheMiss} (cached ${cacheHits})`);
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('cdn 404 (tried ' + exts.join(' ') + ')');
  } catch (e) {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }).end('cdn error: ' + e.message);
  }
}

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent((req.url || '/').split('?')[0]);

  if (rel.startsWith('/img/')) {
    const tail = rel.slice(5);
    const dot = tail.lastIndexOf('.');
    const md5 = dot > 0 ? tail.slice(0, dot) : tail;
    const ext = dot > 0 ? tail.slice(dot).toLowerCase() : '';
    imageProxy(res, md5, ext === '.png' ? '.png' : '.jpg');
    return;
  }

  const file = path.join(ROOT, rel === '/' ? 'index.html' : rel);
  if (!path.resolve(file).startsWith(path.resolve(ROOT))) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 not found: ' + rel);
      return;
    }
    const ext = path.extname(file).toLowerCase();
    // data/ 下的 json 与页面代码（html/css/js）都随版本变化，必须每次校验；
    // 只有图片可以长缓存。
    const noStore = ext === '.html' || ext === '.css' || ext === '.js' || ext === '.json';
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': noStore ? 'no-cache, no-store, must-revalidate' : 'public, max-age=604800',
    });
    fs.createReadStream(file).pipe(res);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[SVE deck editor] http://127.0.0.1:${PORT}/`);
  console.log(`root:  ${ROOT}`);
  console.log(`cache: ${CACHE_DIR}`);
});
