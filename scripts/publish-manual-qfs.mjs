#!/usr/bin/env node
// 打包手动安装扩展包（默认 vcorp-chrome + 可选 OEM 变体）并推送到 MinIO/S3（如 https://qfs.vcorp.ai），
// 上传完成后通过 HMAC-SHA256 签名 webhook 通知线上服务端立即刷新本地缓存（无需轮询）。
//
// 环境变量 / CLI 参数：
//   QFS_S3_ENDPOINT            MinIO/S3 地址，如 https://qfs.vcorp.ai
//   QFS_S3_BUCKET              存储桶名，如 releases
//   QFS_S3_PREFIX              对象前缀（默认 ext）
//   QFS_S3_REGION              签名区域（默认 us-east-1）
//   QFS_S3_ACCESS_KEY          MinIO Service Account Access Key
//   QFS_S3_SECRET_KEY          MinIO Service Account Secret Key
//   OEM_EXT_TARGETS            （可选）JSON 数组，每项 { "name", "origin", "key" }
//   EXT_REFRESH_WEBHOOK_URLS   （可选）逗号或换行分隔的 webhook 地址，如 https://maker.vcorp.ai/api/webhooks/ext-release
//   EXT_REFRESH_WEBHOOK_SECRET （可选）HMAC-SHA256 webhook 密钥（配合 EXT_REFRESH_WEBHOOK_URLS）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { packExtension } from './pack-extension.mjs';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

export function encodeS3Path(key) {
  return key.split('/').map(seg => encodeURIComponent(seg)).join('/');
}

/**
 * 生成 AWS Signature Version 4 的 PUT 请求头（path-style，兼容所有 MinIO 版本）。
 */
export function signS3Put({ endpoint, bucket, key, body, contentType, cacheControl, accessKey, secretKey, region = 'us-east-1', now = new Date() }) {
  const base = endpoint.replace(/\/+$/, '');
  const cleanKey = key.replace(/^\/+/, '');
  const url = new URL(`${base}/${encodeURIComponent(bucket)}/${encodeS3Path(cleanKey)}`);

  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const amzDate = iso; // YYYYMMDDTHHMMSSZ
  const dateStamp = iso.slice(0, 8);
  const payloadHash = sha256Hex(body);

  const headers = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) headers['content-type'] = contentType;
  if (cacheControl) headers['cache-control'] = cacheControl;

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map(k => `${k}:${String(headers[k]).trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    'PUT',
    url.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const reqHeaders = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (contentType) reqHeaders['content-type'] = contentType;
  if (cacheControl) reqHeaders['cache-control'] = cacheControl;

  return { url: url.toString(), headers: reqHeaders };
}

export async function s3PutObject(opts) {
  const { url, headers } = signS3Put(opts);
  const res = await fetch(url, {
    method: 'PUT',
    headers,
    body: opts.body,
    signal: AbortSignal.timeout(opts.timeoutMs || 60_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`S3 PUT ${url} 失败（HTTP ${res.status}）：${text.slice(0, 300)}`);
  }
  return { url, status: res.status };
}

export function signWebhookBody(rawBody, secret) {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export async function sendWebhook(url, payload, secret, { retries = 2, retryDelayMs = 1500, timeoutMs = 30_000 } = {}) {
  const rawBody = JSON.stringify(payload);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'x-ext-event': 'ext.release',
    'user-agent': 'vcorp-chrome-release/1',
  };
  if (secret) headers['x-ext-signature'] = signWebhookBody(rawBody, secret);

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text().catch(() => '');
      if (res.ok) return { url, status: res.status, body: text };
      lastErr = new Error(`Webhook ${url} 返回 HTTP ${res.status}：${text.slice(0, 300)}`);
      // 4xx 为配置/签名错误，不重试
      if (res.status >= 400 && res.status < 500) throw lastErr;
    } catch (err) {
      lastErr = err;
      if (err?.message?.includes('返回 HTTP 4')) throw err;
    }
    if (attempt < retries) await new Promise(r => setTimeout(r, retryDelayMs * (attempt + 1)));
  }
  throw lastErr;
}

export function parseOemTargets(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const parsed = JSON.parse(s);
  if (!Array.isArray(parsed)) throw new Error('OEM_EXT_TARGETS 必须是 JSON 数组');
  return parsed.map((item, i) => {
    if (!item || typeof item !== 'object') throw new Error(`OEM_EXT_TARGETS[${i}] 必须是对象`);
    if (!item.name || !item.origin || !item.key) {
      throw new Error(`OEM_EXT_TARGETS[${i}] 缺少 name / origin / key`);
    }
    return { name: String(item.name).trim(), origin: String(item.origin).trim(), key: String(item.key).trim() };
  });
}

export function parseWebhookUrls(raw) {
  return String(raw || '')
    .split(/[\r\n,]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

export async function publishManualToQfs(cfg) {
  const endpoint = (cfg.endpoint || '').trim().replace(/\/+$/, '');
  const bucket = (cfg.bucket || '').trim();
  const prefix = (cfg.prefix || 'ext').trim().replace(/^\/+|\/+$/g, '');
  const region = (cfg.region || 'us-east-1').trim();
  const accessKey = (cfg.accessKey || '').trim();
  const secretKey = (cfg.secretKey || '').trim();
  const dryRun = Boolean(cfg.dryRun);

  if (!dryRun) {
    const missing = [];
    if (!endpoint) missing.push('QFS_S3_ENDPOINT');
    if (!bucket) missing.push('QFS_S3_BUCKET');
    if (!accessKey) missing.push('QFS_S3_ACCESS_KEY');
    if (!secretKey) missing.push('QFS_S3_SECRET_KEY');
    if (missing.length) throw new Error(`缺少 MinIO/S3 上传配置：${missing.join(', ')}`);
  }

  const targets = [
    {}, // 默认 vcorp-chrome
    ...parseOemTargets(cfg.oemTargets),
  ];

  const publishedAt = new Date().toISOString();
  const manifests = [];

  for (const t of targets) {
    const packed = packExtension({
      ...t,
      ...(cfg.outDir ? { outDir: cfg.outDir } : {}),
    });
    const zipBuf = fs.readFileSync(packed.manualZip);
    const sha256 = sha256Hex(zipBuf);
    const versionedFile = path.basename(packed.manualZip);
    const latestAliasFile = `${packed.name}-manual.zip`;
    const manifest = {
      name: packed.name,
      version: packed.version,
      extId: packed.manualExtId,
      file: versionedFile,
      size: zipBuf.length,
      sha256,
      publishedAt,
    };
    manifests.push(manifest);

    const keyBase = prefix ? `${prefix}/${packed.name}` : packed.name;
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    if (dryRun) {
      console.log(`[dry-run] ${packed.name} v${packed.version} (${Math.round(zipBuf.length / 1024)} KB, sha256=${sha256.slice(0, 12)}…)`);
      continue;
    }

    // 1. 先上传不可变版本包和固定别名包
    await s3PutObject({
      endpoint,
      bucket,
      key: `${keyBase}/${versionedFile}`,
      body: zipBuf,
      contentType: 'application/zip',
      cacheControl: 'public, max-age=31536000, immutable',
      accessKey,
      secretKey,
      region,
    });
    await s3PutObject({
      endpoint,
      bucket,
      key: `${keyBase}/${latestAliasFile}`,
      body: zipBuf,
      contentType: 'application/zip',
      cacheControl: 'no-cache',
      accessKey,
      secretKey,
      region,
    });
    // 2. 最后原子覆盖 latest.json，避免消费者读到新版本却 404
    await s3PutObject({
      endpoint,
      bucket,
      key: `${keyBase}/latest.json`,
      body: manifestBuf,
      contentType: 'application/json; charset=utf-8',
      cacheControl: 'no-cache, max-age=0',
      accessKey,
      secretKey,
      region,
    });
    console.log(`已上传 ${packed.name} v${packed.version} (${Math.round(zipBuf.length / 1024)} KB) → ${endpoint}/${bucket}/${keyBase}/latest.json`);
  }

  const webhookUrls = parseWebhookUrls(cfg.webhookUrls);
  const webhookResults = [];
  if (!dryRun && webhookUrls.length > 0) {
    const payload = {
      event: 'ext.release',
      version: manifests[0]?.version || '',
      publishedAt,
      targets: manifests,
    };
    const failures = [];
    for (const url of webhookUrls) {
      try {
        const r = await sendWebhook(url, payload, (cfg.webhookSecret || '').trim());
        webhookResults.push(r);
        console.log(`Webhook 通知成功：${url} (HTTP ${r.status})`);
      } catch (err) {
        failures.push(err.message);
        console.error(`Webhook 通知失败：${err.message}`);
      }
    }
    if (failures.length) {
      throw new Error(`部分 webhook 通知失败：\n${failures.join('\n')}`);
    }
  }

  return { manifests, webhookResults };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少值`);
      return argv[++i];
    };
    if (a === '--endpoint') out.endpoint = next();
    else if (a === '--bucket') out.bucket = next();
    else if (a === '--prefix') out.prefix = next();
    else if (a === '--region') out.region = next();
    else if (a === '--out-dir') out.outDir = next();
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log([
      '用法：node scripts/publish-manual-qfs.mjs [--dry-run] [--endpoint URL] [--bucket NAME] [--prefix ext]',
      '环境变量：QFS_S3_ENDPOINT, QFS_S3_BUCKET, QFS_S3_PREFIX, QFS_S3_REGION, QFS_S3_ACCESS_KEY, QFS_S3_SECRET_KEY,',
      '          OEM_EXT_TARGETS, EXT_REFRESH_WEBHOOK_URLS, EXT_REFRESH_WEBHOOK_SECRET',
    ].join('\n'));
    process.exit(0);
  }
  await publishManualToQfs({
    endpoint: cli.endpoint ?? process.env.QFS_S3_ENDPOINT,
    bucket: cli.bucket ?? process.env.QFS_S3_BUCKET,
    prefix: cli.prefix ?? process.env.QFS_S3_PREFIX ?? 'ext',
    region: cli.region ?? process.env.QFS_S3_REGION ?? 'us-east-1',
    accessKey: process.env.QFS_S3_ACCESS_KEY,
    secretKey: process.env.QFS_S3_SECRET_KEY,
    oemTargets: process.env.OEM_EXT_TARGETS,
    webhookUrls: process.env.EXT_REFRESH_WEBHOOK_URLS,
    webhookSecret: process.env.EXT_REFRESH_WEBHOOK_SECRET,
    outDir: cli.outDir,
    dryRun: cli.dryRun,
  });
}
