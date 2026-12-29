'use strict';

/**
 * 游戏目录探测（1.4.0.0 起日志搬家了）
 *
 * 旧版本（≤1.3.5.1）把日志写在 `文档\Escape from Tarkov\Logs`；
 * 1.4.0.0（Steam 版 / 新安装器）改写到 **游戏安装目录\build\Logs**。
 * 上游原来的探测只碰了注册表卸载项 + 几个写死的路径：
 *   - Steam 装在别的盘（例如 E:\SteamLibrary\steamapps\common\Escape from Tarkov）时找不到；
 *   - 找到 Documents 下的旧目录（已存在但不再更新）就停手，不会继续找真正在写的那个。
 *
 * 这里把"候选路径怎么来、怎么挑"拆成纯函数（便于单测），
 * 真正的注册表/文件系统探测保留在 main.js 的 detectGameDirs()。
 */
const fs = require('fs');
const path = require('path');

/** 会话目录名：log_2026.12.29_13-57-36_1.4.0.0.49581（也兼容改过命名、但里面有 application_*.log 的目录） */
const SESSION_DIR_RE = /^log_/;

/**
 * 解析 Steam 的 libraryfolders.vdf，返回所有库根目录（如 `E:\SteamLibrary`）。
 * vdf 是 Valve 的 keyvalues 文本，只关心 `"path"  "E:\\SteamLibrary"` 这一行。
 * 新旧两种格式都兼容（老格式是 `"1"  "D:\\SteamLibrary"` 这种以序号为键的行）。
 */
function parseSteamLibraryFolders(text) {
  const out = [];
  if (!text) return out;
  const add = (raw) => {
    const p = String(raw || '').replace(/\\\\/g, '\\').trim();
    if (!p) return;
    // 只要像路径的值（盘符开头或 / 开头）；libraryfolders.vdf 里 "apps" 段的数字键值不算
    if (!/^[A-Za-z]:[\\/]/.test(p) && !/^\//.test(p)) return;
    if (!out.some((x) => x.toLowerCase() === p.toLowerCase())) out.push(p);
  };
  for (const line of String(text).split(/\r?\n/)) {
    // 新格式： "path"  "E:\\SteamLibrary"；老格式： "1"  "D:\\SteamLibrary"
    const m = line.match(/^\s*"(?:path|\d+)"\s+"([^"]+)"/i);
    if (m) add(m[1]);
  }
  return out;
}

/**
 * 从 Steam 库根目录列表拼出 EFT 的可能安装根目录：
 *   Steam 库根 -> steamapps/common/Escape from Tarkov（以及 build/ 下的那种嵌套）
 */
function steamGameRoots(libraryRoots) {
  const out = [];
  for (const lib of libraryRoots || []) {
    if (!lib) continue;
    out.push(path.join(lib, 'steamapps', 'common', 'Escape from Tarkov'));
  }
  return out;
}

/**
 * 几个常见安装位置（B 社启动器 / 不同盘符的 SteamLibrary / Games 目录）。
 * drives 例如 ['C','D','E','F']。
 */
function commonGameRoots(drives) {
  const out = [];
  for (const d of drives || []) {
    const dv = /:$/.test(d) ? d : `${d}:`;
    out.push(`${dv}\\SteamLibrary\\steamapps\\common\\Escape from Tarkov`);
    out.push(`${dv}\\Program Files (x86)\\Steam\\steamapps\\common\\Escape from Tarkov`);
    out.push(`${dv}\\Program Files\\Steam\\steamapps\\common\\Escape from Tarkov`);
    out.push(`${dv}\\Battlestate Games\\EFT`);
    out.push(`${dv}\\Battlestate Games\\Escape from Tarkov`);
    out.push(`${dv}\\Games\\Escape from Tarkov`);
    out.push(`${dv}\\EFT`);
  }
  return out;
}

/**
 * 一个目录里"最新会话"的时间戳（用于在多个候选目录里挑正在写的那个）。
 * 只看目录项（会话目录名或 application_*.log 的 mtime），不递归读文件内容。
 * @returns {number} 毫秒时间戳；目录不存在/空目录返回 0
 */
function newestSessionTs(dir, deps = {}) {
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const statSync = deps.statSync || fs.statSync;
  let names;
  try { names = readdirSync(dir); } catch { return 0; }
  let best = 0;
  for (const name of names) {
    const full = path.join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      // 会话目录：优先用名字里的时间（mtime 可能被复制/清理工具动过），再和 mtime 取大者
      let t = st.mtimeMs || 0;
      const m = name.match(/^log_(\d{4})\.(\d{1,2})\.(\d{1,2})_(\d{1,2})-(\d{1,2})-(\d{1,2})/);
      if (m) {
        const named = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
        if (named > t) t = named;
      }
      // 只有像会话的目录才算（log_ 开头，或至少里面有日志文件）
      if (SESSION_DIR_RE.test(name) || hasSessionLogs(full, deps)) best = Math.max(best, t);
    } else if (/application_\d+\.log$/i.test(name)) {
      best = Math.max(best, st.mtimeMs || 0);
    }
  }
  return best;
}

function hasSessionLogs(dir, deps = {}) {
  const readdirSync = deps.readdirSync || fs.readdirSync;
  try {
    return readdirSync(dir).some((n) => /application_\d+\.log$/i.test(n));
  } catch { return false; }
}

/**
 * 从候选日志目录里挑"正在被游戏写入"的那个：
 *   1. 先要求目录存在且至少有一个会话（没会话的旧空目录不算）
 *   2. 多个候选都有会话 -> 取最新会话时间更大的那个（时间相同 -> 靠前的优先）
 *   3. 一个像样的都没有 -> 返回第一个存在的目录；都没有 -> null
 *
 * @param {string[]} dirs 候选日志目录（按期望优先级排序）
 * @param {{newestTs?:(dir:string)=>number, exists?:(dir:string)=>boolean}} deps
 * @returns {{dir:string|null, sessionTs:number, exists:boolean}}
 */
function pickBestLogsDir(dirs, deps = {}) {
  const exists = deps.exists || ((p) => { try { return fs.existsSync(p); } catch { return false; } });
  const tsOf = deps.newestTs || ((p) => newestSessionTs(p));
  const seen = new Set();
  let best = null;
  let firstExisting = null;
  for (const raw of dirs || []) {
    if (!raw) continue;
    const dir = String(raw);
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!exists(dir)) continue;
    if (!firstExisting) firstExisting = dir;
    const ts = tsOf(dir) || 0;
    if (!ts) continue;
    if (!best || ts > best.sessionTs) best = { dir, sessionTs: ts, exists: true };
  }
  if (best) return best;
  if (firstExisting) return { dir: firstExisting, sessionTs: 0, exists: true };
  return { dir: null, sessionTs: 0, exists: false };
}

module.exports = { parseSteamLibraryFolders, steamGameRoots, commonGameRoots, newestSessionTs, pickBestLogsDir };
