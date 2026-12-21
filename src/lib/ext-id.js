// 扩展 ID 与允许来源计算（纯浏览器扩展身份，不涉及任何原生宿主或桌面能力）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Chrome 的扩展 id：公钥 DER 的 sha256 前 16 字节，每个十六进制位 0-f 映射成 a-p
export function extensionId(manifestKey) {
  const hex = crypto.createHash('sha256').update(Buffer.from(manifestKey, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

export function ourExtensionId() {
  const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  return extensionId(mf.key);
}

// 商店版的 id 是商店分配的：打商店包时 manifest.key 被剥掉（scripts/pack-extension.mjs），算不出来，只能写死
export const STORE_EXTENSION_ID = 'migojdmaegllchbambngejkclndannnf';

// 允许连桥的来源：开发者模式加载的（id 由 key 算出）、商店装的，以及通过 --allow-ext 额外放行的同源 OEM 扩展
export function allowedOrigins(id = ourExtensionId(), extra = []) {
  const extras = (Array.isArray(extra) ? extra : [extra]).flatMap((v) => String(v || '').split(',')).map((s) => s.trim()).filter(Boolean);
  for (const x of extras) {
    if (!/^[a-p]{32}$/.test(x)) throw new Error(`无效的扩展 ID：${x}（应为 32 位 a-p 小写字母）`);
  }
  return [...new Set([id, STORE_EXTENSION_ID, ...extras])].map((x) => `chrome-extension://${x}/`);
}
