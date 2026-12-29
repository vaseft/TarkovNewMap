'use strict';

/**
 * 日志任务同步（v3.0 新增）
 *
 * 游戏 1.3.5.1 起，`output_*.log`（Unity Player.log 的副本）里会完整打印
 * push-notifications 的 WebSocket 通知：每条交易商消息后面跟着一段 JSON。
 * 接取 / 完成 / 失败任务时，交易商会发一条 `type` 为 10 / 12 / 11 的 new_message，
 * `templateId` 的第一段就是 **任务 id**（与 tarkov.dev / 中文 Wiki 的任务 id 同源）：
 *
 *   type 10 + "<questId> description"                         -> 接取（进行中）
 *   type 12 + "<questId> successMessageText [traderId 0]"     -> 完成（成功）
 *   type 11 + "<questId> failMessageText"                     -> 失败
 *
 * 真实日志样本（1.4.0.0）：
 *   ...|Info|output|push-notifications|Got notification | ChatMessageReceived
 *   {
 *     "type": "new_message",
 *     ...
 *     "message": {
 *       "type": 12,
 *       "dt": 1798461362,
 *       "text": "quest started",
 *       "templateId": "5d25e4d586f77443e625e388 successMessageText",
 *       ...
 *     }
 *   }
 *
 * 本模块只做三件事（纯 Node，无 Electron 依赖，可单测）：
 *   1. 从 output 日志里把这三类事件抠出来（增量读文件，记录每个文件的已读偏移）
 *   2. 维护任务状态表（active / done / failed），落盘到 userData/quest-sync.json
 *   3. 把状态快照回调给主进程广播（渲染层据此自动勾选 / 完成后从地图移除 / 小地图上方列出本图杀人任务）
 */

const fs = require('fs');
const path = require('path');
const { SESSION_DIR_RE } = require('./constants');

const STATE_VERSION = 1;
const NOTIFY_MARK = 'Got notification | ChatMessageReceived';
/** 一条 JSON 通知最多这么大（真实样本 ~1-4KB，给足余量） */
const MAX_JSON_BYTES = 256 * 1024;

// ---------------------------------------------------------------------------
// 纯函数：解析 / 状态机
// ---------------------------------------------------------------------------

/**
 * 从一条 new_message 里识别"任务事件"。
 * @param {object} msg notification JSON（形如 {type:'new_message', message:{...}}）
 * @returns {{questId:string, kind:'accepted'|'completed'|'failed', trader:string|null, at:number|null}|null}
 */
function classifyQuestMessage(msg) {
  if (!msg || msg.type !== 'new_message') return null;
  const m = msg.message || {};
  const type = Number(m.type);
  const tpl = String(m.templateId || '');
  const mm = tpl.match(/^([0-9a-f]{24})(?:\s+([\s\S]*))?$/i);
  if (!mm) return null;
  const questId = mm[1].toLowerCase();
  const suffix = String(mm[2] || '').trim();
  let kind = null;
  if (type === 10 && /^description\b/i.test(suffix)) kind = 'accepted';
  else if (type === 12 && /^successMessageText\b/i.test(suffix)) kind = 'completed';
  else if (type === 11 && /^failMessageText\b/i.test(suffix)) kind = 'failed';
  if (!kind) return null;
  const at = Number.isFinite(Number(m.dt)) && Number(m.dt) > 0 ? Number(m.dt) * 1000 : null;
  return { questId, kind, trader: m.uid ? String(m.uid) : null, at };
}

/** 解析日志行首时间戳（本机本地时间） */
function parseLogTs(text, endIdx) {
  // 往前找最近的 "YYYY-MM-DD HH:MM:SS"
  const from = Math.max(0, endIdx - 4000);
  const head = text.slice(from, endIdx);
  const re = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?/g;
  let last = null;
  let m;
  while ((m = re.exec(head))) last = m;
  if (!last) return null;
  const ms = last[3] ? Number(String(last[3]).slice(0, 3).padEnd(3, '0')) : 0;
  const d = new Date(`${last[1]}T${last[2]}`);
  const t = d.getTime();
  return Number.isFinite(t) ? t + (last[3] ? ms : 0) : null;
}

/**
 * 从 text[openIdx] === '{' 开始找配对闭合的 '}'（跳过字符串里的括号）。
 * @returns {number} 闭合位置；不完整返回 -1
 */
function findJsonEnd(text, openIdx) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  const limit = Math.min(text.length, openIdx + MAX_JSON_BYTES);
  for (let i = openIdx; i < limit; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * 从一段 output 日志文本里抠出所有任务事件（按出现顺序）。
 *
 * @param {string} text 日志文本（从某个 offset 开始读到的完整/不完整尾巴）
 * @param {object} [opts]
 * @param {boolean} [opts.complete=true] 这段是否已经是文件全部内容（增量追读时 false）
 * @returns {{events: Array<{questId,kind,trader,at,ts}>, consumed: number}}
 *          consumed = 可以安全提交的字符数（剩余部分可能是半条 JSON / 半行，留给下次）
 */
function extractQuestEvents(text, opts = {}) {
  const events = [];
  let consumed = text.length;
  let idx = 0;
  while (true) {
    const markAt = text.indexOf(NOTIFY_MARK, idx);
    if (markAt < 0) break;
    // 找 mark 之后第一个独立成行的 '{'
    let j = text.indexOf('\n', markAt);
    if (j < 0) { consumed = markAt; break; }
    j++;
    while (j < text.length && (text[j] === '\r' || text[j] === '\n' || text[j] === ' ' || text[j] === '\t')) j++;
    if (j >= text.length) { consumed = markAt; break; }
    if (text[j] !== '{') { idx = markAt + NOTIFY_MARK.length; continue; }
    const end = findJsonEnd(text, j);
    if (end < 0) {
      // JSON 还没写完（游戏正在追加）—— 回退到这条通知的 mark 处，下次重读
      consumed = markAt;
      break;
    }
    let obj = null;
    try { obj = JSON.parse(text.slice(j, end + 1)); } catch { obj = null; }
    if (obj) {
      const ev = classifyQuestMessage(obj);
      if (ev) {
        const lineTs = parseLogTs(text, markAt);
        events.push({
          ...ev,
          at: ev.at != null ? ev.at : lineTs,
          ts: lineTs != null ? lineTs : ev.at,
        });
      }
    }
    idx = end + 1;
  }
  return { events, consumed: Math.max(0, Math.min(consumed, text.length)) };
}

/**
 * 把一条事件应用到状态上（就地修改 state.quests）。
 * 规则：同一条任务按时间先后走状态机（接取→进行中；完成/失败→终态）；
 * 旧事件（时间早于已记录的最后事件）不会把新状态覆盖回去。
 * @returns {boolean} 是否有变化
 */
function applyQuestEvent(state, ev) {
  if (!state.quests) state.quests = {};
  if (!ev || !ev.questId || !ev.kind) return false;
  const at = Number.isFinite(Number(ev.at)) ? Number(ev.at) : Date.now();
  const cur = state.quests[ev.questId];
  const prevAt = cur && Number.isFinite(cur.lastEventAt) ? cur.lastEventAt : -Infinity;
  // 同一毫秒内：完成/失败 优先于 接取（先 description 后 success 的极端情况）
  const rank = { accepted: 0, completed: 2, failed: 2 };
  if (cur && at < prevAt) return false;
  if (cur && at === prevAt && rank[ev.kind] < rank[cur._lastKind || 'accepted']) return false;

  const next = cur ? { ...cur } : { status: 'active' };
  if (ev.kind === 'accepted') {
    next.status = 'active';
    next.acceptedAt = next.acceptedAt && next.acceptedAt <= at ? next.acceptedAt : at;
    delete next.completedAt;
    delete next.failedAt;
  } else if (ev.kind === 'completed') {
    next.status = 'done';
    next.completedAt = at;
  } else if (ev.kind === 'failed') {
    next.status = 'failed';
    next.failedAt = at;
  }
  if (ev.trader) next.trader = ev.trader;
  next.lastEventAt = at;
  next._lastKind = ev.kind;
  state.quests[ev.questId] = next;
  return true;
}

/** 给渲染层的快照（去掉内部字段） */
function snapshotOf(state) {
  const quests = {};
  for (const [id, q] of Object.entries((state && state.quests) || {})) {
    if (!q) continue;
    const out = { status: q.status };
    if (q.acceptedAt != null) out.acceptedAt = q.acceptedAt;
    if (q.completedAt != null) out.completedAt = q.completedAt;
    if (q.failedAt != null) out.failedAt = q.failedAt;
    if (q.lastEventAt != null) out.lastEventAt = q.lastEventAt;
    if (q.trader) out.trader = q.trader;
    quests[id] = out;
  }
  return {
    quests,
    updatedAt: (state && state.updatedAt) || 0,
    scanning: Boolean(state && state.scanning),
    scannedSessions: (state && state.scannedSessions) || 0,
    scannedBytes: (state && state.scannedBytes) || 0,
    lastEventAt: (state && state.lastEventAt) || 0,
  };
}

/** 列出 Logs 根目录下的会话，按时间升序（老 → 新） */
function listSessionsAsc(root) {
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const out = [];
  for (const name of names) {
    const full = path.join(root, name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isDirectory()) continue;
    const m = name.match(SESSION_DIR_RE);
    let ts = st.mtimeMs || 0;
    if (m) {
      const [y, mo, d, h, mi, se] = m[1].split(/[._-]/).map(Number);
      ts = Date.UTC(y, mo - 1, d, h, mi, se);
    }
    out.push({ name, full, ts, mtime: st.mtimeMs || 0 });
  }
  out.sort((a, b) => a.ts - b.ts || a.name.localeCompare(b.name));
  return out;
}

/** 会话目录里的 output 日志（按名字排序） */
function outputLogsOf(dirFull) {
  try {
    return fs.readdirSync(dirFull)
      .filter((n) => / output_\d+\.log$/i.test(n))
      .sort((a, b) => a.localeCompare(b));
  } catch { return []; }
}

// ---------------------------------------------------------------------------
// QuestSync：扫描 + 持久化 + 轮询
// ---------------------------------------------------------------------------
class QuestSync {
  /**
   * @param {object} opts
   * @param {string} opts.root        Logs 根目录
   * @param {string} opts.stateFile   状态落盘文件（userData/quest-sync.json）
   * @param {(snap:object)=>void} opts.onUpdate 状态变化回调（快照）
   * @param {(line:string)=>void} [opts.log]
   * @param {number} [opts.pollMs]
   */
  constructor({ root, stateFile, onUpdate, log, pollMs = 1000 }) {
    this.root = root;
    this.stateFile = stateFile;
    this.onUpdate = onUpdate || (() => {});
    this.log = log || (() => {});
    this.pollMs = pollMs;
    this.timer = null;
    this.state = this.loadState();
    this.started = false;
    this.polling = false;
  }

  loadState() {
    const empty = { version: STATE_VERSION, updatedAt: 0, files: {}, quests: {}, lastEventAt: 0, scannedSessions: 0, scannedBytes: 0 };
    try {
      if (this.stateFile && fs.existsSync(this.stateFile)) {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf-8'));
        if (raw && typeof raw === 'object') {
          return {
            ...empty,
            ...raw,
            files: raw.files && typeof raw.files === 'object' ? raw.files : {},
            quests: raw.quests && typeof raw.quests === 'object' ? raw.quests : {},
          };
        }
      }
    } catch (e) {
      this.log(`[quest-sync] 读取状态文件失败（重新开始）: ${e.message}`);
    }
    return empty;
  }

  saveState() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state));
    } catch (e) {
      this.log(`[quest-sync] 保存状态失败: ${e.message}`);
    }
  }

  snapshot() {
    return snapshotOf(this.state);
  }

  /** 扫描一个会话目录里尚未读过的 output 日志尾巴 */
  scanSession(sess, { forceFull = false } = {}) {
    let changed = false;
    for (const fileName of outputLogsOf(sess.full)) {
      const key = `${sess.name}/${fileName}`;
      const full = path.join(sess.full, fileName);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      const rec = this.state.files[key] || { offset: 0 };
      let offset = forceFull ? 0 : Number(rec.offset) || 0;
      if (offset > st.size) offset = 0; // 日志被截断/重写
      if (offset >= st.size) continue;
      let text;
      try {
        const fd = fs.openSync(full, 'r');
        const len = st.size - offset;
        const buf = Buffer.allocUnsafe(len);
        fs.readSync(fd, buf, 0, len, offset);
        fs.closeSync(fd);
        text = buf.toString('utf-8');
      } catch { continue; }
      const { events, consumed } = extractQuestEvents(text, { complete: true });
      this.state.scannedBytes = (this.state.scannedBytes || 0) + consumed;
      const newOffset = offset + consumed;
      this.state.files[key] = { offset: newOffset, updatedAt: Date.now() };
      if (events.length) {
        events.sort((a, b) => (a.at || 0) - (b.at || 0));
        for (const ev of events) {
          if (applyQuestEvent(this.state, ev)) {
            changed = true;
            this.state.lastEventAt = Math.max(this.state.lastEventAt || 0, ev.at || 0);
            this.log(`[quest-sync] ${ev.kind}: ${ev.questId} @ ${ev.at ? new Date(ev.at).toISOString() : '?'}`);
          }
        }
      }
    }
    return changed;
  }

  /** 启动回补：把所有会话按时间升序扫一遍（增量：已读过的文件只扫新尾巴） */
  bootstrap() {
    const sessions = listSessionsAsc(this.root);
    let changed = false;
    let scanned = 0;
    this.state.scanning = true;
    try {
      for (const sess of sessions) {
        if (this.scanSession(sess)) changed = true;
        scanned++;
      }
    } finally {
      this.state.scanning = false;
      this.state.scannedSessions = scanned;
    }
    if (changed || scanned) {
      this.state.updatedAt = Date.now();
      this.saveState();
      this.onUpdate(this.snapshot());
    }
    if (scanned) this.log(`[quest-sync] 回补完成：${scanned} 个会话，任务状态 ${Object.keys(this.state.quests).length} 条`);
    return changed;
  }

  /**
   * 启动回补（异步版，应用里用这个）：首次回补要读 1.5GB 的历史 output 日志（实测约 4 秒）。
   * 每扫完一个会话就让出一次事件循环，窗口首屏/IPC/截图定位不会跟着卡住。
   */
  async bootstrapAsync() {
    const sessions = listSessionsAsc(this.root);
    let changed = false;
    let scanned = 0;
    this.state.scanning = true;
    try {
      for (const sess of sessions) {
        if (this.scanSession(sess)) changed = true;
        scanned++;
        // 每扫完一个会话让出事件循环（大文件单次 ~100-200ms，界面不会明显卡顿）
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      this.state.scanning = false;
      this.state.scannedSessions = scanned;
    }
    if (changed || scanned) {
      this.state.updatedAt = Date.now();
      this.saveState();
      this.onUpdate(this.snapshot());
    }
    if (scanned) this.log(`[quest-sync] 回补完成：${scanned} 个会话，任务状态 ${Object.keys(this.state.quests).length} 条`);
    return changed;
  }

  /** 轮询：只看最新会话的 output 日志（实时接取/完成） */
  poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const sessions = listSessionsAsc(this.root);
      if (!sessions.length) return;
      // 最新会话 + 倒数第二个（刚切会话时上一条尾巴可能还没写完）
      const tail = sessions.slice(-2);
      let changed = false;
      for (const sess of tail) {
        if (this.scanSession(sess)) changed = true;
      }
      if (changed) {
        this.state.updatedAt = Date.now();
        this.saveState();
        this.onUpdate(this.snapshot());
      }
    } catch (e) {
      this.log(`[quest-sync] poll 失败: ${e.message}`);
    } finally {
      this.polling = false;
    }
  }

  /** 清空所有已同步的任务状态（UI 上的"重置同步"用） */
  reset() {
    this.state.quests = {};
    this.state.lastEventAt = 0;
    this.state.updatedAt = Date.now();
    this.saveState();
    this.onUpdate(this.snapshot());
  }

  /**
   * 分片回补：把 141 个会话（1.5GB）按 ~40ms 一片处理，每片之间让出事件循环，
   * 避免启动时主进程被一次性同步扫 4 秒（窗口会像卡住一样收不到状态推送）。
   */
  bootstrapChunked() {
    const sessions = listSessionsAsc(this.root);
    let i = 0;
    let changed = false;
    this.polling = true; // 回补期间不让 poll 插进来重复扫
    this.state.scanning = true;
    const finish = () => {
      this.polling = false;
      this.state.scanning = false;
      this.state.scannedSessions = sessions.length;
      this.state.updatedAt = Date.now();
      this.saveState();
      this.onUpdate(this.snapshot());
      this.log(`[quest-sync] 回补完成：${sessions.length} 个会话，任务状态 ${Object.keys(this.state.quests).length} 条`);
    };
    const step = () => {
      if (!this.started) { this.polling = false; return; }
      const t0 = Date.now();
      try {
        while (i < sessions.length && Date.now() - t0 < 40) {
          if (this.scanSession(sessions[i])) changed = true;
          i++;
        }
      } catch (e) {
        this.log(`[quest-sync] 回补失败: ${e.message}`);
      }
      if (i < sessions.length) { setImmediate(step); return; }
      if (changed) this.state.updatedAt = Date.now();
      finish();
    };
    step();
  }

  start() {
    if (this.timer) return;
    this.started = true;
    // 回补放异步 + 分片：不阻塞窗口首屏；回补完成后广播一次
    this.timer = setInterval(() => this.poll(), this.pollMs);
    setTimeout(() => {
      if (!this.started) return;
      try { this.bootstrapChunked(); } catch (e) { this.log(`[quest-sync] bootstrap 失败: ${e.message}`); this.polling = false; }
    }, 600);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
    try { this.saveState(); } catch {}
  }

  setRoot(root) {
    this.stop();
    this.root = root;
    this.start();
  }
}

module.exports = {
  QuestSync,
  classifyQuestMessage,
  extractQuestEvents,
  applyQuestEvent,
  snapshotOf,
  parseLogTs,
  findJsonEnd,
  listSessionsAsc,
  NOTIFY_MARK,
};
