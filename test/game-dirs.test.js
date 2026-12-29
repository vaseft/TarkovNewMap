'use strict';

/**
 * 游戏目录探测（src/game-dirs.js）单测
 * 背景：1.4.0.0 起日志从 `文档\Escape from Tarkov\Logs` 搬到 `游戏目录\build\Logs`，
 * Steam 装在别的盘时旧探测找不到 —— 这里盯住"Steam 库解析"和"哪个目录正在写"的挑选规则。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseSteamLibraryFolders, steamGameRoots, commonGameRoots, newestSessionTs, pickBestLogsDir,
} = require('../src/game-dirs');

test('parseSteamLibraryFolders：新旧两种 vdf 格式都能解析出库路径，且不会把 apps 段的数字键值当路径', () => {
  const vdf = `"libraryfolders"
{
	"0"
	{
		"path"		"D:\\\\Program Files (x86)\\\\Steam"
		"label"		""
		"apps"
		{
			"228980"		"91221265"
			"5538620"		"105525082"
		}
	}
	"1"
	{
		"path"		"E:\\\\SteamLibrary"
		"apps"
		{
			"632360"		"91733209833"
		}
	}
	"2"
	{
		"path"		"/home/user/SteamLibrary"
	}
}`;
  assert.deepStrictEqual(parseSteamLibraryFolders(vdf), ['D:\\Program Files (x86)\\Steam', 'E:\\SteamLibrary', '/home/user/SteamLibrary']);
  assert.deepStrictEqual(parseSteamLibraryFolders(''), []);
  // 老格式：以序号为键的 "1" "D:\\SteamLibrary"
  assert.deepStrictEqual(parseSteamLibraryFolders('"LibraryFolders"\n{\n "1" "D:\\\\SteamLibrary"\n}'), ['D:\\SteamLibrary']);
});

test('steamGameRoots / commonGameRoots：拼出 EFT 安装根（含 Steam 库与各盘符常见位置）', () => {
  const roots = steamGameRoots(['E:\\SteamLibrary']);
  assert.strictEqual(roots[0], path.join('E:\\SteamLibrary', 'steamapps', 'common', 'Escape from Tarkov'));
  const common = commonGameRoots(['E']);
  assert.ok(common.some((p) => /E:\\SteamLibrary\\steamapps\\common\\Escape from Tarkov$/i.test(p)));
  assert.ok(common.some((p) => /E:\\Battlestate Games\\EFT$/i.test(p)));
});

test('newestSessionTs / pickBestLogsDir：会话更新（1.4 的 build\\Logs）胜过文档里的旧目录；空目录不算', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takov-dirs-'));
  try {
    const oldDocs = path.join(tmp, 'Documents', 'Logs');
    const newBuild = path.join(tmp, 'EFT', 'build', 'Logs');
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(path.join(oldDocs, 'log_2026.09.01_10-00-00_1.3.0.0.1'), { recursive: true });
    fs.mkdirSync(path.join(newBuild, 'log_2026.12.29_13-57-36_1.4.0.0.49581'), { recursive: true });
    fs.writeFileSync(path.join(newBuild, 'log_2026.12.29_13-57-36_1.4.0.0.49581', 'x application_000.log'), 'x');
    fs.mkdirSync(empty, { recursive: true });

    assert.ok(newestSessionTs(newBuild) > newestSessionTs(oldDocs), '新目录的会话更新');
    assert.strictEqual(newestSessionTs(empty), 0);

    // 候选顺序把旧目录放前面也没用：按"最新会话时间"挑
    const pick = pickBestLogsDir([empty, oldDocs, newBuild, oldDocs], {
      exists: (p) => fs.existsSync(p),
      newestTs: (p) => newestSessionTs(p),
    });
    assert.strictEqual(pick.dir, newBuild);
    assert.ok(pick.sessionTs > 0);

    // 一个都不存在 -> null
    const none = pickBestLogsDir([path.join(tmp, 'nope')], { exists: (p) => fs.existsSync(p), newestTs: (p) => newestSessionTs(p) });
    assert.strictEqual(none.dir, null);
    // 存在但都是空目录 -> 返回第一个存在的（不至于退回默认值）
    const onlyEmpty = pickBestLogsDir([empty], { exists: (p) => fs.existsSync(p), newestTs: (p) => newestSessionTs(p) });
    assert.strictEqual(onlyEmpty.dir, empty);
    assert.strictEqual(onlyEmpty.sessionTs, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
