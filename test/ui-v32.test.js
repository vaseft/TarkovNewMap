'use strict';

/**
 * v3.2 交互微调回归（静态 + 纯函数）：
 *  1. 悬浮窗大小可在设置调整（范围放宽到 160~900，滑块在设置页、映射表、主进程都接上）
 *  2. 本图杀人任务 10 秒后淡出，可调整（默认 10s；0 = 不淡出；鼠标移上去 / 内容变化重新亮起）
 *  3. 地图上不显示任务名字（任务标记的悬停提示只写"任务标记 / 任务物品刷新点"，不写任务名）
 *  4. 标志可以调整大小（任务标记跟随「标记大小」设置缩放；滑块上限提到 3x）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('悬浮窗大小：设置页滑块 160~900，映射表/主进程/回填都在线', async () => {
  const { fieldOf } = await import('../renderer/common/settings-live.js');
  const f = fieldOf('#set-mini-size');
  assert.ok(f, '设置页缺少悬浮窗大小映射');
  assert.strictEqual(f.min, 160);
  assert.strictEqual(f.max, 900);
  const html = read('renderer/map.html');
  assert.ok(/id="set-mini-size"[^>]*min="160"[^>]*max="900"/.test(html), '设置页滑块范围应为 160~900');
  const g = read('src/mini-geometry.js');
  assert.ok(/MINI_SIZE_MIN = 160/.test(g) && /MINI_SIZE_MAX = 900/.test(g), 'mini-geometry 的上限没同步');
  assert.ok(/\$\('#set-mini-size'\)\.value = c\.miniSize/.test(read('renderer/map.js')), 'openSettings 没回填悬浮窗大小');
});

test('本图杀人任务：默认 10 秒后淡出，可在设置里调（0 = 不淡出）', async () => {
  const { fieldOf, readLiveValue } = await import('../renderer/common/settings-live.js');
  const f = fieldOf('#set-mini-kill-fade');
  assert.ok(f, '设置页缺少「本图杀人任务 N 秒后淡出」的映射');
  assert.strictEqual(f.path, 'miniKillFadeSec');
  assert.strictEqual(f.kind, 'int');
  assert.strictEqual(f.min, 0);
  assert.strictEqual(f.max, 60);
  assert.strictEqual(f.fallback, 10);
  assert.strictEqual(readLiveValue(f, { value: '15' }), 15);
  assert.strictEqual(readLiveValue(f, { value: '0' }), 0);
  assert.strictEqual(readLiveValue(f, { value: '999' }), 60);
  assert.strictEqual(readLiveValue(f, { value: '' }), 10);

  const main = read('main.js');
  assert.ok(/miniKillFadeSec:\s*10/.test(main), 'main.js 默认配置应为 10 秒');
  assert.ok(/miniKillFadeSec/.test(main) && /Math\.max\(0, Math\.min\(60/.test(main), 'main.js 应把非法秒数夹回 0~60');
  const html = read('renderer/map.html');
  assert.ok(/id="set-mini-kill-fade"[^>]*type="range"|type="range"[^>]*id="set-mini-kill-fade"/.test(html), '#set-mini-kill-fade 应该是滑块');
  assert.ok(/\$\('#set-mini-kill-fade'\)\.value = c\.miniKillFadeSec/.test(read('renderer/map.js')), 'openSettings 没回填淡出秒数');

  // 雷达渲染层：淡出/重新亮起的实现
  const css = read('renderer/minimap.html');
  assert.ok(/#mini-header\s*\{[\s\S]{0,800}?transition:\s*opacity/.test(css), '标题条需要 opacity 过渡');
  assert.ok(/#mini-header\.faded\s*\{\s*opacity:\s*0/.test(css), '缺少 .faded 淡出样式');
  const js = read('renderer/minimap.js');
  assert.ok(/function revealKillHeader\(/.test(js), '缺少 revealKillHeader（恢复显示 + 重置倒计时）');
  assert.ok(/sec \* 1000/.test(js), '淡出定时器应按配置的秒数计时');
  assert.ok(/classList\.add\('faded'\)/.test(js), '到时间应给标题条加 faded 类');
  assert.ok(/miniKillFadeSec/.test(js), '雷达应读取 miniKillFadeSec 配置');
  assert.ok(/pointerenter[\s\S]{0,140}revealKillHeader\(\)/.test(js), '鼠标移到标题条上应重新亮起');
  assert.ok(/contentSig !== lastKillContentSig/.test(js), '任务内容变化才重新亮起并重置倒计时');
});

test('地图上不显示任务名字：任务标记悬停提示不写任务名，也不画文字标签', () => {
  const mv = read('renderer/common/map-view.js');
  const render = mv.slice(mv.indexOf('#renderQuests()'), mv.indexOf('setMarkerToggles('));
  assert.ok(render.length > 500, '没找到 #renderQuests');
  assert.ok(!/item\.label/.test(render), '任务图层不应再引用 item.label（任务名不显示在地图上）');
  assert.ok(!/task\.name/.test(render), '任务图层不应显示 task.name');
  assert.ok(render.includes('任务标记${ownerTip}'), '地点标记提示应为「任务标记…」');
  assert.ok(render.includes('任务物品刷新点${ownerTip}'), '刷新点提示应为「任务物品刷新点…」');
  assert.ok(render.includes('ownersText'), '仍要保留是谁勾选的信息（ownersText）');
  // 不要新增任何 <text> 形式的任务名标签
  assert.ok(!/createElementNS\([^)]*'text'\)[\s\S]{0,200}(item|task)\.(label|name)/.test(render), '不应把任务名画成 SVG 文字');
});

test('标志可以调整大小：任务标记跟随「标记大小」缩放，滑块上限 3x', async () => {
  const { fieldOf } = await import('../renderer/common/settings-live.js');
  const f = fieldOf('#set-marker-scale');
  assert.ok(f);
  assert.strictEqual(f.max, 3);
  const html = read('renderer/map.html');
  assert.ok(/id="set-marker-scale"[^>]*min="0\.5"[^>]*max="3"/.test(html), '标记大小滑块上限应为 3');
  const mv = read('renderer/common/map-view.js');
  const render = mv.slice(mv.indexOf('#renderQuests()'), mv.indexOf('setMarkerToggles('));
  assert.ok(/Math\.max\(0\.5, Math\.min\(3, this\.markerScale/.test(render), '任务标记缩放应读取 markerScale 并夹在 0.5~3');
  assert.ok(/const qBox = QUEST_BOX \* qs/.test(render), '地点小框尺寸应随标记大小缩放');
  assert.ok(/const qSpotR = 6\.5 \* qs/.test(render), '刷新点虚线圈半径应随标记大小缩放');
  assert.ok(/setMarkerScale\(v\)[\s\S]{0,120}#renderOverlay\(\)/.test(mv), '改标记大小应立刻重画图层');
});
