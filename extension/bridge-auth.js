// 本机桥 ↔ 扩展双向 HMAC-SHA256 鉴权（Web Crypto，兼容 Service Worker 和 offscreen 文档）。
// 扩展发送 hello(nonce, HMAC(secret, 'ext', nonce, extId))，桥回 welcome(HMAC(secret, 'bridge', nonce, extId))。
// 即使本机有恶意进程抢占 8899..8903 端口，也拿不到原始 secret，更伪造不出 welcome.auth。
export const BRIDGE_SECRET_RE = /^[0-9a-f]{64}$/i;

export function randomNonce() {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function bridgeAuthProof(secret, role, nonce, extId) {
  return hmacHex(secret, `vcorp-bridge-auth:v1:${role}:${nonce}:${extId}`);
}

export async function verifyBridgeWelcome(secret, nonce, extId, gotAuth) {
  if (typeof gotAuth !== 'string' || !BRIDGE_SECRET_RE.test(gotAuth)) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const sig = new Uint8Array(32);
  for (let i = 0; i < 32; i++) sig[i] = parseInt(gotAuth.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.verify('HMAC', key, sig, enc.encode(`vcorp-bridge-auth:v1:bridge:${nonce}:${extId}`));
}
