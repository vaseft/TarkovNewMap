'use strict';

/**
 * 日志任务同步（src/quest-sync.js）单测：
 *  - 交易商消息 JSON 的识别（type 10/12/11 + templateId 前后缀）
 *  - 从 output 日志文本里抠事件（含"JSON 还没写完"的增量场景）
 *  - 状态机（接取 → 进行中；完成/失败 → 终态；旧事件不回退）
 *  - QuestSync：回补扫描 / 增量追读 / 落盘后重启不重读
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  QuestSync, classifyQuestMessage, extractQuestEvents, applyQuestEvent, snapshotOf,
} = require('../src/quest-sync');

const QID = '6b2396a07833ef20140f9f64';

function msgJson({ type, templateId, dt = 1798461362, uid = '5c0647fdd443bc2504c2d371' }) {
  return JSON.stringify({
    type: 'new_message',
    eventId: '6b3257b2fe50bbd4201a56f0',
    dialogId: uid,
    message: { _id: 'x', uid, type, dt, text: 'quest started', templateId, hasRewards: type === 12 },
  }, null, 2);
}

function logChunk(ts, json, who = 'push-notifications') {
  return [
    `${ts}|1.4.0.0.49581|Info|output|${who}|Got notification | ChatMessageReceived`,
    json,
    '',
  ].join('\n');
}

test('classifyQuestMessage：description=接取 / successMessageText=完成 / failMessageText=失败', () => {
  assert.deepStrictEqual(
    classifyQuestMessage({ type: 'new_message', message: { type: 10, dt: 100, uid: 't1', templateId: `${QID} description` } }),
    { questId: QID, kind: 'accepted', trader: 't1', at: 100000 },
  );
  // 完成消息的 templateId 可能带额外的 traderId / 0 尾巴
  assert.deepStrictEqual(
    classifyQuestMessage({ type: 'new_message', message: { type: 12, dt: 200, uid: 't1', templateId: `${QID} successMessageText 54cb50c76803fa8b248b4571 0` } }),
    { questId: QID, kind: 'completed', trader: 't1', at: 200000 },
  );
  assert.strictEqual(
    classifyQuestMessage({ type: 'new_message', message: { type: 11, templateId: `${QID} failMessageText` } }).kind,
    'failed',
  );
  // 非任务消息 / 怪模板（templateId 是 "<id> 0"）一律忽略
  assert.strictEqual(classifyQuestMessage({ type: 'new_message', message: { type: 12, templateId: `${QID} 0` } }), null);
  assert.strictEqual(classifyQuestMessage({ type: 'new_message', message: { type: 4, templateId: '5bdabfb886f7743e152e867e 0' } }), null);
  assert.strictEqual(classifyQuestMessage({ type: 'RagfairOfferSold' }), null);
  assert.strictEqual(classifyQuestMessage(null), null);
});

test('extractQuestEvents：从 output 日志文本里抠出事件，忽略其它通知', () => {
  const text = [
    '2026-12-28 20:35:20.000|1.4.0.0.49581|Info|output|push-notifications|Got notification | RagfairOfferSold',
    JSON.stringify({ type: 'RagfairOfferSold', eventId: 'e1' }, null, 2),
    logChunk('2026-12-28 20:36:02.000', msgJson({ type: 12, templateId: `${QID} successMessageText` })),
    logChunk('2026-12-28 20:36:08.000', msgJson({ type: 10, templateId: '608a768d82e40b3c727fd17d description' })),
  ].join('\n');
  const { events, consumed } = extractQuestEvents(text);
  assert.strictEqual(consumed, text.length);
  assert.strictEqual(events.length, 2);
  assert.strictEqual(events[0].questId, QID);
  assert.strictEqual(events[0].kind, 'completed');
  assert.strictEqual(events[0].at, 1798461362 * 1000);
  assert.strictEqual(events[1].questId, '608a768d82e40b3c727fd17d');
  assert.strictEqual(events[1].kind, 'accepted');
});

test('extractQuestEvents：JSON 只写了一半时回退到通知标记处，等下次补齐', () => {
  const full = logChunk('2026-12-28 20:36:02.000', msgJson({ type: 12, templateId: `${QID} successMessageText` }));
  const cut = full.slice(0, full.length - 40); // 截断在 JSON 中间
  const first = extractQuestEvents(cut);
  assert.strictEqual(first.events.length, 0, '半条 JSON 不应解析出事件');
  assert.ok(first.consumed < cut.length, '必须回退（把没写完的那段留给下次）');
  // 模拟"日志又追加了剩下的部分"：从 consumed 开始读
  const rest = cut.slice(first.consumed) + full.slice(cut.length);
  const second = extractQuestEvents(rest);
  assert.strictEqual(second.events.length, 1);
  assert.strictEqual(second.events[0].kind, 'completed');
  assert.strictEqual(second.consumed, rest.length);
});

test('applyQuestEvent：状态机（接取→进行中，完成/失败为终态，旧事件不回退）', () => {
  const st = { quests: {} };
  assert.strictEqual(applyQuestEvent(st, { questId: QID, kind: 'accepted', at: 1000, trader: 't1' }), true);
  assert.strictEqual(st.quests[QID].status, 'active');
  assert.strictEqual(applyQuestEvent(st, { questId: QID, kind: 'completed', at: 2000 }), true);
  assert.strictEqual(st.quests[QID].status, 'done');
  assert.strictEqual(st.quests[QID].completedAt, 2000);
  // 回放更早的"接取"不能把已完成改回进行中
  assert.strictEqual(applyQuestEvent(st, { questId: QID, kind: 'accepted', at: 500 }), false);
  assert.strictEqual(st.quests[QID].status, 'done');
  // 下一轮角色/重做：更晚的接取事件把任务重新变回进行中
  assert.strictEqual(applyQuestEvent(st, { questId: QID, kind: 'accepted', at: 3000 }), true);
  assert.strictEqual(st.quests[QID].status, 'active');
  assert.strictEqual(st.quests[QID].completedAt, undefined);
  // 失败是终态
  assert.strictEqual(applyQuestEvent(st, { questId: 'other', kind: 'failed', at: 4000 }), true);
  assert.strictEqual(st.quests.other.status, 'failed');
  // 快照不暴露内部字段
  const snap = snapshotOf(st);
  assert.strictEqual(snap.quests[QID].status, 'active');
  assert.ok(!('_lastKind' in snap.quests[QID]));
});

test('QuestSync：回补 / 增量追读 / 重启不重读（状态落盘）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takov-quest-sync-'));
  try {
    const root = path.join(tmp, 'Logs');
    const sessA = path.join(root, 'log_2026.12.27_10-00-00_1.4.0.0.49581');
    const sessB = path.join(root, 'log_2026.12.28_09-00-00_1.4.0.0.49581');
    fs.mkdirSync(sessA, { recursive: true });
    fs.mkdirSync(sessB, { recursive: true });
    const fileA = path.join(sessA, '2026.12.27_10-00-00_1.4.0.0.49581 output_000.log');
    const fileB = path.join(sessB, '2026.12.28_09-00-00_1.4.0.0.49581 output_000.log');
    fs.writeFileSync(fileA, logChunk('2026-12-27 10:01:00.000', msgJson({ type: 10, templateId: `${QID} description`, dt: 1798400000 })));
    fs.writeFileSync(fileB, logChunk('2026-12-28 09:01:00.000', msgJson({ type: 10, templateId: '608a768d82e40b3c727fd17d description', dt: 1798500000 })));
    const stateFile = path.join(tmp, 'quest-sync.json');
    const updates = [];
    const qs = new QuestSync({ root, stateFile, onUpdate: (s) => updates.push(s), pollMs: 100000 });
    qs.bootstrap();
    assert.strictEqual(qs.state.quests[QID].status, 'active');
    assert.strictEqual(qs.state.quests['608a768d82e40b3c727fd17d'].status, 'active');
    assert.ok(updates.length >= 1, '回补后要通知一次');
    assert.ok(fs.existsSync(stateFile), '状态要落盘');

    // 实时：最新会话的 output 日志追加一条"完成"
    fs.appendFileSync(fileB, logChunk('2026-12-28 10:00:00.000', msgJson({ type: 12, templateId: `${QID} successMessageText`, dt: 1798505000 })));
    qs.poll();
    assert.strictEqual(qs.state.quests[QID].status, 'done');
    assert.strictEqual(qs.state.quests[QID].completedAt, 1798505000000);

    // 重启：新实例读同一份状态，不重读旧日志、状态保持
    const qs2 = new QuestSync({ root, stateFile, onUpdate: () => {}, pollMs: 100000 });
    const beforeBytes = qs2.state.scannedBytes;
    qs2.bootstrap();
    assert.strictEqual(qs2.state.quests[QID].status, 'done');
    assert.strictEqual(qs2.state.scannedBytes, beforeBytes, '已读过的文件不应重复计算字节');
    assert.strictEqual(qs2.state.files[`log_2026.12.28_09-00-00_1.4.0.0.49581/${path.basename(fileB)}`].offset, fs.statSync(fileB).size);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
