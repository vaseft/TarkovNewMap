'use strict';

/**
 * 小地图「顶部标题条」几何（v3.0：小地图上方显示本图杀人任务）单测
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  MINI_HEADER_H, miniWindowSize, clampRectToWorkArea, dragTargetRect, resizeAroundDiscCenter,
} = require('../src/mini-geometry');

test('miniWindowSize：窗口 = 圆盘边长 + 标题条高度', () => {
  assert.deepStrictEqual(miniWindowSize(300, 76), { width: 300, height: 376 });
  assert.deepStrictEqual(miniWindowSize(300, 0), { width: 300, height: 300 });
  assert.strictEqual(MINI_HEADER_H, 76);
});

test('clampRectToWorkArea / dragTargetRect：至少保留 KEEP_VISIBLE 像素在工作区内', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1080 };
  const c = clampRectToWorkArea(5000, -100, 300, 376, wa);
  assert.strictEqual(c.x, 1920 - 80);
  assert.strictEqual(c.y, 0);
  const d = dragTargetRect({ x: -9999, y: 2000 }, { x: 50, y: 20 }, 300, 376, wa);
  assert.ok(d.x >= wa.x - 300 + 80);
  assert.ok(d.y <= wa.height - 80);
});

test('resizeAroundDiscCenter：缩放时圆盘中心不动（标题条高度变化也不跳）', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1080 };
  // 旧窗口：300 圆盘 + 76 标题条，位于 (1000, 200)；圆盘中心 = (1150, 200+76+150=426)
  const oldB = { x: 1000, y: 200, width: 300, height: 376 };
  const next = resizeAroundDiscCenter(oldB, 400, 76, wa);
  // 新窗口高 476；圆盘中心 = next.y + 76 + 200 应仍为 426
  assert.strictEqual(next.x + 200, 1150);
  assert.strictEqual(next.y + 76 + 200, 426);
  // 关掉标题条（headerH=0）：圆盘中心仍不动
  const next2 = resizeAroundDiscCenter(oldB, 400, 0, wa);
  assert.strictEqual(next2.x + 200, 1150);
  assert.strictEqual(next2.y + 200, 426);
});
