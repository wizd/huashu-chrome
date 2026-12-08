import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  signS3Put,
  signWebhookBody,
  parseOemTargets,
  parseWebhookUrls,
  publishManualToQfs,
} from '../scripts/publish-manual-qfs.mjs';

test('signS3Put builds valid SigV4 path-style request', () => {
  const { url, headers } = signS3Put({
    endpoint: 'https://qfs.vcorp.ai/',
    bucket: 'releases',
    key: 'ext/vcorp-chrome/latest.json',
    body: Buffer.from('{"ok":true}'),
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'no-cache',
    accessKey: 'AKIAEXAMPLE',
    secretKey: 'SECRETEXAMPLE',
    region: 'us-east-1',
    now: new Date('2026-12-08T01:02:03.000Z'),
  });
  assert.equal(url, 'https://qfs.vcorp.ai/releases/ext/vcorp-chrome/latest.json');
  assert.equal(headers['x-amz-date'], '20261208T010203Z');
  assert.match(headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261208\/us-east-1\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
});

test('parseOemTargets & parseWebhookUrls', () => {
  assert.deepEqual(parseOemTargets(''), []);
  assert.deepEqual(
    parseOemTargets(JSON.stringify([{ name: 'hseri-chrome', origin: 'https://maker.hseri.com', key: 'AAA' }])),
    [{ name: 'hseri-chrome', origin: 'https://maker.hseri.com', key: 'AAA' }],
  );
  assert.deepEqual(
    parseWebhookUrls('https://maker.vcorp.ai/api/webhooks/ext-release,\n https://maker.hseri.com/api/webhooks/ext-release '),
    ['https://maker.vcorp.ai/api/webhooks/ext-release', 'https://maker.hseri.com/api/webhooks/ext-release'],
  );
});

test('publishManualToQfs uploads versioned zip before latest.json and fires signed webhook', async () => {
  const uploads = [];
  const webhooks = [];
  const secret = 'test-webhook-secret-123';

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.method === 'PUT') {
      uploads.push({
        path: req.url,
        contentType: req.headers['content-type'],
        cacheControl: req.headers['cache-control'],
        auth: req.headers.authorization,
        body,
      });
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/api/webhooks/ext-release') {
      webhooks.push({
        event: req.headers['x-ext-event'],
        signature: req.headers['x-ext-signature'],
        rawBody: body.toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-qfs-test-'));

  try {
    const pkgVer = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    const result = await publishManualToQfs({
      endpoint: base,
      bucket: 'releases',
      prefix: 'ext',
      accessKey: 'minio-ak',
      secretKey: 'minio-sk',
      webhookUrls: `${base}/api/webhooks/ext-release`,
      webhookSecret: secret,
      outDir,
    });

    assert.equal(result.manifests.length, 1);
    assert.equal(result.manifests[0].name, 'vcorp-chrome');
    assert.equal(result.manifests[0].version, pkgVer);

    // 上传顺序：版本化 zip -> 别名 zip -> latest.json
    assert.deepEqual(uploads.map(u => u.path), [
      `/releases/ext/vcorp-chrome/vcorp-chrome-${pkgVer}-manual.zip`,
      '/releases/ext/vcorp-chrome/vcorp-chrome-manual.zip',
      '/releases/ext/vcorp-chrome/latest.json',
    ]);
    assert.match(uploads[0].auth, /^AWS4-HMAC-SHA256 /);
    assert.equal(uploads[0].cacheControl, 'public, max-age=31536000, immutable');
    assert.equal(uploads[2].cacheControl, 'no-cache, max-age=0');

    const latest = JSON.parse(uploads[2].body.toString('utf8'));
    const zipSha = crypto.createHash('sha256').update(uploads[0].body).digest('hex');
    assert.equal(latest.sha256, zipSha);
    assert.equal(latest.size, uploads[0].body.length);
    assert.equal(latest.extId, 'jmhgdchbmnppmgnkjbphomihijnjbiaj');

    // Webhook 签名与载荷校验
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0].event, 'ext.release');
    assert.equal(webhooks[0].signature, signWebhookBody(webhooks[0].rawBody, secret));
    const hookPayload = JSON.parse(webhooks[0].rawBody);
    assert.equal(hookPayload.event, 'ext.release');
    assert.equal(hookPayload.version, pkgVer);
    assert.equal(hookPayload.targets[0].sha256, zipSha);
  } finally {
    server.close();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
