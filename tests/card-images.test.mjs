import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const app = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const source = app.slice(app.indexOf('  const CDN_BASE'), app.indexOf('  const displayedImageUrls'));
const rawImage = () => new Response(Uint8Array.of(0xff, 0xd8, 0xff));

function imageLoader(fetch, disk = new Map(), { imageFail = false, toBlobOut = new Blob([Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)], { type: 'image/jpeg' }) } = {}) {
  let drawCount = 0;
  let putImageDataCount = 0;
  const api = vm.runInNewContext(`${source}
    ({
      cardImageBlob, cacheImageBlob, decodeGsfText, ensureJpegEoi, normalizePng,
      keys: () => [...imgBlobs.keys()],
    })
  `, {
    fetch, AbortController, Blob, Response, setTimeout, clearTimeout, atob, TextDecoder,
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    Image: class {
      naturalWidth = 200;
      naturalHeight = 300;
      set src(value) {
        queueMicrotask(() => (imageFail ? this.onerror?.() : this.onload?.()));
      }
      removeAttribute() {}
    },
    CanvasRenderingContext2D: class {},
    document: {
      createElement: () => ({
        getContext: () => ({
          drawImage() { drawCount++; },
          getImageData: () => ({ data: new Uint8ClampedArray(32 * 18 * 4) }),
          putImageData() { putImageDataCount++; },
        }),
        toBlob(cb) { cb(toBlobOut); },
      }),
    },
    location: { hostname: 'example.github.io', protocol: 'https:' },
    caches: {
      open: async () => ({
        match: async (key) => disk.get(key)?.clone(),
        put: async (key, response) => { disk.set(key, response); },
      }),
    },
  });
  return { ...api, drawCount: () => drawCount, putImageDataCount: () => putImageDataCount };
}

test('a clean original is written to persistent cache with EOI completed and reusable after reload', async () => {
  const disk = new Map();
  const first = imageLoader(async () => rawImage(), disk);
  const blob = await first.cardImageBlob('clean');
  assert.equal(blob.type, 'image/jpeg');
  assert.equal(blob.size, 5);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), Uint8Array.of(0xff, 0xd8, 0xff, 0xff, 0xd9));
  assert.equal(first.drawCount(), 0);
  assert.equal(first.putImageDataCount(), 0);
  assert.equal(disk.size, 1);
  let networkCalls = 0;
  const reloaded = imageLoader(async () => { networkCalls++; return rawImage(); }, disk);
  assert.equal((await reloaded.cardImageBlob('clean')).size, blob.size);
  assert.equal(networkCalls, 0);
});

test('decodeGsfText strips c/a/a trailing ciphertext chars cleanly and supports short synthetic fixtures', () => {
  const loader = imageLoader(async () => rawImage());
  const jpegPrefix = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const plainB64 = Buffer.from(jpegPrefix).toString('base64');
  const fakeCipherTail = 'X'.repeat(152);
  const decoded = loader.decodeGsfText(`152/a/a/${plainB64}${fakeCipherTail}`);
  assert.equal(decoded.mime, 'image/jpeg');
  assert.deepEqual(Buffer.from(decoded.bytes), Buffer.from(jpegPrefix));

  const shortFixture = loader.decodeGsfText('152/a/a/' + '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAg=');
  assert.equal(shortFixture.mime, 'image/jpeg');
  assert.equal(shortFixture.bytes[0], 0xff);
  assert.equal(shortFixture.bytes[1], 0xd8);
});

test('ensureJpegEoi appends FF D9 only when missing', () => {
  const loader = imageLoader(async () => rawImage());
  const withoutEoi = loader.ensureJpegEoi(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0));
  assert.deepEqual(Buffer.from(withoutEoi), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]));
  const withEoi = loader.ensureJpegEoi(withoutEoi);
  assert.equal(withEoi.length, withoutEoi.length);
});

test('normalizePng preserves complete PNGs, strips trailing junk, and repairs truncated IDAT', () => {
  const loader = imageLoader(async () => rawImage());
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([0, 0, 0, 13, 73, 72, 68, 82, ...new Array(13).fill(0), 0, 0, 0, 0]);
  const idatPayload = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
  const idat = Buffer.from([0, 0, 0, idatPayload.length, 73, 68, 65, 84, ...idatPayload, 0, 0, 0, 0]);
  const iend = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82]);

  const complete = loader.normalizePng(new Uint8Array(Buffer.concat([pngSig, ihdr, idat, iend])));
  assert.equal(complete.complete, true);

  const junk = Buffer.from([0xe9, 0x1c, 0x96, 0xe0, 1, 2, 3, 4]);
  const withJunk = loader.normalizePng(new Uint8Array(Buffer.concat([pngSig, ihdr, idat, junk])));
  assert.equal(withJunk.complete, false);
  assert.equal(Buffer.from(withJunk.bytes).subarray(-12).equals(iend), true);

  const truncIdat = Buffer.from([0, 0, 0, 200, 73, 68, 65, 84, ...idatPayload]);
  const repaired = loader.normalizePng(new Uint8Array(Buffer.concat([pngSig, ihdr, truncIdat])));
  assert.equal(repaired.complete, false);
  assert.equal(Buffer.from(repaired.bytes).subarray(-12).equals(iend), true);
  assert.equal(Buffer.from(repaired.bytes).readUInt32BE(pngSig.length + ihdr.length), idatPayload.length);
});

test('truncated PNG transcodes to JPEG without pixel patching and broken PNG does not get cached', async () => {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([0, 0, 0, 13, 73, 72, 68, 82, ...new Array(13).fill(0), 0, 0, 0, 0]);
  const idat = Buffer.from([0, 0, 0, 4, 73, 68, 65, 84, 1, 2, 3, 4, 0, 0, 0, 0]);
  const truncPng = new Uint8Array(Buffer.concat([pngSig, ihdr, idat]));

  const diskOk = new Map();
  const okLoader = imageLoader(async () => new Response(truncPng), diskOk);
  const okBlob = await okLoader.cardImageBlob('truncpng', '.png');
  assert.equal(okBlob.type, 'image/jpeg');
  assert.equal(okLoader.drawCount(), 1);
  assert.equal(okLoader.putImageDataCount(), 0);
  assert.equal(diskOk.size, 1);

  const diskFail = new Map();
  const failLoader = imageLoader(async () => new Response(truncPng), diskFail, { imageFail: true });
  const failedBlob = await failLoader.cardImageBlob('badpng', '.png');
  assert.equal(failedBlob, null);
  assert.equal(diskFail.size, 0);
  assert.equal(failLoader.keys().length, 0);
});

test('a scrolled-out card cancels its reader, preserving a shared original for another view', async () => {
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  let respond;
  const loader = imageLoader((url, { signal }) => {
    started(signal);
    return new Promise((resolve) => { respond = resolve; });
  });
  const controller = new AbortController();
  const grid = loader.cardImageBlob('shared', '.jpg', controller.signal);
  const preview = loader.cardImageBlob('shared');
  const upstream = await ready;
  controller.abort();
  assert.equal(await grid, null);
  assert.equal(upstream.aborted, false);
  respond(rawImage());
  assert.equal((await preview).type, 'image/jpeg');
});

test('when the last reader leaves, the original request is canceled and a later reader can retry', async () => {
  let calls = 0;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const loader = imageLoader((url, { signal }) => {
    if (++calls > 1) return Promise.resolve(rawImage());
    started(signal);
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const controller = new AbortController();
  const pending = loader.cardImageBlob('retry', '.png', controller.signal);
  const upstream = await ready;
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(upstream.aborted, true);
  assert.equal((await loader.cardImageBlob('retry', '.png')).size, 5);
  assert.equal(calls, 2);
});

test('the encoded image cache evicts the least recently used blobs', async () => {
  const loader = imageLoader(async () => { throw Error('Unexpected cache miss'); });
  const blob = { size: 10 * 1024 * 1024 };
  loader.cacheImageBlob('a.jpg', blob);
  loader.cacheImageBlob('b.jpg', blob);
  assert.equal(await loader.cardImageBlob('a'), blob);
  loader.cacheImageBlob('c.jpg', blob);
  assert.deepEqual(Array.from(loader.keys()), ['a.jpg', 'c.jpg']);
});
