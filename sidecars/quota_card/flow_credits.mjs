import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function resolveFlowCreditsPath() {
  const custom = process.env.FLOW_CREDITS_PATH?.trim();
  if (custom) return resolve(custom);
  return join(homedir(), '.gemini', 'config', 'plugins', 'flow-studio', 'credits-snapshot.json');
}

/**
 * 纯本地只读读取 Flow Studio 写入的合规积分快照（绝不联网抓包或读浏览器 Cookie）。
 */
export function readFlowCreditsSnapshot(overridePath = null) {
  const snapshotPath = overridePath ? resolve(overridePath) : resolveFlowCreditsPath();
  if (!existsSync(snapshotPath)) {
    return {
      ok: true,
      available: false,
      remaining: null,
      total: null,
      usedThisCycle: 0,
      resetDate: null,
      observedAt: null,
      source: null,
      recentEntries: [],
      snapshotPath,
    };
  }

  try {
    const data = JSON.parse(readFileSync(snapshotPath, 'utf-8'));
    const remaining = typeof data.remaining === 'number' ? data.remaining : null;
    const total = typeof data.total === 'number' && data.total > 0 ? data.total : null;
    return {
      ok: true,
      available: remaining !== null,
      remaining,
      total,
      usedThisCycle: typeof data.usedThisCycle === 'number' ? data.usedThisCycle : 0,
      resetDate: data.resetDate || null,
      observedAt: data.observedAt || data.updatedAt || null,
      source: data.source || 'browser_observed',
      note: data.note || null,
      recentEntries: Array.isArray(data.recentEntries) ? data.recentEntries.slice(0, 5) : [],
      snapshotPath,
    };
  } catch (err) {
    return {
      ok: false,
      available: false,
      error: `读取 Flow 积分快照失败：${err?.message || err}`,
      snapshotPath,
    };
  }
}
