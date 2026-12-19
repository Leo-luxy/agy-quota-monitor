import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFlowCreditsSnapshot } from './flow_credits.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-credits-test-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('缺失文件、合法快照与损坏 JSON 文件的安全处理', () => {
  withTempDir((dir) => {
    const target = join(dir, 'credits-snapshot.json');

    const missing = readFlowCreditsSnapshot(target);
    assert.equal(missing.ok, true);
    assert.equal(missing.available, false);
    assert.equal(missing.remaining, null);
    assert.equal(missing.total, null);
    assert.equal(missing.usedThisCycle, 0);
    assert.deepEqual(missing.recentEntries, []);

    writeFileSync(
      target,
      JSON.stringify({
        remaining: 740,
        total: 1000,
        usedThisCycle: 260,
        resetDate: '2027-01-01',
        observedAt: '2026-12-14T07:05:00Z',
        source: 'browser_observed',
        note: '手动核对',
        recentEntries: [
          { note: 'Shot #1', delta: 20, remainingAfter: 740, at: '2026-12-14T07:00:00Z' },
        ],
      }),
      'utf-8'
    );

    const valid = readFlowCreditsSnapshot(target);
    assert.equal(valid.ok, true);
    assert.equal(valid.available, true);
    assert.equal(valid.remaining, 740);
    assert.equal(valid.total, 1000);
    assert.equal(valid.usedThisCycle, 260);
    assert.equal(valid.resetDate, '2027-01-01');
    assert.equal(valid.observedAt, '2026-12-14T07:05:00Z');
    assert.equal(valid.source, 'browser_observed');
    assert.equal(valid.note, '手动核对');
    assert.equal(valid.recentEntries.length, 1);

    writeFileSync(target, '{broken json', 'utf-8');
    const bad = readFlowCreditsSnapshot(target);
    assert.equal(bad.ok, false);
    assert.equal(bad.available, false);
    assert.match(bad.error, /读取 Flow 积分快照失败/);
  });
});

test('顶层数值防御：过滤 Infinity、负数、零总额度与非数字字符串', () => {
  withTempDir((dir) => {
    const target = join(dir, 'credits-snapshot.json');

    // JSON 中 1e309 会被 JSON.parse 解析为 Infinity
    writeFileSync(
      target,
      '{"remaining": 1e309, "total": 0, "usedThisCycle": -50}',
      'utf-8'
    );
    const infSnap = readFlowCreditsSnapshot(target);
    assert.equal(infSnap.ok, true);
    assert.equal(infSnap.available, false);
    assert.equal(infSnap.remaining, null);
    assert.equal(infSnap.total, null);
    assert.equal(infSnap.usedThisCycle, 0);

    writeFileSync(
      target,
      JSON.stringify({
        remaining: -10,
        total: -100,
        usedThisCycle: '200',
      }),
      'utf-8'
    );
    const negSnap = readFlowCreditsSnapshot(target);
    assert.equal(negSnap.ok, true);
    assert.equal(negSnap.available, false);
    assert.equal(negSnap.remaining, null);
    assert.equal(negSnap.total, null);
    assert.equal(negSnap.usedThisCycle, 0);

    // remaining 为 0 属于合法可用余额（积分耗尽）
    writeFileSync(
      target,
      JSON.stringify({
        remaining: 0,
        total: 1000,
        usedThisCycle: 1000,
      }),
      'utf-8'
    );
    const zeroSnap = readFlowCreditsSnapshot(target);
    assert.equal(zeroSnap.ok, true);
    assert.equal(zeroSnap.available, true);
    assert.equal(zeroSnap.remaining, 0);
    assert.equal(zeroSnap.total, 1000);
    assert.equal(zeroSnap.usedThisCycle, 1000);
  });
});

test('recentEntries 清洗：过滤非对象与空对象，净化 delta 与 remainingAfter 非法值', () => {
  withTempDir((dir) => {
    const target = join(dir, 'credits-snapshot.json');
    writeFileSync(
      target,
      '{"remaining": 500, "total": 1000, "recentEntries": [' +
        'null, 42, "bad", [1,2], {}, ' +
        '{"note": "  Shot A  ", "delta": 1e309, "remainingAfter": -5, "at": " 2026-12-14T08:00:00Z "}, ' +
        '{"note": 123, "delta": "25", "remainingAfter": 475, "at": null}' +
        ']}',
      'utf-8'
    );

    const snap = readFlowCreditsSnapshot(target);
    assert.equal(snap.ok, true);
    assert.equal(snap.recentEntries.length, 2);
    assert.deepEqual(snap.recentEntries[0], {
      note: 'Shot A',
      delta: null,
      remainingAfter: null,
      at: '2026-12-14T08:00:00Z',
    });
    assert.deepEqual(snap.recentEntries[1], {
      note: null,
      delta: null,
      remainingAfter: 475,
      at: null,
    });
  });
});

test('recentEntries 先清洗再截断，最多保留 5 条有效记录', () => {
  withTempDir((dir) => {
    const target = join(dir, 'credits-snapshot.json');
    const entries = [
      null,
      {},
      'invalid',
      ...Array.from({ length: 7 }, (_, i) => ({
        note: `Shot #${i + 1}`,
        delta: 10,
        remainingAfter: 900 - i * 10,
        at: `2026-12-14T08:0${i}:00Z`,
      })),
    ];

    writeFileSync(target, JSON.stringify({ remaining: 830, recentEntries: entries }), 'utf-8');
    const snap = readFlowCreditsSnapshot(target);
    assert.equal(snap.ok, true);
    assert.equal(snap.recentEntries.length, 5);
    assert.equal(snap.recentEntries[0].note, 'Shot #1');
    assert.equal(snap.recentEntries[4].note, 'Shot #5');
  });
});

test('字符串字段安全类型收敛与 updatedAt 回退', () => {
  withTempDir((dir) => {
    const target = join(dir, 'credits-snapshot.json');
    writeFileSync(
      target,
      JSON.stringify({
        remaining: 620,
        source: '   ',
        note: { bad: true },
        resetDate: 20270101,
        observedAt: '',
        updatedAt: '  2026-12-14T09:00:00Z  ',
        recentEntries: 'not-an-array',
      }),
      'utf-8'
    );

    const snap = readFlowCreditsSnapshot(target);
    assert.equal(snap.ok, true);
    assert.equal(snap.available, true);
    assert.equal(snap.source, 'browser_observed');
    assert.equal(snap.note, null);
    assert.equal(snap.resetDate, null);
    assert.equal(snap.observedAt, '2026-12-14T09:00:00Z');
    assert.deepEqual(snap.recentEntries, []);
  });
});

test('顶层非法结构（null / 数组 / 原始值）与空对象防御', () => {
  withTempDir((dir) => {
    const target = join(dir, 'credits-snapshot.json');

    for (const payload of ['null', '[]', '"hello"', '123']) {
      writeFileSync(target, payload, 'utf-8');
      const res = readFlowCreditsSnapshot(target);
      assert.equal(res.ok, false);
      assert.equal(res.available, false);
      assert.match(res.error, /JSON 对象/);
    }

    writeFileSync(target, '{}', 'utf-8');
    const emptyObj = readFlowCreditsSnapshot(target);
    assert.equal(emptyObj.ok, true);
    assert.equal(emptyObj.available, false);
    assert.equal(emptyObj.remaining, null);
    assert.equal(emptyObj.total, null);
    assert.equal(emptyObj.usedThisCycle, 0);
    assert.equal(emptyObj.source, 'browser_observed');
    assert.deepEqual(emptyObj.recentEntries, []);
  });
});
