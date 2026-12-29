/**
 * 任务侧边栏的纯逻辑：搜索 / 筛选 / 分组（商人 -> 阶段）。
 *
 * 单独放一个模块是为了能直接单测（不碰 DOM），map.js 只负责画。
 * 数据来自 data/quests-dump.json（tools/fetch-quests.js 生成）。
 */

/**
 * 同一张地图的不同版本（任务数据里可能引用的是变体 id）：
 *   工厂 / 夜间工厂、中心区 / 中心区 21+ / 教程、实验室 / 实验室暗区
 * 匹配"本图"任务时按同一张图对待，否则在日间工厂里勾的夜间工厂任务会显示"位置在别的图"。
 */
const MAP_GROUPS = [
  ['55f2d3fd4bdc2d5f408b4567', '59fc81d786f774390775787e'],
  ['653e6760052c01c1c805532f', '65b8d6f5cdde2479cb2a3125', '68236e8153654e8c1200798a'],
  ['5b0fc42d86f7744a585f9105', '6a294a5b5eb5f9a1700417b7'],
];
const MAP_CANON = new Map();
for (const grp of MAP_GROUPS) for (const id of grp) MAP_CANON.set(id, grp[0]);

export function canonicalMapId(mapId) {
  return MAP_CANON.get(String(mapId)) || String(mapId);
}

/** 两个地图 id 是否是同一张图（含变体） */
export function sameMap(a, b) {
  return !!a && !!b && canonicalMapId(a) === canonicalMapId(b);
}

/** 任务的地图集合里是否包含 mapId（含变体） */
export function taskHasMap(task, mapId) {
  if (!task || !mapId) return false;
  return (task.maps || []).some((m) => sameMap(m, mapId));
}

/** 击杀类目标：tarkov.dev 里是 shoot 类型，但 shoot 也包含"命中腿部"这类非击杀目标，所以要看文字 */
const KILL_TEXT_RE = /消灭|击杀|清除|杀死|猎杀|击毙|干掉|肃清/;

export function isKillObjective(o) {
  if (!o || typeof o !== 'object') return false;
  if (o.kill === true) return true;
  if (o.type !== 'shoot') return false;
  return KILL_TEXT_RE.test(String(o.text || ''));
}

/**
 * 「本图杀人任务」：当前地图上、正在做（日志同步进行中 或 手动勾选）、且还没完成/失败的击杀任务。
 * 供小地图悬浮窗顶部标题条使用（纯函数，单测在 test/kill-tasks.test.js）。
 *
 * @param {Array} tasks 任务库（quests-dump.json 的 tasks）
 * @param {string|null} mapId 当前地图 id
 * @param {{active?:Set<string>, checked?:Set<string>, done?:Set<string>, tradersById?:Map}} [opts]
 *   active = 日志同步里 status=active 的任务 id；done = 已完成/失败（要从地图与列表里去掉）
 *   checked = 手动勾选的任务 id
 * @returns {Array<{id:string, name:string, traderName:string, synced:boolean, objectives:Array<{text:string,count:number}>}>}
 */
export function killTasksForMap(tasks, mapId, opts = {}) {
  const active = opts.active || null;
  const checked = opts.checked || null;
  const done = opts.done || null;
  const traders = opts.tradersById || null;
  const out = [];
  if (!mapId) return out;
  for (const task of tasks || []) {
    if (!task) continue;
    if (done && done.has(task.id)) continue; // 已完成/失败的从地图上移除
    const isActive = !!(active && active.has(task.id));
    const isChecked = !!(checked && checked.has(task.id));
    if (!isActive && !isChecked) continue;
    const objectives = [];
    for (const o of task.objectives || []) {
      if (!isKillObjective(o)) continue;
      // 目标自己带了地图就用目标的（"在森林…"），否则看任务级地图；都没有 = 任意地图都算
      const scope = (o.maps && o.maps.length) ? o.maps : (task.maps || []);
      if (scope.length && !scope.some((m) => sameMap(m, mapId))) continue;
      objectives.push({ text: String(o.text || ''), count: Math.max(1, Number(o.count) || 1) });
    }
    if (!objectives.length) continue;
    const tr = traders ? traders.get(task.trader) : null;
    out.push({
      id: task.id,
      name: task.name || task.id,
      traderName: tr ? tr.name : '',
      synced: isActive,
      objectives,
    });
  }
  return out;
}

/** 阶段分档：由前置链深度（stage）归到玩家能理解的进度档位 */
export const STAGE_BUCKETS = [
  { order: 0, label: '起始', min: 0, max: 0 },
  { order: 1, label: '前期', min: 1, max: 2 },
  { order: 2, label: '中期', min: 3, max: 5 },
  { order: 3, label: '后期', min: 6, max: 10 },
  { order: 4, label: '终局', min: 11, max: Infinity },
];

export function stageBucket(stage) {
  const s = Number.isFinite(stage) ? stage : 0;
  for (const b of STAGE_BUCKETS) if (s >= b.min && s <= b.max) return b;
  return STAGE_BUCKETS[STAGE_BUCKETS.length - 1];
}

/** 目标类型 -> 中文 */
export const TYPE_LABELS = {
  visit: '到达',
  shoot: '击杀',
  giveItem: '上交物品',
  giveQuestItem: '上交任务物品',
  findItem: '拾取物品',
  findQuestItem: '拾取任务物品',
  plantItem: '放置物品',
  plantQuestItem: '放置任务物品',
  mark: '标记',
  extract: '撤离',
  buildWeapon: '组装武器',
  useItem: '使用物品',
  experience: '经验',
  skill: '技能',
  traderLevel: '商人等级',
  traderStanding: '商人好感',
  taskStatus: '任务状态',
  globalVariable: '全局变量',
  sellItem: '出售物品',
  dialogue: '对话',
};

export function typeLabel(type) {
  return TYPE_LABELS[type] || type || '目标';
}

/** 目标类型 -> 大类（用于筛选；击杀类的区域是刷怪区，默认不画） */
export function typeGroup(type) {
  switch (type) {
    case 'visit':
    case 'mark':
    case 'plantItem':
    case 'plantQuestItem':
    case 'extract':
      return 'place';
    case 'findItem':
    case 'findQuestItem':
    case 'giveItem':
    case 'giveQuestItem':
    case 'useItem':
    case 'sellItem':
      return 'item';
    case 'shoot':
      return 'kill';
    default:
      return 'other';
  }
}

/** 单个目标在当前地图上是否有可画的东西 */
function objectiveHasLocation(o, mapId) {
  const onMap = (m) => !mapId || sameMap(m, mapId);
  const zones = (o.zones || []).filter((z) => onMap(z.map));
  const spots = (o.spots || []).filter((s) => onMap(s.map));
  return { zones, spots };
}

/**
 * 汇总一个任务在当前地图上的可画内容。
 * 注意：zones/spots 都带 map 字段，一张图可能有多份（ground-zero 的 PVE/PVP 变体等）。
 */
export function taskLocation(task, mapId, opts = {}) {
  const showKill = Boolean(opts.showKill);
  const zones = [];
  const spots = [];
  const texts = [];
  let totalObjectives = 0;
  for (const o of task.objectives || []) {
    totalObjectives++;
    const group = typeGroup(o.type);
    const hit = objectiveHasLocation(o, mapId);
    if (group === 'kill' && !showKill) {
      // 击杀区默认不画，但目标本身仍要在列表里显示
      continue;
    }
    zones.push(...hit.zones);
    spots.push(...hit.spots);
    for (const z of hit.zones) texts.push({ type: o.type, text: o.text });
    for (const s of hit.spots) texts.push({ type: o.type, text: o.text });
  }
  return { zones, spots, totalObjectives, locatedTexts: texts };
}

/** 任务是否有"可画的地点"（受 showKill 影响） */
export function taskHasLocation(task, mapId, opts = {}) {
  const loc = taskLocation(task, mapId, opts);
  return loc.zones.length > 0 || loc.spots.length > 0;
}

/** 要"带进图"的目标类型：放置类（要塞进某处）与使用类 */
const BRING_TYPES = new Set(['plantItem', 'plantQuestItem', 'useItem']);

/**
 * 「进图要带」清单：把任务目标里那些**必须带进战局**的东西挑出来。
 *
 * - 钥匙：目标上的 `requiredKeys`（一个数组 = 一组"任意一把即可"的替代钥匙）
 * - 物品：放置类 / 使用类目标上的 `item`（任务物品），带数量
 * 注意 `findItem/findQuestItem` 是"进图去捡"，`giveItem/giveQuestItem` 是在任务界面交，
 * 都不算"要带进去"——所以刻意不列它们（免得清单越看越长、还把玩家误导了）。
 *
 * @param {object} task 任务（data/quests-dump.json 里的一条）
 * @param {(id:string)=>string} [itemName] 物品 id -> 中文名（渲染层传 questItemName）
 * @returns {{keys: string[][], items: Array<{name:string,count:number}>, empty: boolean}}
 */
export function questBringList(task, itemName = (id) => String(id)) {
  const keys = [];
  const items = [];
  const seenKey = new Set();
  const seenItem = new Set();
  const nameOf = (id) => {
    let n;
    try { n = itemName(id); } catch { n = null; }
    const s = n == null || n === '' ? String(id == null ? '' : id) : String(n);
    return s.trim();
  };
  for (const o of task && Array.isArray(task.objectives) ? task.objectives : []) {
    if (!o || typeof o !== 'object') continue;
    for (const grp of o.requiredKeys || []) {
      const names = [];
      for (const id of grp || []) {
        const n = nameOf(id);
        if (!n || seenKey.has(n) || names.includes(n)) continue;
        seenKey.add(n);
        names.push(n);
      }
      if (names.length) keys.push(names);
    }
    if (BRING_TYPES.has(o.type) && o.item) {
      const n = nameOf(o.item);
      if (n && !seenItem.has(n)) {
        seenItem.add(n);
        items.push({ name: n, count: Math.max(1, Number(o.count) || 1) });
      }
    }
  }
  return { keys, items, empty: keys.length === 0 && items.length === 0 };
}

/** 钥匙组 -> 一行文字：组内"或"（替代钥匙），组间"、" */
export function formatBringKeys(keys) {
  return (Array.isArray(keys) ? keys : [])
    .map((g) => (Array.isArray(g) ? g.join(' 或 ') : String(g)))
    .filter(Boolean)
    .join('、');
}

/**
 * 房间快照里"队友勾选的任务"的指纹（顺序无关的哈希和）：内容没变就不要重算任务图层/重建图例。
 * 每次状态推送都会带一份 room.quests（跨进程传输后对象引用会变，不能按引用比），
 * 而人加入/离开会让对象键的顺序也变，所以**人顺序与 id 顺序都必须无关**。
 * @param {object} quests {peerId: [taskId]}
 */
export function questsFingerprint(quests) {
  const hash = (s) => {
    let h = 2166136261;
    const str = String(s);
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  };
  const src = quests && typeof quests === 'object' ? quests : {};
  let acc = 0;   // 加法可交换 -> 与遍历顺序无关
  let n = 0;
  for (const [pid, ids] of Object.entries(src)) {
    if (!Array.isArray(ids) || !ids.length) continue;
    n += 1;
    for (const id of ids) acc = (acc + hash(`${pid}\u0000${id}`)) >>> 0;
  }
  return `${n}:${acc.toString(16)}`;
}

/**
 * 任务在**每张图**上各有多少可画的东西（与当前地图无关）。
 * 用来回答"我勾了这个任务，为什么地图上什么都没有"——因为它的位置在别的图。
 * 击杀类目标按 showKill 决定是否计入（和地图上画的一致）。
 * @returns {Array<{mapId:string, zones:number, spots:number}>} 点多的图在前
 */
export function locationsByMap(task, opts = {}) {
  const showKill = Boolean(opts.showKill);
  const byMap = new Map();
  const bump = (mapId, kind) => {
    if (!mapId) return;
    if (!byMap.has(mapId)) byMap.set(mapId, { mapId, zones: 0, spots: 0 });
    byMap.get(mapId)[kind] += 1;
  };
  for (const o of task.objectives || []) {
    if (typeGroup(o.type) === 'kill' && !showKill) continue;
    for (const z of o.zones || []) bump(z.map, 'zones');
    for (const s of o.spots || []) bump(s.map, 'spots');
  }
  return [...byMap.values()].sort((a, b) => b.zones + b.spots - (a.zones + a.spots) || String(a.mapId).localeCompare(String(b.mapId)));
}

/** 除当前地图外，任务还有哪些图有可画的地点（用于"位置在别的图 · 切过去"提示） */
export function otherMapsWithLocation(task, mapId, opts = {}) {
  return locationsByMap(task, opts).filter((m) => m.mapId !== mapId);
}

function norm(s) {
  return String(s == null ? '' : s).toLowerCase();
}

/** 搜索匹配：名称 / 目标文字 / 商人 / id，空格分词，全部命中才算 */
export function matchesQuery(task, query, trader) {
  const q = norm(query).trim();
  if (!q) return true;
  const hay = [task.name, task.id];
  if (trader) hay.push(trader.name, trader.nickname, trader.slug);
  for (const o of task.objectives || []) hay.push(o.text, typeLabel(o.type));
  const text = norm(hay.join('\n'));
  return q.split(/\s+/).every((tok) => text.includes(tok));
}

/**
 * 队友勾选任务的索引（房间共享的那份 {peerId: [taskId]}）。
 * - `ids`：有人勾了的任务 id 集合（筛选「队友勾的」用）
 * - `byTask`：taskId -> [peerId, ...]（列表角标、展开明细里"具体谁勾的"用）
 * - `byPeer`：peerId -> Set(taskId)（图例/统计用）
 * @param {object} quests 房间快照里的 room.quests
 */
export function peerQuestIndex(quests) {
  const ids = new Set();
  const byTask = new Map();
  const byPeer = new Map();
  const src = quests && typeof quests === 'object' ? quests : {};
  for (const [pid, list] of Object.entries(src)) {
    if (!pid || !Array.isArray(list) || !list.length) continue;
    const set = new Set();
    for (const id of list) {
      const t = String(id == null ? '' : id);
      if (!t) continue;
      ids.add(t);
      set.add(t);
      if (!byTask.has(t)) byTask.set(t, []);
      if (!byTask.get(t).includes(pid)) byTask.get(t).push(pid);
    }
    if (set.size) byPeer.set(pid, set);
  }
  return { ids, byTask, byPeer };
}

/**
 * 过滤任务。
 * opts: { query, traderId, mapId, mapOnly, locationOnly, checkedOnly, checked,
 *         peerCheckedOnly, peerChecked, showKill, levelMax }
 * 两个"勾选"筛选是**与**关系：只开「已勾选」= 只看我勾的，只开「队友勾选」= 只看队友勾的，
 * 两个都开 = 只看我和队友**都**勾了的（想找"一起做"的任务时用）。
 */
export function filterTasks(tasks, tradersById, opts = {}) {
  const { query = '', traderId = '', mapId = null, mapOnly = true, locationOnly = true, checkedOnly = false, checked = null, peerCheckedOnly = false, peerChecked = null, showKill = false, levelMax = 0 } = opts;
  const out = [];
  for (const task of tasks) {
    if (traderId && task.trader !== traderId) continue;
    if (levelMax && (task.level || 0) > levelMax) continue;
    if (checkedOnly && !(checked && checked.has(task.id))) continue;
    if (peerCheckedOnly && !(peerChecked && peerChecked.has(task.id))) continue;
    if (mapOnly && mapId && !taskHasMap(task, mapId)) continue;
    const trader = tradersById.get(task.trader);
    if (!matchesQuery(task, query, trader)) continue;
    if (locationOnly && !taskHasLocation(task, mapOnly ? mapId : null, { showKill })) continue;
    out.push(task);
  }
  return out;
}

/**
 * 分组：商人 -> 阶段 -> 任务
 * 返回 [{ trader, count, stages: [{ order, label, tasks }] }]，只含非空分组。
 */
export function groupTasks(tasks, tradersById) {
  const byTrader = new Map();
  for (const t of tasks) {
    const tid = t.trader || '__none__';
    if (!byTrader.has(tid)) byTrader.set(tid, []);
    byTrader.get(tid).push(t);
  }
  const groups = [];
  for (const [tid, list] of byTrader) {
    const trader = tradersById.get(tid) || { id: tid, name: '其他', nickname: '' };
    const byStage = new Map();
    for (const t of list) {
      const b = stageBucket(t.stage);
      if (!byStage.has(b.order)) byStage.set(b.order, { order: b.order, label: b.label, tasks: [] });
      byStage.get(b.order).tasks.push(t);
    }
    const stages = [...byStage.values()].sort((a, b) => a.order - b.order);
    for (const s of stages) {
      s.tasks.sort((a, b) => (a.level || 0) - (b.level || 0) || String(a.name).localeCompare(String(b.name), 'zh'));
    }
    groups.push({ trader, count: list.length, stages });
  }
  groups.sort((a, b) => String(a.trader.name).localeCompare(String(b.trader.name), 'zh'));
  return groups;
}

/** 一行任务的摘要信息（副标题用） */
export function taskSummary(task, mapId, mapsIndex = null, opts = {}) {
  const loc = taskLocation(task, mapId, opts);
  const parts = [];
  if (loc.zones.length) parts.push(`${loc.zones.length} 个地点`);
  if (loc.spots.length) parts.push(`${loc.spots.length} 个刷新点`);
  if (!loc.zones.length && !loc.spots.length) parts.push(`${loc.totalObjectives} 个目标（无地点）`);
  if (mapsIndex && mapId && task.maps) {
    const names = task.maps.map((m) => (mapsIndex[m] && mapsIndex[m].name) || null).filter(Boolean);
    if (names.length) parts.push(names.slice(0, 3).join('/') + (names.length > 3 ? '…' : ''));
  }
  return parts.join(' · ');
}
