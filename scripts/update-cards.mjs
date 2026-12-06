/** Run from any directory: node scripts/update-cards.mjs [--apply]. Default is read-only. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import CryptoJS from '../lib/crypto-js.js';
import {
  DISCOVERY_URL, CDN, CODEPUSH_UPDATE_CHECK_URL, CODEPUSH_BUNDLE_ENTRY, sha256, parseCsv,
  parseManifest, selectProductionServer, resourceUrl, codePushDownloadUrl, extractZipEntry,
  parseBundleResources, hasCompleteFullCardImages, buildCardsWithStats, validateCards, poolMetadata,
} from './card-pool.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_CODEPUSH_ZIP_BYTES = 48 * 1024 * 1024;
const MAX_CODEPUSH_BUNDLE_BYTES = 32 * 1024 * 1024;

// Redirects and response sizes are bounded; no authenticated requests are made.
// Never include query strings in error messages because CodePush update_check carries deployment_key.
async function downloadBuffer(url, { fetchImpl = fetch, maxBytes = MAX_BYTES, timeoutMs = 20000, validateUrl = assertUrl } = {}) {
  validateUrl(url);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new Error('Response exceeds size limit');
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    } catch (error) {
      if (attempt === 2) throw new Error(`Download failed: ${new URL(url).pathname}: ${error.message}`);
    }
  }
}

export async function downloadText(url, fetchImpl = fetch) {
  return (await downloadBuffer(url, { fetchImpl })).toString('utf8');
}

function assertUrl(url) {
  if (url !== DISCOVERY_URL) resourceUrl(url);
}

function codePushCheckUrl(url) {
  const parsed = new URL(url);
  assert(parsed.origin + parsed.pathname === CODEPUSH_UPDATE_CHECK_URL
    && !parsed.username && !parsed.password && !parsed.hash,
  'CodePush check URL is outside the approved origin');
  return parsed.href;
}

export async function fetchCodePushResources({ codePushKey, appVersion = '1.2.0', fetchImpl = fetch } = {}) {
  const checkUrl = `${CODEPUSH_UPDATE_CHECK_URL}?${new URLSearchParams({
    deployment_key: codePushKey,
    app_version: appVersion,
    client_unique_id: 'sve-deckeditor',
  })}`;
  const payload = JSON.parse((await downloadBuffer(checkUrl, {
    fetchImpl,
    maxBytes: 1024 * 1024,
    timeoutMs: 20000,
    validateUrl: codePushCheckUrl,
  })).toString('utf8'));
  const info = payload?.update_info || payload?.updateInfo;
  const downloadUrl = info?.download_url || info?.downloadUrl;
  if (!info || !(info.is_available || info.isAvailable) || !downloadUrl) {
    throw new Error('CodePush update not available');
  }
  codePushDownloadUrl(downloadUrl);
  const zipBuf = await downloadBuffer(downloadUrl, {
    fetchImpl,
    maxBytes: MAX_CODEPUSH_ZIP_BYTES,
    timeoutMs: 60000,
    validateUrl: codePushDownloadUrl,
  });
  const bundleBuf = extractZipEntry(zipBuf, CODEPUSH_BUNDLE_ENTRY, { maxBytes: MAX_CODEPUSH_BUNDLE_BYTES });
  return {
    label: info.label || null,
    packageHash: info.package_hash || info.packageHash || null,
    resources: parseBundleResources(bundleBuf.toString('utf8')),
  };
}

export async function updateCards({ root = DEFAULT_ROOT, key = process.env.SVE_TABLE_KEY,
  codePushKey = process.env.SVE_CODEPUSH_KEY, apply = false, fetchImpl = fetch,
  now = () => new Date().toISOString(), appVersion = process.env.SVE_APP_VERSION || '1.2.0' } = {}) {
  if (!key) throw new Error('SVE_TABLE_KEY is required; configure it outside the public repository');
  const cardsPath = path.join(root, 'data/cards.json');
  const metadataPath = path.join(root, 'data/pool-version.json');
  const previousText = await fs.readFile(cardsPath, 'utf8');
  const previous = JSON.parse(previousText);
  validateCards(previous);
  let previousMeta = null;
  try { previousMeta = JSON.parse(await fs.readFile(metadataPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  const server = selectProductionServer(JSON.parse(await downloadText(DISCOVERY_URL, fetchImpl)), { appVersion });
  const manifestText = await downloadText(server.manifest_all_url, fetchImpl);
  const entries = parseManifest(manifestText);
  const tableNames = ['卡牌配表Utf8Csv', 'cardMasterShortIdCsv', '卡盒配表Utf8Csv'];
  const tableResources = tableNames.map((name) => {
    const entry = entries.get('Resources.配表.' + name);
    if (!entry || entry.ext !== '.csv') throw new Error(`Missing table resource: ${name}`);
    return entry;
  });
  const tables = await Promise.all(tableResources.map(async (e) => {
    const text = await downloadText(CDN + e.hash + e.ext, fetchImpl);
    let plain;
    try {
      plain = CryptoJS.AES.decrypt(text.trim(), CryptoJS.enc.Utf8.parse(key), {
        mode: CryptoJS.mode.ECB, padding: CryptoJS.pad.Pkcs7,
      }).toString(CryptoJS.enc.Utf8);
    } catch { throw new Error(`Cannot decrypt table: ${e.name}`); }
    if (!plain || !plain.includes(',')) throw new Error(`Empty or invalid decrypted table: ${e.name}`);
    return parseCsv(plain);
  }));
  const manifestHasFullImages = hasCompleteFullCardImages(tables[0], entries);
  let bundleResources = null;
  let codePushInfo = null;
  const warnings = [];
  if (!manifestHasFullImages) {
    if (codePushKey) {
      try {
        const cp = await fetchCodePushResources({ codePushKey, appVersion: server.appVer, fetchImpl });
        bundleResources = cp.resources;
        const tableHashesMatch = tableResources.every((e) => cp.resources.get(e.name)?.hash === e.hash);
        codePushInfo = { label: cp.label, packageHash: cp.packageHash, tableHashesMatch };
        if (!tableHashesMatch) {
          warnings.push('CodePush 资源表与当前主清单配表哈希尚未同步，未覆盖的新卡将回退缩略图');
        }
      } catch (error) {
        warnings.push(`CodePush 高清图拉取失败（${error.message}），已保留旧卡高清图映射，新增卡将回退缩略图`);
      }
    } else {
      warnings.push('主清单缺少部分或全部高清卡图且未配置 SVE_CODEPUSH_KEY，已保留旧卡高清图映射，新增卡将回退缩略图');
    }
  }

  const { cards, imageStats } = buildCardsWithStats(tables[0], tables[1], entries, { bundleResources, previous });
  validateCards(cards, previous);
  const text = JSON.stringify(cards);
  const source = {
    discoveryUrl: DISCOVERY_URL, manifestUrl: server.manifest_all_url,
    manifestSha256: sha256(manifestText), platform: server.platform,
    appVersion: server.appVer, channel: server.channel,
    tables: Object.fromEntries(tableResources.map((e) => [e.name, e.hash])),
  };
  if (!manifestHasFullImages) {
    source.imageSource = imageStats.codePushFull > 0 && imageStats.preservedPrevious === 0 && imageStats.manifestThumbnail === 0
      ? (imageStats.manifestFull > 0 ? 'manifest-and-codepush' : 'codepush-full')
      : imageStats.codePushFull > 0
        ? 'codepush-mixed'
        : 'preserved-and-thumbnail';
    if (codePushInfo) source.codePush = codePushInfo;
  }
  const metadata = poolMetadata(cards, text, source, tables[2], now());
  // Do not rewrite updatedAt on an unchanged run. Source-only changes remain reviewable updates.
  const stable = (m) => m && JSON.stringify({ ...m, updatedAt: null });
  const changed = text !== previousText || stable(metadata) !== stable(previousMeta);
  const previousIds = new Set(previous.map((c) => c.id));
  const result = { changed, applied: apply && changed, count: cards.length,
    added: cards.filter((c) => !previousIds.has(c.id)).length,
    latestBox: metadata.latestBox.id, dataVersion: metadata.dataVersion,
    imageStats, warnings };
  if (apply && changed) {
    // Both candidates are validated before touching either published file. Git publishes the pair together.
    const staged = [cardsPath + '.tmp', metadataPath + '.tmp'];
    try {
      await fs.writeFile(staged[0], text);
      await fs.writeFile(staged[1], JSON.stringify(metadata, null, 2) + '\n');
      await fs.rename(staged[0], cardsPath);
      await fs.rename(staged[1], metadataPath);
    } finally {
      await Promise.all(staged.map((p) => fs.rm(p, { force: true })));
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.some((arg) => arg !== '--apply')) throw new Error('Usage: node scripts/update-cards.mjs [--apply]');
    const result = await updateCards({ apply: args.includes('--apply') });
    for (const warning of result.warnings) console.warn('Warning:', warning);
    console.log(JSON.stringify(result, null, 2));
    if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `changed=${result.applied}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = [
        `卡池检查：${result.count} 张，新增 ${result.added} 张，最新 ${result.latestBox}。${result.applied ? '已生成候选更新。' : '未写入文件。'}`,
        `图片映射统计：清单原图 ${result.imageStats.manifestFull}，CodePush 高清图 ${result.imageStats.codePushFull}，保留旧高清图 ${result.imageStats.preservedPrevious}，缩略图回退 ${result.imageStats.manifestThumbnail}。`,
        ...result.warnings.map((w) => `警告：${w}`),
      ];
      await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
    }
  } catch (error) {
    console.error('Card-pool update stopped:', error.message);
    process.exitCode = 1;
  }
}
