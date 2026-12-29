#!/usr/bin/env node
/**
 * 用中文 Wiki（eftarkov.com）刷新任务库：data/quests-dump.json
 *
 * 背景：
 *   - 原来 data/quests-dump.json 来自 json.tarkov.dev（2026-09 的快照，515 个任务）。
 *   - 游戏 1.4.0.0（2026-12-26）上线了新地图「末路」与一批新任务（引路之手系列 / 圣诞活动 /
 *     末路任务…），tarkov.dev 还没跟上；中文 Wiki 已经全部收录（515 个任务，其中 44 个是新的）。
 *   - Wiki 的互动地图每个地图页都内嵌 map-config（全部标点，含 task_id / 坐标 / 区域多边形），
 *     而 interactive-map.js 里的 locatorConfigs 给出了 **游戏世界坐标 ↔ Wiki 地图像素** 的
 *     精确仿射标定（originX/originY + xFromX/xFromZ/yFromX/yFromZ），所以 Wiki 的任务标点可以换算回
 *     本软件使用的世界坐标 (x, z)，直接画在现有地图底图上。
 *
 * 做法：
 *   1. 抓任务列表（/task?page=N）拿全部任务 id；
 *   2. 抓 14 张地图页里的 map-config（标点）与 /map 页的地图名↔id；
 *   3. 标定矩阵优先用 data/wiki-calibration.json（已随仓库内置），--refresh-calibration 时
 *      重新从 interactive-map.js 提取；
 *   4. 抓每个任务页，解析：任务名 / 英文名 / 商人 id / 等级 / 地图 / 任务目标列表 /
 *      每个目标对应的地图与标点（目标攻略块里的 /map/<mapId>?marker=<id,id>）；
 *   5. 与旧快照合并：旧快照里已有的任务原样保留（结构化目标/区域/物品更全）；
 *      Wiki 独有的新任务按同样的结构生成（目标文本 + 击杀识别 + Wiki 标点换算的 zones）；
 *   6. 写回 data/quests-dump.json（并把中间结果写到 build/wiki-quests-cache/ 便于复查）。
 *
 * 用法：
 *   node tools/fetch-wiki-quests.js                 # 全量（有缓存，重跑很快）
 *   node tools/fetch-wiki-quests.js --fresh         # 忽略缓存重新抓
 *   node tools/fetch-wiki-quests.js --refresh-calibration   # 同时重抓 interactive-map.js 更新标定
 */
'use strict';
const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const BASE = 'https://www.eftarkov.com';
const DATA = path.join(REPO, 'data');
const CACHE = path.join(REPO, 'build', 'wiki-quests-cache');
const QUEST_DUMP = path.join(DATA, 'quests-dump.json');
const CALIB_FILE = path.join(DATA, 'wiki-calibration.json');

const FRESH = process.argv.includes('--fresh');
const REFRESH_CALIB = process.argv.includes('--refresh-calibration');
const UA = 'tarkov-map-tool/3.0 (+https://github.com/NepPure/tarkov-offline-map; offline companion)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      lastErr = e;
      await sleep(600 * (i + 1));
    }
  }
  throw new Error(`${url}: ${lastErr && lastErr.message}`);
}

/** 带磁盘缓存的抓取 */
async function cachedText(key, url, fresh = FRESH) {
  const file = path.join(CACHE, key);
  if (!fresh && fs.existsSync(file) && fs.statSync(file).size > 0) return fs.readFileSync(file, 'utf-8');
  const text = await fetchText(url);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return text;
}

// ---------------- 文本工具 ----------------
const decode = (s) => String(s)
  .replace(/&nbsp;/g, ' ')
  .replace(/&quot;/g, '"')
  .replace(/&#0?39;/g, "'")
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&');

const plain = (s) => decode(String(s)
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
  .replace(/<[^>]+>/g, ''))
  .split('\n')
  .map((x) => x.replace(/[ \t]+/g, ' ').trim())
  .filter((x) => x.length)
  .join('\n')
  .trim();

const cleanOneLine = (s) => plain(s).replace(/\s+/g, ' ').trim();

// ---------------- 目标类型 / 数量推断 ----------------
const KILL_RE = /消灭|击杀|清除|杀死|猎杀|击毙|干掉|肃清/;

/** 从 Wiki 目标文本推断目标类型（与 tarkov.dev 的 type 字段对齐，渲染层按 type 上色/分组） */
function inferObjectiveType(text) {
  const t = String(text || '');
  if (KILL_RE.test(t)) return 'shoot';
  if (/找到并获取|找到并找到|拾取|收集到|收集|获取/.test(t) && !/上交|交给|交付/.test(t)) return 'findQuestItem';
  if (/上交|交给|交付|换取|出售|卖/.test(t)) return 'giveItem';
  if (/放置|安放|埋放|安装|布置|藏匿|放到|贴上/.test(t)) return 'plantItem';
  if (/标记|使用.*(标记器|指示器|信号棒)|发出信号|打信号/.test(t)) return 'mark';
  if (/撤离|从.*离开/.test(t)) return 'extract';
  if (/等级|技能|升到|达到.*级/.test(t)) return 'skill';
  if (/前往|到达|抵达|调查|检查|查看|观察|探索|进入|拍摄|测量|访问|找到|搜索|侦察|踩点|定位/.test(t)) return 'visit';
  return 'visit';
}

/** 从目标文本里推断数量（击杀类："消灭 Scav 10 名" -> 10；没有数字就 1） */
function inferCount(text, type) {
  const t = String(text || '');
  // 明确写法： "10 名 / 5 个 / 3 次 / 2 只 / 12 人"
  const m = t.match(/(\d+)\s*(?:名|个|只|人|次|把|件|台|份|套|张|瓶|盒|支|条|块|颗|根|卷|管|袋|罐|枚|串|包|桶|杯)/);
  if (m) {
    // 击杀类里如果出现多个数字（例如 "22:00-07:00 期间消灭 Scav"），优先取带量词的那个
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0 && n <= 999) return n;
  }
  if (type === 'shoot') {
    // "消灭 Scav 10" 这种没量词的：取文本里最大的小整数（避开时间/口径）
    const nums = [...t.matchAll(/(?<![\d:.-])(\d{1,3})(?![\d:.-])/g)].map((x) => Number(x[1])).filter((n) => n > 0 && n <= 200);
    if (nums.length) return Math.max(...nums);
  }
  return 1;
}

// ---------------- 标定（世界坐标 <-> Wiki 像素） ----------------
/** 从 interactive-map.js 提取 locatorConfigs（只取仿射字段） */
function extractLocatorConfigs(jsText) {
  const start = jsText.indexOf('const locatorConfigs = {');
  if (start < 0) return null;
  const braceStart = jsText.indexOf('{', start);
  let depth = 0;
  let i = braceStart;
  let inStr = null;
  let esc = false;
  let inLine = false;
  let inBlock = false;
  for (; i < jsText.length; i++) {
    const c = jsText[i];
    const n = jsText[i + 1];
    if (inLine) { if (c === '\n') inLine = false; continue; }
    if (inBlock) { if (c === '*' && n === '/') { inBlock = false; i++; } continue; }
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '/' && n === '/') { inLine = true; i++; continue; }
    if (c === '/' && n === '*') { inBlock = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  const objText = jsText.slice(braceStart, i);
  // eslint-disable-next-line no-new-func
  const raw = new Function('return ' + objText)();
  const slim = {};
  for (const [id, c] of Object.entries(raw)) {
    slim[id] = {
      originX: c.originX, originY: c.originY,
      xFromX: c.xFromX, xFromZ: c.xFromZ,
      yFromX: c.yFromX, yFromZ: c.yFromZ,
      headingOffset: c.headingOffset || 0,
    };
  }
  return slim;
}

/** Wiki 像素 -> 游戏世界 (x, z)（locatorConfigs 仿射的逆变换） */
function wikiPixelToWorld(calib, px, py) {
  if (!calib) return null;
  const ax = Number(calib.xFromX) || 0;
  const az = Number(calib.xFromZ) || 0;
  const bx = Number(calib.yFromX) || 0;
  const bz = Number(calib.yFromZ) || 0;
  const det = ax * bz - az * bx;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return null;
  const x = Number(px) - (Number(calib.originX) || 0);
  const y = Number(py) - (Number(calib.originY) || 0);
  return {
    x: (bz * x - az * y) / det,
    z: (-bx * x + ax * y) / det,
  };
}

// ---------------- 解析 ----------------
/** 解析 /map 页：地图中文名 -> 地图 id */
function parseMapIndex(mapListHtml) {
  const out = new Map();
  for (const m of mapListHtml.matchAll(/href="\/map\/([0-9a-f]{24})"[^>]*>\s*([^<]{1,12}?)\s*</g)) {
    const id = m[1];
    const name = decode(m[2]).trim();
    if (name && !out.has(name)) out.set(name, id);
  }
  return out;
}

/** 解析任务页 */
function parseTaskPage(html, id) {
  const mainIdx = html.indexOf('task-detail-main');
  const head = mainIdx > 0 ? html.slice(0, mainIdx) : html;
  const name = cleanOneLine((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || '') || null;
  const nameEn = cleanOneLine((head.match(/<div class="task-title-en[^"]*"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '') || null;
  const description = plain((head.match(/<p class="[^"]*leading-relaxed[^"]*"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || '') || null;

  // 商人：头部里第一个 /uploads/trader/<id>.webp
  const traderId = (head.match(/\/uploads\/trader\/([0-9a-f]{24})\.webp/) || [])[1] || null;
  // 等级： "等级 1+"
  const lvM = head.match(/等级\s*(\d+)\s*\+/);
  const level = lvM ? Number(lvM[1]) : 0;
  // 地图 chip： fa-map ... 海关、海岸线
  const mapChipM = head.match(/fa-map[^<]*<\/i>\s*([^<]+)/);
  const mapNames = mapChipM ? decode(mapChipM[1]).split(/[、,，/]/).map((s) => s.trim()).filter(Boolean) : [];

  // 任务目标列表
  const ulM = html.match(/任务目标[\s\S]*?<ul class="space-y-2">([\s\S]*?)<\/ul>/);
  const objectives = [];
  if (ulM) {
    for (const li of ulM[1].matchAll(/<li[\s\S]*?<\/li>/g)) {
      const raw = li[0]
        .replace(/<span class="task-team-shared-icon"[\s\S]*?<\/span>\s*<\/span>/, '')
        .replace(/<span class="task-team-shared-icon"[\s\S]*?<\/span>/g, '');
      let text = cleanOneLine(raw);
      // 去掉开头的序号（"1 xxx"）
      const idxM = text.match(/^(\d{1,2})\s+(.*)$/);
      let index = objectives.length + 1;
      if (idxM) { index = Number(idxM[1]); text = idxM[2]; }
      if (!text) continue;
      objectives.push({ index, text });
    }
  }

  // 每个目标攻略块 -> 地图/标点
  const objMarks = new Map(); // index -> { mapId, markerIds: [] }
  for (const b of html.matchAll(/id="task-objective-guide-(\d+)"/g)) {
    const index = Number(b[1]);
    const seg = html.slice(b.index, b.index + 6000);
    const lm = seg.match(/href="\/map\/([0-9a-f]{24})(?:\?[^"]*?marker=([^"&]+))?/);
    if (!lm) continue;
    let markerIds = [];
    if (lm[2]) {
      try { markerIds = decodeURIComponent(lm[2]).split(',').map((s) => s.trim()).filter(Boolean); } catch { markerIds = lm[2].split(',').filter(Boolean); }
    }
    const prev = objMarks.get(index);
    if (prev && prev.mapId === lm[1]) {
      for (const mid of markerIds) if (!prev.markerIds.includes(mid)) prev.markerIds.push(mid);
    } else {
      objMarks.set(index, { mapId: lm[1], markerIds });
    }
  }

  return { id, name, nameEn, description, traderId, level, mapNames, objectives, objMarks };
}

/** 任务页的 /map/... 链接（含 marker） */
function markerZonesFor(mapId, markerIds, markersById, calib, maps) {
  const zones = [];
  for (const mid of markerIds || []) {
    const mk = markersById.get(mid);
    if (!mk) continue;
    const mapCfg = calib[mk.mapId] || calib[mapId];
    if (!mapCfg) continue;
    const w = wikiPixelToWorld(mapCfg, mk.x, mk.y);
    if (!w) continue;
    let outline = null;
    if (Array.isArray(mk.area) && mk.area.length >= 3) {
      const pts = [];
      for (const p of mk.area) {
        const wp = wikiPixelToWorld(mapCfg, p.x, p.y);
        if (wp) pts.push([Math.round(wp.x * 100) / 100, Math.round(wp.z * 100) / 100]);
      }
      if (pts.length >= 3) outline = pts;
    }
    zones.push({
      map: mk.mapId || mapId,
      x: Math.round(w.x * 100) / 100,
      y: 0,
      z: Math.round(w.z * 100) / 100,
      top: null,
      bottom: null,
      outline,
    });
  }
  return zones;
}

// ---------------- 主流程 ----------------
(async () => {
  fs.mkdirSync(CACHE, { recursive: true });

  // 0) 标定
  let calib;
  if (REFRESH_CALIB || !fs.existsSync(CALIB_FILE)) {
    console.log('[calib] 抓取 interactive-map.js 提取 locatorConfigs…');
    const js = await cachedText('interactive-map.js', `${BASE}/assets/js/interactive-map.js`, true);
    const maps = extractLocatorConfigs(js);
    if (!maps) throw new Error('无法从 interactive-map.js 提取 locatorConfigs');
    calib = { source: `${BASE}/assets/js/interactive-map.js (locatorConfigs)`, fetchedAt: new Date().toISOString(), maps };
    fs.writeFileSync(CALIB_FILE, JSON.stringify(calib, null, 1));
    console.log('[calib] 已更新', CALIB_FILE, '地图数', Object.keys(maps).length);
  } else {
    calib = JSON.parse(fs.readFileSync(CALIB_FILE, 'utf-8'));
    console.log('[calib] 使用内置标定 data/wiki-calibration.json（地图数 ' + Object.keys(calib.maps || {}).length + '）');
  }
  const calibMaps = calib.maps || calib;

  // 1) 地图名 <-> id
  const mapListHtml = await cachedText('map-list.html', `${BASE}/map`);
  const mapNameToId = parseMapIndex(mapListHtml);
  console.log('[map] 地图名↔id:', [...mapNameToId.entries()].map(([n, id]) => `${n}=${id.slice(0, 6)}`).join(' '));

  // 2) 地图配置（标点）
  const wikiMapIds = [...new Set([...mapNameToId.values()])];
  const markersByTask = new Map(); // taskId -> [marker]
  const markersById = new Map();
  for (const mapId of wikiMapIds) {
    const html = await cachedText(path.join('maps', `${mapId}.html`), `${BASE}/map/${mapId}`);
    const m = html.match(/<script id="map-config" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) { console.warn('[map] 无 map-config:', mapId); continue; }
    const cfg = JSON.parse(m[1]);
    let nTask = 0;
    for (const mk of cfg.markers || []) {
      if (!mk.task_id) continue;
      let area = null;
      try { area = mk.area_points_json ? JSON.parse(mk.area_points_json) : null; } catch { area = null; }
      const rec = {
        id: mk.id, mapId, taskId: mk.task_id, floor: mk.floor_key,
        title: mk.title || '', description: mk.description || '',
        x: Number(mk.x), y: Number(mk.y),
        markerType: mk.marker_type, category: mk.category, area,
      };
      markersById.set(mk.id, rec);
      if (!markersByTask.has(mk.task_id)) markersByTask.set(mk.task_id, []);
      markersByTask.get(mk.task_id).push(rec);
      nTask++;
    }
    console.log(`[map] ${mapId.slice(0, 6)} 标点 ${(cfg.markers || []).length}（任务 ${nTask}）`);
  }

  // 3) 任务 id 列表
  let ids = null;
  if (!FRESH && fs.existsSync(path.join(CACHE, 'task-ids.json'))) {
    ids = JSON.parse(fs.readFileSync(path.join(CACHE, 'task-ids.json'), 'utf-8'));
  } else {
    const set = new Set();
    for (let page = 1; page <= 80; page++) {
      const html = await cachedText(`task-list/page-${page}.html`, `${BASE}/task?page=${page}`);
      const found = [...html.matchAll(/href="\/task\/([0-9a-f]{24})"/g)].map((m) => m[1]);
      const fresh = found.filter((id) => !set.has(id));
      for (const id of found) set.add(id);
      process.stdout.write(`\r[list] page ${page}: +${fresh.length} (total ${set.size})   `);
      if (!fresh.length && page > 1) break;
    }
    process.stdout.write('\n');
    ids = [...set];
    fs.writeFileSync(path.join(CACHE, 'task-ids.json'), JSON.stringify(ids));
  }
  console.log('[ids] Wiki 任务数:', ids.length);

  // 4) 抓 & 解析任务页（并发 4）
  const parsed = new Map();
  let cursor = 0;
  let done = 0;
  let failed = 0;
  async function worker() {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      try {
        const html = await cachedText(path.join('tasks', `${id}.html`), `${BASE}/task/${id}`);
        parsed.set(id, parseTaskPage(html, id));
      } catch (e) {
        failed++;
        console.warn('[task] 失败', id, e.message);
      }
      done++;
      if (done % 25 === 0) process.stdout.write(`\r[task] ${done}/${ids.length} 失败 ${failed}   `);
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  process.stdout.write(`\r[task] ${done}/${ids.length} 完成，失败 ${failed}      \n`);

  // 5) 合并进 quests-dump
  const dump = JSON.parse(fs.readFileSync(QUEST_DUMP, 'utf-8'));
  // 幂等：上一次由本脚本从 Wiki 补进来的任务（fromWiki: true）先剔掉，按最新 Wiki 页面重新生成
  const oldTasks = (dump.tasks || []).filter((t) => !t.fromWiki);
  const byId = new Map(oldTasks.map((t) => [t.id, t]));
  const traderIds = new Set((dump.traders || []).map((t) => t.id));
  const mapsIndex = dump.maps || {};

  // 旧快照里有的任务：保留原结构；顺便把 Wiki 上标记为新任务的补进来
  const added = [];
  for (const id of ids) {
    if (byId.has(id)) continue;
    const p = parsed.get(id);
    if (!p || !p.name) continue;
    // 目标
    const objectives = [];
    const usedMarkers = new Set();
    for (const o of p.objectives) {
      const type = inferObjectiveType(o.text);
      const count = inferCount(o.text, type);
      const link = p.objMarks.get(o.index) || null;
      let zones = [];
      let mapId = link ? link.mapId : null;
      if (link && link.markerIds.length) {
        zones = markerZonesFor(link.mapId, link.markerIds, markersById, calibMaps, mapNameToId);
        for (const mid of link.markerIds) usedMarkers.add(mid);
      }
      const objMaps = new Set();
      if (mapId) objMaps.add(mapId);
      for (const z of zones) objMaps.add(z.map);
      // 目标文字里点名了地图（例如"在 森林 22:00 至 06:00 期间击杀 Scav 5 名"）：
      // 头部没写地图 chip 的任务靠这个才能归到对应地图（小地图"本图杀人任务"要用）
      for (const [nm, mid] of mapNameToId) {
        if (nm.length >= 2 && o.text.includes(nm)) objMaps.add(mid);
      }
      objectives.push({
        id: `wiki-${id}-${o.index}`,
        type,
        text: o.text,
        count,
        optional: false,
        maps: [...objMaps],
        item: null,
        requiredKeys: [],
        itemIds: [],
        itemTotal: 0,
        zones,
        spots: [],
        fromWiki: true,
      });
    }
    // 任务级标点：没被目标链接用到的，挂到一个"任务地点"目标上（尽量别丢）
    const allTaskMarkers = markersByTask.get(id) || [];
    const spare = allTaskMarkers.filter((mk) => !usedMarkers.has(mk.id));
    if (spare.length) {
      const zones = markerZonesFor(spare[0].mapId, spare.map((mk) => mk.id), markersById, calibMaps, mapNameToId);
      if (zones.length) {
        objectives.push({
          id: `wiki-${id}-places`,
          type: 'visit',
          text: '任务地点（Wiki 标点）',
          count: 1,
          optional: false,
          maps: [...new Set(zones.map((z) => z.map))],
          item: null,
          requiredKeys: [],
          itemIds: [],
          itemTotal: 0,
          zones,
          spots: [],
          fromWiki: true,
        });
      }
    }
    // 地图集合：任务头部 chip + 目标带到的图
    const taskMaps = new Set();
    for (const nm of p.mapNames) {
      const mid = mapNameToId.get(nm);
      if (mid) taskMaps.add(mid);
    }
    for (const o of objectives) for (const m of o.maps) taskMaps.add(m);
    for (const mk of allTaskMarkers) taskMaps.add(mk.mapId);
    const trader = p.traderId && traderIds.has(p.traderId) ? p.traderId : (p.traderId || null);
    const task = {
      id,
      name: p.name,
      nameEn: p.nameEn || null,
      trader,
      level: p.level || 0,
      stage: 0,
      kappa: false,
      lightkeeper: false,
      wiki: `${BASE}/task/${id}`,
      requires: [],
      maps: [...taskMaps],
      objectives,
      fromWiki: true,
      wikiUpdatedAt: null,
    };
    byId.set(id, task);
    added.push(task);
  }

  // 地图索引补齐（新图：末路 / 码头 等）
  const mapsDump = JSON.parse(fs.readFileSync(path.join(DATA, 'maps-dump.json'), 'utf-8'));
  const dumpMaps = new Map(mapsDump.maps.map((m) => [m.detail.id, m.detail]));
  for (const t of added) {
    for (const m of t.maps) {
      if (!mapsIndex[m] && dumpMaps.has(m)) {
        const d = dumpMaps.get(m);
        mapsIndex[m] = { key: d.key, name: d.name, normalizedName: d.normalizedName };
      }
    }
  }

  const tasks = [...oldTasks, ...added];
  dump.tasks = tasks;
  dump.maps = mapsIndex;
  dump.fetchedAt = new Date().toISOString();
  dump.source = 'json.tarkov.dev (2026-09 快照) + 逃离塔科夫中文Wiki https://www.eftarkov.com（2026-12-29 抓取）';
  dump.wiki = {
    site: BASE,
    fetchedAt: dump.fetchedAt,
    taskIds: ids.length,
    addedFromWiki: added.length,
    calibration: calib.source || 'data/wiki-calibration.json',
  };
  fs.writeFileSync(QUEST_DUMP, JSON.stringify(dump));

  const killNew = added.filter((t) => t.objectives.some((o) => o.type === 'shoot')).length;
  const zoned = added.filter((t) => t.objectives.some((o) => o.zones.length)).length;
  console.log(`[done] 任务总数 ${tasks.length}（旧 ${oldTasks.length} + Wiki 新增 ${added.length}）；新增里有击杀目标 ${killNew} 个，带坐标 ${zoned} 个`);
  console.log(`[done] 写出 ${QUEST_DUMP} (${(fs.statSync(QUEST_DUMP).size / 1024).toFixed(0)} KB)`);
  // 中间产物：便于人工核对新增任务
  fs.writeFileSync(path.join(CACHE, 'added-tasks.json'), JSON.stringify(added, null, 1));
})().catch((e) => {
  console.error('[fatal]', e && e.stack ? e.stack : e);
  process.exit(1);
});
