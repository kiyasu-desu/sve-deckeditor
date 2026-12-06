import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import CryptoJS from '../lib/crypto-js.js';
import {
  DISCOVERY_URL, PRODUCTION_API, CDN, CODEPUSH_UPDATE_CHECK_URL, CODEPUSH_DOWNLOAD_ORIGIN,
  CODEPUSH_DOWNLOAD_PREFIX, CODEPUSH_BUNDLE_ENTRY, parseCsv, parseManifest, selectProductionServer,
  resourceUrl, codePushDownloadUrl, extractZipEntry, parseBundleResources, hasFullCardImages,
  hasCompleteFullCardImages, buildCards, validateCards, themeOf, sha256,
} from '../scripts/card-pool.mjs';
import { updateCards, downloadText } from '../scripts/update-cards.mjs';

const columns = ['card_box_id', 'card_id', 'card_id_jpn', 'card_mode', 'is_evolve', 'rarity',
  'card_name', 'illustration_id', 'class', 'category_1', 'category_2', 'type', 'cost', 'attack',
  'life', 'skill_text', 'extra_text', 'link_cards', 'deckType', '备注', 'maxcount'];
const row = (overrides = {}) => Object.fromEntries(columns.map((k) => [k, ({
  card_box_id: 'BP01', card_id: 'BP01-001SC', card_id_jpn: 'BP01-001', card_mode: '基本',
  rarity: 'LG', card_name: '测试卡', class: '精灵', category_1: '随从', type: '植物族',
  cost: '1', attack: '2', life: '3', skill_text: '效果，包含逗号\n以及"引号"', ...overrides,
})[k] || '']));
const table = (rows, header = columns) => ({ header, rows });
const sids = (rows) => table(rows, ['card_id', 'short_id']);
const manifestUrl = CDN + 'shadowverse_card/manifest/test-all_manifest.manifest';
const server = { address: PRODUCTION_API, platform: 'android', appVer: '1.2.0',
  channel: 'all', isDebug: '0', server: '正式服android-1.2.0', manifest_all_url: manifestUrl };
const discovery = (items = [server]) => ({ status: 'success', items });
const image = (id, hash = 'a'.repeat(32)) => ({ name: `Resources.卡牌图片.${id.replaceAll('-', '')}Jpg`, hash, size: 100, ext: '.jpg' });
const thumbImage = (id, hash = 'b'.repeat(32)) => ({ name: `Resources.卡牌图片缩略图.${id.replaceAll('-', '')}Jpg`, hash, size: 50, ext: '.jpg' });
const imageMap = (...ids) => new Map(ids.map((id) => { const e = image(id); return [e.name, e]; }));
const baseCards = () => buildCards(table([row()]), sids([{ card_id: 'BP01-001SC', short_id: '1' }]), imageMap('BP01-001SC'));
const csv = (header, rows) => '\uFEFF' + [header, ...rows.map((r) => header.map((k) => r[k] || ''))]
  .map((r) => r.map((s) => '"' + s.replaceAll('"', '""') + '"').join(',')).join('\r\n') + '\r\n';

test('CSV handles BOM, quoted commas, embedded newlines and escaped quotes', () => {
  assert.deepEqual(parseCsv(csv(columns, [row()])), table([row()]));
  assert.throws(() => parseCsv('id,name\n1,"broken'), /Unterminated/);
  assert.throws(() => parseCsv('id,name\n1,2,3'), /width/);
  assert.throws(() => parseCsv('id,id\n1,2'), /header/);
});

test('discovery selects the exact production configuration, never a newer test server', () => {
  const payload = discovery([{ ...server, address: 'https://test.invalid', server: '测试服', manifest_all_url: CDN + 'newer' }, server]);
  assert.deepEqual(selectProductionServer(payload), server);
  assert.throws(() => selectProductionServer(discovery([{ ...server, server: '测试服' }])), /exactly one/);
  assert.throws(() => selectProductionServer(discovery([{ ...server, appVer: '9.0' }])), /exactly one/);
  assert.throws(() => selectProductionServer(discovery([server, server])), /exactly one/);
  assert.throws(() => selectProductionServer(discovery([{ ...server, manifest_all_url: 'https://other.invalid/x' }])), /approved CDN/);
  assert.throws(() => resourceUrl('https://user:pass@betasystem.gsf.netease.com/x'), /approved CDN/);
});

test('manifest rejects malformed or conflicting resources', () => {
  const line = `Resources.配表.test,${'a'.repeat(32)},10,.csv`;
  assert.equal(parseManifest(line).size, 1);
  assert.equal(parseManifest(line + '\n' + line).size, 1);
  assert.throws(() => parseManifest(line + '\n' + line.replace(',10,', ',11,')), /Conflicting/);
  assert.throws(() => parseManifest('bad,data'), /Malformed/);
});

test('theme attribution handles PR reprints and mixed-case starter boxes', () => {
  assert.equal(themeOf(row({ card_box_id: 'PR', card_id_jpn: 'CP04-048SC' })), 'pcr');
  assert.equal(themeOf(row({ card_box_id: 'CSD02b' })), 'imas');
  assert.equal(themeOf(row({ card_box_id: 'PR', type: '赛马娘·其他' })), 'uma');
  assert.equal(themeOf(row()), undefined);
});

test('known duplicate conflicts preserve the published identity; new conflicts stop', () => {
  const a = row({ card_id: 'PR-113SC', card_name: '大自然的导引', cost: '' });
  const b = { ...a, cost: '1' };
  const st = sids([{ card_id: a.card_id, short_id: '1944' }, { card_id: a.card_id, short_id: '2355' }]);
  const cards = buildCards(table([a, b]), st, imageMap(a.card_id));
  assert.equal(cards[0].sid, 2355);
  assert.equal(cards[0].cost, 1);
  assert.deepEqual(buildCards(table([b, a]), st, imageMap(a.card_id)), cards);
  assert.throws(() => buildCards(table([a, { ...b, skill_text: 'new conflict' }]), st, imageMap(a.card_id)), /conflict field/);
  assert.throws(() => buildCards(table([row(), row({ cost: '2' })]), sids([]), imageMap('BP01-001SC')), /Unreviewed duplicate/);
  const royal = row({ card_id: 'BP15-SSP08SC', card_name: '空绝篡夺·奥克托丽丝', class: '皇家护卫' });
  const nightmare = { ...royal, card_name: '爱绝沉沦·巴娜蕾卡', class: '梦魇' };
  const bp15 = buildCards(table([nightmare, royal]), sids([
    { card_id: royal.card_id, short_id: '4544' }, { card_id: royal.card_id, short_id: '4548' },
  ]), imageMap(royal.card_id));
  assert.equal(bp15[0].sid, 4548); assert.equal(bp15[0].cls, '梦魇');
});

test('validation protects old deck references, themes, IDs and image data', () => {
  const cards = baseCards();
  assert.equal(validateCards(cards).count, 1);
  assert.throws(() => validateCards(cards, [{ ...cards[0], id: 'missing' }]), /removed/);
  assert.throws(() => validateCards(cards, [{ ...cards[0], sid: 2 }]), /shortId changed/);
  assert.throws(() => validateCards(cards, [{ ...cards[0], theme: 'pcr' }]), /theme changed/);
  assert.throws(() => validateCards([{ ...cards[0], skillText: '' }], cards), /effect text removed/);
  assert.throws(() => validateCards([...cards, cards[0]]), /duplicate card ID/);
  assert.throws(() => validateCards([...cards, { ...cards[0], id: 'other' }]), /duplicate shortId/);
  assert.throws(() => validateCards([{ ...cards[0], md5: '' }]), /image mapping/);
  assert.throws(() => buildCards(table([row({ maxcount: '4' })]), sids([]), imageMap('BP01-001SC')), /Unsupported maxcount/);
  assert.throws(() => buildCards(table([row({ card_box_id: 'CP99' })]), sids([{ card_id: 'BP01-001SC', short_id: '1' }]), imageMap('BP01-001SC')), /Unreviewed theme/);
  assert.throws(() => buildCards(table([row()]), sids([]), new Map()), /Missing image/);
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sve-pool-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'data'));
  const cards = baseCards();
  const oldText = JSON.stringify(cards);
  await fs.writeFile(path.join(root, 'data/cards.json'), oldText);
  const key = 'fixture-only';
  const added = row({ card_id: 'BP20-001SC', card_box_id: 'BP20' });
  const inputs = [table([row(), added]), sids([{ card_id: 'BP01-001SC', short_id: '1' }, { card_id: added.card_id, short_id: '2' }]),
    table([{ cardbox_id: 'BP20', cardbox_name: '测试卡盒', release_day: '2026.11.5' }], ['cardbox_id', 'cardbox_name', 'release_day'])];
  const names = ['卡牌配表Utf8Csv', 'cardMasterShortIdCsv', '卡盒配表Utf8Csv'];
  const resources = inputs.map((_, i) => ({ name: 'Resources.配表.' + names[i], hash: String(i + 1).repeat(32), size: 100, ext: '.csv' }));
  const all = [...resources, image('BP01-001SC'), image(added.card_id)];
  const responses = new Map([[DISCOVERY_URL, JSON.stringify(discovery())],
    [manifestUrl, all.map((e) => [e.name, e.hash, e.size, e.ext].join(',')).join('\n')]]);
  const encrypt = (input) => CryptoJS.AES.encrypt(csv(input.header, input.rows), CryptoJS.enc.Utf8.parse(key),
    { mode: CryptoJS.mode.ECB, padding: CryptoJS.pad.Pkcs7 }).toString();
  const setTable = (index) => responses.set(CDN + resources[index].hash + '.csv', encrypt(inputs[index]));
  inputs.forEach((_, i) => setTable(i));
  const fetchImpl = async (url) => {
    assert(responses.has(url), 'Unexpected network request: ' + url);
    return new Response(responses.get(url));
  };
  return { root, key, codePushKey: '', fetchImpl, responses, inputs, setTable, oldText };
}

test('updater dry run writes nothing; apply is repeatable and metadata matches the bytes', async (t) => {
  const f = await fixture(t);
  const dry = await updateCards(f);
  assert.equal(dry.changed, true); assert.equal(dry.applied, false); assert.equal(dry.added, 1);
  assert.equal(await fs.readFile(path.join(f.root, 'data/cards.json'), 'utf8'), f.oldText);
  assert.deepEqual(await fs.readdir(path.join(f.root, 'data')), ['cards.json']);
  const first = await updateCards({ ...f, apply: true, now: () => '2026-11-08T00:00:00.000Z' });
  assert.equal(first.applied, true);
  const text = await fs.readFile(path.join(f.root, 'data/cards.json'), 'utf8');
  const metadataText = await fs.readFile(path.join(f.root, 'data/pool-version.json'), 'utf8');
  const metadata = JSON.parse(metadataText);
  assert.equal(metadata.dataVersion, sha256(text)); assert.equal(metadata.count, 2);
  const second = await updateCards({ ...f, apply: true, now: () => '2030-01-01T00:00:00.000Z' });
  assert.equal(second.changed, false); assert.equal(second.applied, false);
  assert.equal(await fs.readFile(path.join(f.root, 'data/pool-version.json'), 'utf8'), metadataText);
});

test('failed download, bad key, missing image or changed old shortId never replace published data', async (t) => {
  const f = await fixture(t);
  await assert.rejects(updateCards({ ...f, key: '', apply: true }), /SVE_TABLE_KEY/);
  await assert.rejects(updateCards({ ...f, key: 'wrong-fixture-key', apply: true }), /decrypt|decrypted/);
  f.inputs[1].rows[0].short_id = '999'; f.setTable(1);
  await assert.rejects(updateCards({ ...f, apply: true }), /shortId changed/);
  f.inputs[1].rows[0].short_id = '1'; f.setTable(1);
  f.responses.set(manifestUrl, f.responses.get(manifestUrl).split('\n').filter((l) => !l.includes('BP20001SC')).join('\n'));
  await assert.rejects(updateCards({ ...f, apply: true }), /Missing image/);
  await assert.rejects(updateCards({ ...f, apply: true, fetchImpl: async () => new Response('', { status: 503 }) }), /HTTP 503/);
  assert.equal(await fs.readFile(path.join(f.root, 'data/cards.json'), 'utf8'), f.oldText);
  assert.deepEqual(await fs.readdir(path.join(f.root, 'data')), ['cards.json']);
});

test('downloader retries transient failures and refuses redirects outside the allowlist', async () => {
  let attempts = 0;
  const text = await downloadText(DISCOVERY_URL, async (_, options) => {
    assert.equal(options.redirect, 'error');
    attempts += 1;
    return new Response(attempts === 1 ? '' : 'ok', { status: attempts === 1 ? 503 : 200 });
  });
  assert.equal(text, 'ok'); assert.equal(attempts, 2);
  await assert.rejects(downloadText('https://untrusted.invalid/'), /approved CDN/);
});

function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const { name, data, method = 8, dataDescriptor = false } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const payload = method === 0 ? raw : zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw) >>> 0;
    const flags = dataDescriptor ? 0x0808 : 0x0800;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(dataDescriptor ? 0 : crc, 14);
    lfh.writeUInt32LE(dataDescriptor ? 0 : payload.length, 18);
    lfh.writeUInt32LE(dataDescriptor ? 0 : raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    const dd = dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (dataDescriptor) {
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(payload.length, 8);
      dd.writeUInt32LE(raw.length, 12);
    }

    const cdfh = Buffer.alloc(46);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(20, 4);
    cdfh.writeUInt16LE(20, 6);
    cdfh.writeUInt16LE(flags, 8);
    cdfh.writeUInt16LE(method, 10);
    cdfh.writeUInt32LE(crc, 16);
    cdfh.writeUInt32LE(payload.length, 20);
    cdfh.writeUInt32LE(raw.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, payload, dd);
    cdParts.push(cdfh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length + dd.length;
  }
  const cd = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

function makeBundleText(resourcesObj) {
  const escaped = JSON.stringify(resourcesObj).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `var __BUNDLE_START_TIME__=0;\n__d(function(e,c,b,p,a,s,d){s.Resources=${escaped}},1219,[]);\n`;
}

test('extractZipEntry handles Store and Deflate-with-data-descriptor entries and rejects invalid inputs', () => {
  const storeZip = buildZip([{ name: CODEPUSH_BUNDLE_ENTRY, data: 'hello-store', method: 0 }]);
  assert.equal(extractZipEntry(storeZip).toString('utf8'), 'hello-store');

  const ddZip = buildZip([
    { name: 'resources/other.txt', data: 'ignore', method: 8, dataDescriptor: true },
    { name: CODEPUSH_BUNDLE_ENTRY, data: 'hello-deflate-dd', method: 8, dataDescriptor: true },
  ]);
  assert.equal(extractZipEntry(ddZip).toString('utf8'), 'hello-deflate-dd');

  assert.throws(() => extractZipEntry(ddZip, 'missing.txt'), /Missing ZIP entry/);
  assert.throws(() => extractZipEntry(ddZip, CODEPUSH_BUNDLE_ENTRY, { maxBytes: 4 }), /size limit/);
  assert.throws(() => extractZipEntry(Buffer.from('not-a-zip')), /Invalid ZIP/);
});

test('parseBundleResources and codePushDownloadUrl validate CodePush bundle data and download URLs', () => {
  const bundle = makeBundleText({
    'Resources.卡牌图片.BP01001SCJpg': 'c'.repeat(32) + '.jpg',
    'Resources.配表.卡牌配表Utf8Csv': '1'.repeat(32) + '.csv',
  });
  const parsed = parseBundleResources(bundle);
  assert.equal(parsed.get('Resources.卡牌图片.BP01001SCJpg').hash, 'c'.repeat(32));
  assert.throws(() => parseBundleResources('var x = {};'), /Expected exactly one Resources map/);
  assert.throws(() => parseBundleResources(bundle + '\n' + bundle), /Expected exactly one Resources map/);
  assert.throws(() => parseBundleResources(makeBundleText({ 'Resources.x': 'bad-hash.jpg' })), /Malformed bundle resource hash/);

  const validUrl = `${CODEPUSH_DOWNLOAD_ORIGIN}${CODEPUSH_DOWNLOAD_PREFIX}pkg123`;
  assert.equal(codePushDownloadUrl(validUrl), validUrl);
  assert.throws(() => codePushDownloadUrl('https://other.invalid/beta-code-push/pkg123'), /approved origin/);
  assert.throws(() => codePushDownloadUrl(`${CODEPUSH_DOWNLOAD_ORIGIN}/other/pkg123`), /approved origin/);
  assert.throws(() => codePushDownloadUrl(`https://user:pass@s3v2.nie.netease.com${CODEPUSH_DOWNLOAD_PREFIX}pkg123`), /approved origin/);
});

function switchFixtureToThumbnails(f, { cardIds = ['BP01-001SC', 'BP20-001SC'], bundleEntries = null, codePushKeyValue = 'cp-fixture-key-value' } = {}) {
  const names = ['卡牌配表Utf8Csv', 'cardMasterShortIdCsv', '卡盒配表Utf8Csv'];
  const resources = names.map((name, i) => ({ name: 'Resources.配表.' + name, hash: String(i + 1).repeat(32), size: 100, ext: '.csv' }));
  const thumbs = cardIds.map((id) => thumbImage(id));
  const thumbManifest = [...resources, ...thumbs].map((e) => [e.name, e.hash, e.size, e.ext].join(',')).join('\n');
  f.responses.set(manifestUrl, thumbManifest);

  const checkUrl = `${CODEPUSH_UPDATE_CHECK_URL}?${new URLSearchParams({
    deployment_key: codePushKeyValue,
    app_version: '1.2.0',
    client_unique_id: 'sve-deckeditor',
  })}`;
  const downloadUrl = `${CODEPUSH_DOWNLOAD_ORIGIN}${CODEPUSH_DOWNLOAD_PREFIX}lt3g-fixture`;
  if (bundleEntries) {
    const zip = buildZip([{ name: CODEPUSH_BUNDLE_ENTRY, data: makeBundleText(bundleEntries), method: 8, dataDescriptor: true }]);
    f.responses.set(checkUrl, JSON.stringify({
      update_info: { download_url: downloadUrl, is_available: true, label: 'v226', package_hash: 'd'.repeat(64) },
    }));
    f.responses.set(downloadUrl, zip);
  }
  return { checkUrl, downloadUrl, resources };
}

test('thumbnail-only manifest uses CodePush full-res images for old and new cards and stays idempotent', async (t) => {
  const f = await fixture(t);
  const cpKey = 'cp-fixture-key-value';
  const bundleObj = {
    'Resources.配表.卡牌配表Utf8Csv': '1'.repeat(32) + '.csv',
    'Resources.配表.cardMasterShortIdCsv': '2'.repeat(32) + '.csv',
    'Resources.配表.卡盒配表Utf8Csv': '3'.repeat(32) + '.csv',
    'Resources.卡牌图片.BP01001SCJpg': 'c'.repeat(32) + '.jpg',
    'Resources.卡牌图片.BP20001SCJpg': 'e'.repeat(32) + '.jpg',
  };
  switchFixtureToThumbnails(f, { bundleEntries: bundleObj, codePushKeyValue: cpKey });
  assert.equal(hasFullCardImages(parseManifest(f.responses.get(manifestUrl))), false);

  const first = await updateCards({ ...f, codePushKey: cpKey, apply: true, now: () => '2026-12-06T00:00:00.000Z' });
  assert.equal(first.applied, true);
  assert.equal(first.warnings.length, 0);
  assert.deepEqual(first.imageStats, { manifestFull: 0, codePushFull: 2, preservedPrevious: 0, manifestThumbnail: 0 });
  const cards = JSON.parse(await fs.readFile(path.join(f.root, 'data/cards.json'), 'utf8'));
  assert.equal(cards.find((c) => c.id === 'BP01-001SC').md5, 'c'.repeat(32));
  assert.equal(cards.find((c) => c.id === 'BP20-001SC').md5, 'e'.repeat(32));
  const meta = JSON.parse(await fs.readFile(path.join(f.root, 'data/pool-version.json'), 'utf8'));
  assert.equal(meta.source.imageSource, 'codepush-full');
  assert.deepEqual(meta.source.codePush, { label: 'v226', packageHash: 'd'.repeat(64), tableHashesMatch: true });

  const second = await updateCards({ ...f, codePushKey: cpKey, apply: true, now: () => '2026-12-07T00:00:00.000Z' });
  assert.equal(second.changed, false);
  assert.equal(second.applied, false);
});

test('thumbnail-only manifest without codePushKey preserves existing HD images and falls back for new cards', async (t) => {
  const f = await fixture(t);
  switchFixtureToThumbnails(f);
  const res = await updateCards({ ...f, codePushKey: '', apply: true, now: () => '2026-12-06T00:00:00.000Z' });
  assert.equal(res.applied, true);
  assert.equal(res.warnings.length, 1);
  assert.deepEqual(res.imageStats, { manifestFull: 0, codePushFull: 0, preservedPrevious: 1, manifestThumbnail: 1 });
  const cards = JSON.parse(await fs.readFile(path.join(f.root, 'data/cards.json'), 'utf8'));
  assert.equal(cards.find((c) => c.id === 'BP01-001SC').md5, 'a'.repeat(32));
  assert.equal(cards.find((c) => c.id === 'BP20-001SC').md5, 'b'.repeat(32));

  f.responses.set(manifestUrl, f.responses.get(manifestUrl).split('\n').filter((l) => !l.includes('BP20001SC')).join('\n'));
  await assert.rejects(updateCards({ ...f, codePushKey: '', apply: true }), /Missing image/);
});

test('CodePush failure falls back safely without leaking codePushKey in warnings', async (t) => {
  const f = await fixture(t);
  const cpKey = 'sensitive-cp-key-12345';
  const { checkUrl } = switchFixtureToThumbnails(f, { bundleEntries: {}, codePushKeyValue: cpKey });
  const baseFetch = f.fetchImpl;
  const failingFetch = async (url, opts) => {
    if (url === checkUrl) return new Response('error', { status: 503 });
    return baseFetch(url, opts);
  };
  const res = await updateCards({ ...f, codePushKey: cpKey, fetchImpl: failingFetch, apply: true, now: () => '2026-12-06T00:00:00.000Z' });
  assert.equal(res.applied, true);
  assert.equal(res.warnings.length, 1);
  assert(!res.warnings[0].includes(cpKey), 'Warning must never leak deployment key');
  assert.deepEqual(res.imageStats, { manifestFull: 0, codePushFull: 0, preservedPrevious: 1, manifestThumbnail: 1 });
});

test('lagging CodePush temporarily falls back to thumbnail for new cards and upgrades once CodePush syncs', async (t) => {
  const f = await fixture(t);
  const cpKey = 'cp-fixture-key-value';
  const oldBundleObj = {
    'Resources.配表.卡牌配表Utf8Csv': '9'.repeat(32) + '.csv',
    'Resources.卡牌图片.BP01001SCJpg': 'a'.repeat(32) + '.jpg',
  };
  const { downloadUrl } = switchFixtureToThumbnails(f, { bundleEntries: oldBundleObj, codePushKeyValue: cpKey });

  const lagRun = await updateCards({ ...f, codePushKey: cpKey, apply: true, now: () => '2026-12-06T00:00:00.000Z' });
  assert.equal(lagRun.applied, true);
  assert.equal(lagRun.warnings.length, 1);
  assert.deepEqual(lagRun.imageStats, { manifestFull: 0, codePushFull: 1, preservedPrevious: 0, manifestThumbnail: 1 });
  let cards = JSON.parse(await fs.readFile(path.join(f.root, 'data/cards.json'), 'utf8'));
  assert.equal(cards.find((c) => c.id === 'BP20-001SC').md5, 'b'.repeat(32));

  const syncedBundleObj = {
    'Resources.配表.卡牌配表Utf8Csv': '1'.repeat(32) + '.csv',
    'Resources.配表.cardMasterShortIdCsv': '2'.repeat(32) + '.csv',
    'Resources.配表.卡盒配表Utf8Csv': '3'.repeat(32) + '.csv',
    'Resources.卡牌图片.BP01001SCJpg': 'a'.repeat(32) + '.jpg',
    'Resources.卡牌图片.BP20001SCJpg': 'e'.repeat(32) + '.jpg',
  };
  f.responses.set(downloadUrl, buildZip([{ name: CODEPUSH_BUNDLE_ENTRY, data: makeBundleText(syncedBundleObj), method: 8, dataDescriptor: true }]));
  const syncRun = await updateCards({ ...f, codePushKey: cpKey, apply: true, now: () => '2026-12-06T06:00:00.000Z' });
  assert.equal(syncRun.applied, true);
  assert.equal(syncRun.warnings.length, 0);
  assert.deepEqual(syncRun.imageStats, { manifestFull: 0, codePushFull: 2, preservedPrevious: 0, manifestThumbnail: 0 });
  cards = JSON.parse(await fs.readFile(path.join(f.root, 'data/cards.json'), 'utf8'));
  assert.equal(cards.find((c) => c.id === 'BP20-001SC').md5, 'e'.repeat(32));
});

test('incomplete mixed manifest still fetches CodePush for cards missing full-res entries', async (t) => {
  const f = await fixture(t);
  const cpKey = 'cp-fixture-key-value';
  const bundleObj = {
    'Resources.配表.卡牌配表Utf8Csv': '1'.repeat(32) + '.csv',
    'Resources.配表.cardMasterShortIdCsv': '2'.repeat(32) + '.csv',
    'Resources.配表.卡盒配表Utf8Csv': '3'.repeat(32) + '.csv',
    'Resources.卡牌图片.BP01001SCJpg': 'a'.repeat(32) + '.jpg',
    'Resources.卡牌图片.BP20001SCJpg': 'e'.repeat(32) + '.jpg',
  };
  const { resources } = switchFixtureToThumbnails(f, { bundleEntries: bundleObj, codePushKeyValue: cpKey });
  const mixedManifest = [...resources, image('BP01-001SC'), thumbImage('BP20-001SC')]
    .map((e) => [e.name, e.hash, e.size, e.ext].join(','))
    .join('\n');
  f.responses.set(manifestUrl, mixedManifest);

  const parsedEntries = parseManifest(mixedManifest);
  assert.equal(hasFullCardImages(parsedEntries), true);
  assert.equal(hasCompleteFullCardImages(f.inputs[0], parsedEntries), false);

  const res = await updateCards({ ...f, codePushKey: cpKey, apply: true, now: () => '2026-12-06T00:00:00.000Z' });
  assert.equal(res.applied, true);
  assert.equal(res.warnings.length, 0);
  assert.deepEqual(res.imageStats, { manifestFull: 1, codePushFull: 1, preservedPrevious: 0, manifestThumbnail: 0 });
  const cards = JSON.parse(await fs.readFile(path.join(f.root, 'data/cards.json'), 'utf8'));
  assert.equal(cards.find((c) => c.id === 'BP01-001SC').md5, 'a'.repeat(32));
  assert.equal(cards.find((c) => c.id === 'BP20-001SC').md5, 'e'.repeat(32));
  const meta = JSON.parse(await fs.readFile(path.join(f.root, 'data/pool-version.json'), 'utf8'));
  assert.equal(meta.source.imageSource, 'manifest-and-codepush');

  const second = await updateCards({ ...f, codePushKey: cpKey, apply: true, now: () => '2026-12-07T00:00:00.000Z' });
  assert.equal(second.changed, false);
  assert.equal(second.applied, false);
});
