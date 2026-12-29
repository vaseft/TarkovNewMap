'use strict';

/**
 * 「本图杀人任务」（renderer/common/quest-filter.js 的 killTasksForMap / isKillObjective / sameMap）
 * 以及 1.4 新任务数据（Wiki 合并进 quests-dump.json）的回归测试。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DATA = path.join(__dirname, '..', 'data');
const dump = JSON.parse(fs.readFileSync(path.join(DATA, 'quests-dump.json'), 'utf8'));
const mapsDump = JSON.parse(fs.readFileSync(path.join(DATA, 'maps-dump.json'), 'utf8'));
const tradersById = new Map((dump.traders || []).map((t) => [t.id, t]));

let qf;
test.before(async () => { qf = await import('../renderer/common/quest-filter.js'); });

test('任务库合并了 1.4 新任务（来自中文 Wiki）：末路 / 引路之手 / 圣诞活动', () => {
  const ids = new Set(dump.tasks.map((t) => t.id));
  assert.ok(dump.tasks.length >= 550, `任务总数应 >= 550，实际 ${dump.tasks.length}`);
  // 新地图「末路」的任务 & 1.4 新任务链
  for (const id of ['6afff81825e7cd0e1237ed7f', '6afff81825e7cd0e1237ebb5', '6b2396a07833ef20140f9f64', '6b23954a94fc85aa490af7d4', '6b239795eceaeca68203fa4d']) {
    assert.ok(ids.has(id), `缺少 1.4 新任务 ${id}`);
  }
  const eol = dump.tasks.find((t) => t.id === '6afff81825e7cd0e1237ebb5');
  assert.ok(eol.objectives.length >= 3, '引路之手 - 撤离失败 应有目标');
  assert.ok(eol.objectives.some((o) => o.zones.length > 0), 'Wiki 标点应换算成世界坐标 zones');
  // 换算后的世界坐标必须落在地图 bounds 内
  const detail = mapsDump.maps.map((m) => m.detail).find((d) => d.id === '5704e5fad2720bc05b8b4567'); // 储备站
  const [[x1, z1], [x2, z2]] = detail.bounds;
  const minX = Math.min(x1, x2), maxX = Math.max(x1, x2), minZ = Math.min(z1, z2), maxZ = Math.max(z1, z2);
  for (const o of eol.objectives) {
    for (const z of o.zones) {
      assert.ok(z.x >= minX - 60 && z.x <= maxX + 60 && z.z >= minZ - 60 && z.z <= maxZ + 60, `坐标越界: (${z.x}, ${z.z})`);
    }
  }
  // 新地图 末路 在 maps-dump 里且有底图
  assert.ok(mapsDump.maps.some((m) => m.detail.key === 'endofline' && m.detail.name === '末路'));
  assert.ok(fs.existsSync(path.join(DATA, 'maps', 'EndOfLine.svg')), '末路底图 EndOfLine.svg 应存在');
});

test('isKillObjective：shoot + 击杀文字才算，命中小腿之类不算', () => {
  assert.strictEqual(qf.isKillObjective({ type: 'shoot', text: '在中心区消灭任意敌对目标' }), true);
  assert.strictEqual(qf.isKillObjective({ type: 'shoot', text: '使用栓动式步枪在 40 米开外命中任意目标的腿部' }), false);
  assert.strictEqual(qf.isKillObjective({ type: 'visit', text: '调查储备站外围的警卫营房' }), false);
  assert.strictEqual(qf.isKillObjective({ type: 'visit', text: '消灭 Povodyr 的追随者 5 名', kill: true }), true);
  assert.strictEqual(qf.isKillObjective(null), false);
});

test('sameMap：变体地图（夜间工厂 / 中心区 21+ / 实验室暗区）按同一张图匹配', () => {
  assert.strictEqual(qf.sameMap('55f2d3fd4bdc2d5f408b4567', '59fc81d786f774390775787e'), true);
  assert.strictEqual(qf.sameMap('653e6760052c01c1c805532f', '65b8d6f5cdde2479cb2a3125'), true);
  assert.strictEqual(qf.sameMap('56f40101d2720b2a4d8b45d6', '5704e554d2720bac5b8b456e'), false);
  assert.ok(qf.taskHasMap({ maps: ['59fc81d786f774390775787e'] }, '55f2d3fd4bdc2d5f408b4567'));
});

test('killTasksForMap：只列"进行中/已勾选"且未完成的任务；按地图过滤目标；不含非击杀目标', () => {
  const Lighthouse = '5704e4dad2720bb55b8b4567';
  const tasks = [
    // 进行中（日志同步）+ 当前图击杀
    { id: 'a', name: '斩草除根', trader: '5c0647fdd443bc2504c2d371', maps: [Lighthouse], objectives: [{ type: 'shoot', text: '在灯塔消灭游荡者 15 名', count: 15, maps: [Lighthouse] }] },
    // 同一任务的"另一张图"目标不应出现在灯塔
    { id: 'b', name: '非法伐木', trader: '5c0647fdd443bc2504c2d371', maps: ['5704e3c2d2720bac5b8b4567', Lighthouse], objectives: [
      { type: 'shoot', text: '在 森林 22:00 至 06:00 期间击杀 Scav 5 名', count: 5, maps: ['5704e3c2d2720bac5b8b4567'] },
      { type: 'shoot', text: '在 灯塔 22:00 至 06:00 期间击杀 Scav 5 名', count: 5, maps: [Lighthouse] },
    ] },
    // 任意地图（task.maps 为空）也算本图
    { id: 'c', name: '奢靡假期', trader: '58330581ace78e27b8b10cee', maps: [], objectives: [{ type: 'shoot', text: '穿戴指定帽子和胡子击杀 PMC 10 名', count: 10, maps: [] }] },
    // 已完成：从列表与地图上去掉（即使还勾着）
    { id: 'd', name: '已完成的击杀任务', trader: 'x', maps: [Lighthouse], objectives: [{ type: 'shoot', text: '在灯塔消灭 Scav 5 名', count: 5, maps: [Lighthouse] }] },
    // 没在做的任务不列
    { id: 'e', name: '没接的击杀任务', trader: 'x', maps: [Lighthouse], objectives: [{ type: 'shoot', text: '在灯塔消灭 PMC 7 名', count: 7, maps: [Lighthouse] }] },
    // 纯非击杀任务不列
    { id: 'f', name: '纯跑腿', trader: 'x', maps: [Lighthouse], objectives: [{ type: 'visit', text: '调查灯塔', count: 1, maps: [Lighthouse] }] },
  ];
  const active = new Set(['a', 'b', 'c', 'd', 'f']);
  const done = new Set(['d']);
  const checked = new Set(['b', 'd']);
  const out = qf.killTasksForMap(tasks, Lighthouse, { active, checked, done, tradersById });
  assert.deepStrictEqual(out.map((x) => x.id), ['a', 'b', 'c']);
  const b = out.find((x) => x.id === 'b');
  assert.strictEqual(b.objectives.length, 1, '只保留当前地图的目标');
  assert.match(b.objectives[0].text, /灯塔/);
  assert.strictEqual(out.find((x) => x.id === 'a').objectives[0].count, 15);
  assert.strictEqual(out.find((x) => x.id === 'c').synced, true);
  assert.strictEqual(qf.killTasksForMap(tasks, null, { active }).length, 0, '没有当前地图时返回空');
});

test('真实数据：日志同步里能匹配到的"本图击杀任务"（灯塔/海关示例）', () => {
  const Lighthouse = '5704e4dad2720bb55b8b4567';
  const li = dump.tasks.find((t) => t.name === '斩草除根');
  if (!li) return; // 数据快照不同则跳过
  const out = qf.killTasksForMap(dump.tasks, Lighthouse, { active: new Set([li.id]), tradersById });
  assert.ok(out.some((x) => x.id === li.id), '斩草除根（灯塔击杀 15 名）应出现在灯塔的"本图杀人任务"里');
});
