// 配置目录与 token —— 桥和 MCP server 共用的落盘约定
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const HOME = path.join(os.homedir(), '.vcorp-chrome');
export const BRIDGE_FILE = path.join(HOME, 'bridge.json');
export const LOCK_FILE = path.join(HOME, 'bridge.lock');
export const AUDIT_FILE = path.join(HOME, 'audit.jsonl');
export const ALLOWLIST_FILE = path.join(HOME, 'allowlist.json');
export const LOG_FILE = path.join(HOME, 'bridge.log');

export const MACHINE_FILE = path.join(HOME, 'machine.json');

// 桌面完全模式的开关。只在这台电脑上用 `vcorp-chrome desktop full on|off` 改，
// 原生宿主每条命令现读一次——服务器、网页、扩展都写不到这个文件。
export const FULL_FILE = path.join(HOME, 'desktop-full.json');

export function fullMode() {
  try { return JSON.parse(fs.readFileSync(FULL_FILE, 'utf8')).on === true; } catch { return false; }
}

export function setFullMode(on) {
  ensureHome();
  if (!on) { fs.rmSync(FULL_FILE, { force: true }); return false; }
  fs.writeFileSync(FULL_FILE, JSON.stringify({ on: true, at: new Date().toISOString() }, null, 2), { mode: 0o600 });
  return true;
}

export const DEFAULT_PORT = 8899;

// 这台电脑（这个系统用户）的身份。本机 MCP 和原生宿主（native-host/）读同一个文件，
// 所以同一台电脑上的桌面设备在两条通道里是同一个设备号。第一次用时生成，之后不变。
export function machineId() {
  try {
    const id = JSON.parse(fs.readFileSync(MACHINE_FILE, 'utf8')).machineId;
    if (/^m_[0-9a-f]{16}$/.test(id)) return id;
  } catch { /* 还没有，下面生成 */ }
  ensureHome();
  const id = `m_${crypto.randomBytes(8).toString('hex')}`;
  const tmp = `${MACHINE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ machineId: id, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  try { fs.linkSync(tmp, MACHINE_FILE); } catch { /* 别的进程抢先写好了，用它的 */ }
  fs.rmSync(tmp, { force: true });
  return JSON.parse(fs.readFileSync(MACHINE_FILE, 'utf8')).machineId;
}

export const desktopDeviceId = (machine) => `desktop-${machine}`;

export function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  return HOME;
}

// 桥启动时写：端口、token、pid。token 每次启动轮换。
export function writeBridgeInfo(info) {
  ensureHome();
  const tmp = BRIDGE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, BRIDGE_FILE);
}

export function readBridgeInfo() {
  try {
    return JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

// 常数时间比较，避免 token 被计时侧信道试探出来；必须按 UTF-8 字节长度比对，
// 否则多字节字符会让 timingSafeEqual 抛出 RangeError 打崩桥进程
export function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// 审计日志：每条命令一行，出事能查。桥是唯一写入方。
export function audit(entry) {
  try {
    ensureHome();
    fs.appendFileSync(AUDIT_FILE, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n');
  } catch {
    // 审计失败不能拖垮主流程
  }
}
