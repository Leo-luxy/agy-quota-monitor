import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function resolveFlowCreditsPath() {
  const custom = process.env.FLOW_CREDITS_PATH?.trim();
  if (custom) return resolve(custom);
  return join(homedir(), '.gemini', 'config', 'plugins', 'flow-studio', 'credits-snapshot.json');
}

/** 判断是否为非空普通对象 */
function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** 收敛字符串字段：仅接受非空字符串，其余回退默认值 */
function toSafeString(value, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed : fallback;
}

/** 清洗单条积分流水记录，过滤非对象/空对象并净化数值字段 */
function sanitizeRecentEntry(entry) {
  if (!isPlainObject(entry) || Object.keys(entry).length === 0) return null;
  const delta =
    typeof entry.delta === 'number' && Number.isFinite(entry.delta) ? entry.delta : null;
  const remainingAfter =
    typeof entry.remainingAfter === 'number' &&
    Number.isFinite(entry.remainingAfter) &&
    entry.remainingAfter >= 0
      ? entry.remainingAfter
      : null;
  return {
    note: toSafeString(entry.note, null),
    delta,
    remainingAfter,
    at: toSafeString(entry.at, null),
  };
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
      note: null,
      recentEntries: [],
      snapshotPath,
    };
  }

  try {
    const data = JSON.parse(readFileSync(snapshotPath, 'utf-8'));
    if (!isPlainObject(data)) {
      return {
        ok: false,
        available: false,
        error: 'Flow 积分快照格式无效：根节点必须为 JSON 对象',
        snapshotPath,
      };
    }

    const remaining =
      typeof data.remaining === 'number' && Number.isFinite(data.remaining) && data.remaining >= 0
        ? data.remaining
        : null;
    const total =
      typeof data.total === 'number' && Number.isFinite(data.total) && data.total > 0
        ? data.total
        : null;
    const usedThisCycle =
      typeof data.usedThisCycle === 'number' &&
      Number.isFinite(data.usedThisCycle) &&
      data.usedThisCycle >= 0
        ? data.usedThisCycle
        : 0;
    const recentEntries = Array.isArray(data.recentEntries)
      ? data.recentEntries.map(sanitizeRecentEntry).filter(Boolean).slice(0, 5)
      : [];

    return {
      ok: true,
      available: remaining !== null,
      remaining,
      total,
      usedThisCycle,
      resetDate: toSafeString(data.resetDate, null),
      observedAt: toSafeString(data.observedAt, null) ?? toSafeString(data.updatedAt, null),
      source: toSafeString(data.source, 'browser_observed'),
      note: toSafeString(data.note, null),
      recentEntries,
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
