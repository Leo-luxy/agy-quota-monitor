import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFlowCreditsSnapshot } from './flow_credits.mjs';

test('readFlowCreditsSnapshot handles missing, valid, and corrupt files safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flow-credits-test-'));
  const target = join(dir, 'credits-snapshot.json');
  try {
    const missing = readFlowCreditsSnapshot(target);
    assert.equal(missing.ok, true);
    assert.equal(missing.available, false);

    writeFileSync(
      target,
      JSON.stringify({
        remaining: 740,
        total: 1000,
        usedThisCycle: 260,
        resetDate: '2027-01-01',
        source: 'browser_observed',
        recentEntries: [{ note: 'Shot #1', delta: 20, remainingAfter: 740, at: '2026-12-14T07:00:00Z' }],
      }),
      'utf-8'
    );

    const valid = readFlowCreditsSnapshot(target);
    assert.equal(valid.ok, true);
    assert.equal(valid.available, true);
    assert.equal(valid.remaining, 740);
    assert.equal(valid.total, 1000);
    assert.equal(valid.usedThisCycle, 260);
    assert.equal(valid.recentEntries.length, 1);

    writeFileSync(target, '{broken json', 'utf-8');
    const bad = readFlowCreditsSnapshot(target);
    assert.equal(bad.ok, false);
    assert.equal(bad.available, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
