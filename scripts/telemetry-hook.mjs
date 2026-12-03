#!/usr/bin/env node
/**
 * Quota Monitor 生命周期计时 Hook
 *
 * 监听 PreInvocation / PostInvocation / Stop 事件，以毫秒级精度记录单步模型调用起止时间
 * 到 sidecar_data/quota-monitor/quota_card/data/telemetry/<conversationId>.jsonl。
 * 绝不向 stdout 注入任何系统消息，任何异常均静默回退并恒定输出 {}，保证不阻塞执行循环。
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR_NAME = basename(dirname(dirname(fileURLToPath(import.meta.url)))) || 'quota-monitor';
const CONV_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
const TAIL_BYTES = 64 * 1024;
const MAX_TAIL_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_POST_SNAPSHOT_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const POST_SNAPSHOT_MIN_INTERVAL_MS = 30 * 1000;

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    process.stdin.on('error', () => resolve(''));
  });
}

/**
 * 从 transcriptPath 或 artifactDirectoryPath 向上查找名为 brain 的目录，取其父目录作为 appDataDir。
 */
function resolveAppDataDir(payload) {
  const candidates = [payload?.transcriptPath, payload?.artifactDirectoryPath].filter(
    (p) => typeof p === 'string' && p.trim()
  );
  for (const raw of candidates) {
    let cur = raw.trim();
    for (let i = 0; i < 12; i++) {
      if (basename(cur) === 'brain') {
        return dirname(cur);
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return join(homedir(), '.gemini', 'antigravity');
}

/**
 * 从文件末尾渐进式向后分块读取 transcript.jsonl（最多 4MB），提取最新步骤与最近一条 PLANNER_RESPONSE 快照。
 * 以 Buffer 边界拼接残缺行，避免在多字节 UTF-8 字符中间截断导致乱码。
 */
function readTranscriptTailSnapshot(transcriptPath) {
  const empty = {
    lastStepIndex: null,
    lastStepType: null,
    lastPlannerStepIndex: null,
    lastPlannerHasToolCalls: null,
    lastPlannerCreatedAt: null,
    lastPlannerInputTokens: null,
    lastPlannerCacheReadTokens: null,
    lastPlannerCacheWriteTokens: null,
    lastPlannerOutputTokens: null,
  };
  if (!transcriptPath || typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) {
    return empty;
  }

  let fd = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const st = fstatSync(fd);
    if (!st.size) return empty;

    let endPos = st.size;
    let scannedBytes = 0;
    let chunkSize = TAIL_BYTES;
    let tailCarry = Buffer.alloc(0);

    let lastStepIndex = null;
    let lastStepType = null;
    let lastPlannerStepIndex = null;
    let lastPlannerHasToolCalls = null;
    let lastPlannerCreatedAt = null;
    let lastPlannerInputTokens = null;
    let lastPlannerCacheReadTokens = null;
    let lastPlannerCacheWriteTokens = null;
    let lastPlannerOutputTokens = null;

    while (endPos > 0 && scannedBytes < MAX_TAIL_SCAN_BYTES) {
      const remainingBudget = MAX_TAIL_SCAN_BYTES - scannedBytes;
      const readSize = Math.min(endPos, chunkSize, remainingBudget);
      if (readSize <= 0) break;

      const startPos = endPos - readSize;
      const chunkBuf = Buffer.allocUnsafe(readSize);
      let offset = 0;
      while (offset < readSize) {
        const n = readSync(fd, chunkBuf, offset, readSize - offset, startPos + offset);
        if (n <= 0) break;
        offset += n;
      }
      if (offset <= 0) break;

      scannedBytes += offset;
      endPos = startPos;

      const validChunk = offset === readSize ? chunkBuf : chunkBuf.subarray(0, offset);
      const combined = tailCarry.length > 0 ? Buffer.concat([validChunk, tailCarry]) : validChunk;

      let completeSlice;
      if (startPos > 0) {
        const firstNl = combined.indexOf(0x0a);
        if (firstNl === -1) {
          tailCarry = Buffer.from(combined);
          chunkSize = Math.min(chunkSize * 4, 1024 * 1024);
          continue;
        }
        tailCarry = Buffer.from(combined.subarray(0, firstNl));
        completeSlice = combined.subarray(firstNl + 1);
      } else {
        tailCarry = Buffer.alloc(0);
        completeSlice = combined;
      }

      const lines = completeSlice.toString('utf-8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        if (lastStepIndex !== null && !line.includes('PLANNER_RESPONSE')) continue;

        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (!row || typeof row !== 'object') continue;

        if (lastStepIndex === null) {
          lastStepIndex = Number.isFinite(Number(row.step_index)) ? Number(row.step_index) : null;
          lastStepType = typeof row.type === 'string' ? row.type : null;
        }

        if (lastPlannerStepIndex === null && row.type === 'PLANNER_RESPONSE') {
          lastPlannerStepIndex = Number.isFinite(Number(row.step_index)) ? Number(row.step_index) : null;
          lastPlannerHasToolCalls = Array.isArray(row.tool_calls) && row.tool_calls.length > 0;
          lastPlannerCreatedAt = typeof row.created_at === 'string' ? row.created_at : null;
          lastPlannerInputTokens = Number.isFinite(Number(row.input_tokens))
            ? Math.max(0, Number(row.input_tokens))
            : null;
          lastPlannerCacheReadTokens = Number.isFinite(Number(row.cache_read_tokens))
            ? Math.max(0, Number(row.cache_read_tokens))
            : null;
          const rawCacheWrite = row.cache_creation_tokens ?? row.cache_creation_input_tokens;
          lastPlannerCacheWriteTokens = Number.isFinite(Number(rawCacheWrite))
            ? Math.max(0, Number(rawCacheWrite))
            : null;
          lastPlannerOutputTokens = Number.isFinite(Number(row.output_tokens))
            ? Math.max(0, Number(row.output_tokens))
            : null;
        }

        if (lastStepIndex !== null && lastPlannerStepIndex !== null) {
          break;
        }
      }

      if (lastStepIndex !== null && lastPlannerStepIndex !== null) {
        break;
      }
      chunkSize = Math.min(chunkSize * 4, 1024 * 1024);
    }

    return {
      lastStepIndex,
      lastStepType,
      lastPlannerStepIndex,
      lastPlannerHasToolCalls,
      lastPlannerCreatedAt,
      lastPlannerInputTokens,
      lastPlannerCacheReadTokens,
      lastPlannerCacheWriteTokens,
      lastPlannerOutputTokens,
    };
  } catch {
    return empty;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

function toLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 与 telemetry.mjs 口径一致：按本地日期聚合 transcript 中的 PLANNER_RESPONSE Token 消耗。
 */
function parseTranscriptDaily(text) {
  const byDate = Object.create(null);
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.includes('PLANNER_RESPONSE')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || row.type !== 'PLANNER_RESPONSE' || typeof row.created_at !== 'string') continue;
    const ms = Date.parse(row.created_at);
    if (!Number.isFinite(ms)) continue;

    const dateKey = toLocalDateKey(ms);
    let bucket = byDate[dateKey];
    if (!bucket) {
      bucket = { uncachedIn: 0, cacheRead: 0, cacheWrite: 0, output: 0, steps: 0 };
      byDate[dateKey] = bucket;
    }

    bucket.uncachedIn += Math.max(0, Number(row.input_tokens) || 0);
    bucket.cacheRead += Math.max(0, Number(row.cache_read_tokens) || 0);
    bucket.cacheWrite += Math.max(
      0,
      Number(row.cache_creation_tokens ?? row.cache_creation_input_tokens) || 0
    );
    bucket.output += Math.max(0, Number(row.output_tokens) || 0);
    bucket.steps += 1;
  }
  return byDate;
}

/**
 * 为当前对话持久化每日汇总快照，避免删除工作区或异常中断后丢失累计 Token 记录。
 * PostInvocation 时按 minIntervalMs 节流并限制最大体积；Stop 时无节流全量刷盘。
 */
function writeActivitySnapshot(
  transcriptPath,
  snapshotDir,
  convId,
  now,
  { minIntervalMs = 0, maxTranscriptBytes = MAX_SNAPSHOT_TRANSCRIPT_BYTES } = {}
) {
  let tmpFile = '';
  try {
    if (!transcriptPath || typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) return;
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0 || st.size > maxTranscriptBytes) return;

    const snapshotFile = join(snapshotDir, `${convId}.json`);
    if (existsSync(snapshotFile)) {
      try {
        const existing = JSON.parse(readFileSync(snapshotFile, 'utf-8'));
        if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
          return;
        }
        if (
          minIntervalMs > 0 &&
          Number.isFinite(Number(existing?.updatedAt)) &&
          now - Number(existing.updatedAt) < minIntervalMs
        ) {
          return;
        }
      } catch {
        // 快照损坏时覆盖重写
      }
    }

    const text = readFileSync(transcriptPath, 'utf-8');
    const byDate = parseTranscriptDaily(text);
    if (Object.keys(byDate).length === 0) return;

    mkdirSync(snapshotDir, { recursive: true });
    tmpFile = `${snapshotFile}.${process.pid}.${now}.tmp`;
    const payload = {
      version: 1,
      conversationId: convId,
      mtimeMs: st.mtimeMs,
      size: st.size,
      updatedAt: now,
      byDate,
    };
    writeFileSync(tmpFile, JSON.stringify(payload), 'utf-8');
    renameSync(tmpFile, snapshotFile);
    tmpFile = '';
  } catch {
    if (tmpFile) {
      try {
        unlinkSync(tmpFile);
      } catch {
        // 忽略清理异常
      }
    }
  }
}

async function main() {
  const now = Date.now();
  try {
    const raw = await readStdin();
    if (!raw || !raw.trim()) return;

    const payload = JSON.parse(raw);
    if (!payload || typeof payload !== 'object') return;

    const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
    if (!CONV_ID_RE.test(convId)) return;

    const eventName = typeof payload.hookEventName === 'string' ? payload.hookEventName.trim() : '';
    if (!eventName) return;

    const appDataDir = resolveAppDataDir(payload);
    const dataDir = join(appDataDir, 'sidecar_data', PLUGIN_DIR_NAME, 'quota_card', 'data');
    const telemetryDir = join(dataDir, 'telemetry');
    const snapshotDir = join(dataDir, 'activity-snapshots');
    mkdirSync(telemetryDir, { recursive: true });
    const outFile = join(telemetryDir, `${convId}.jsonl`);

    let record = null;
    if (eventName === 'PreInvocation') {
      record = {
        event: 'pre',
        ts: now,
        invocationNum: Number.isFinite(Number(payload.invocationNum)) ? Number(payload.invocationNum) : null,
        initialNumSteps: Number.isFinite(Number(payload.initialNumSteps)) ? Number(payload.initialNumSteps) : null,
        modelName: typeof payload.modelName === 'string' ? payload.modelName : '',
      };
    } else if (eventName === 'PostInvocation') {
      const snap = readTranscriptTailSnapshot(payload.transcriptPath);
      record = {
        event: 'post',
        ts: now,
        invocationNum: Number.isFinite(Number(payload.invocationNum)) ? Number(payload.invocationNum) : null,
        initialNumSteps: Number.isFinite(Number(payload.initialNumSteps)) ? Number(payload.initialNumSteps) : null,
        modelName: typeof payload.modelName === 'string' ? payload.modelName : '',
        ...snap,
      };
    } else if (eventName === 'Stop') {
      const snap = readTranscriptTailSnapshot(payload.transcriptPath);
      record = {
        event: 'stop',
        ts: now,
        executionNum: Number.isFinite(Number(payload.executionNum)) ? Number(payload.executionNum) : null,
        terminationReason: typeof payload.terminationReason === 'string' ? payload.terminationReason : '',
        fullyIdle: Boolean(payload.fullyIdle),
        ...snap,
      };
    }

    if (record) {
      appendFileSync(outFile, `${JSON.stringify(record)}\n`, 'utf-8');
    }

    if (eventName === 'Stop') {
      writeActivitySnapshot(payload.transcriptPath, snapshotDir, convId, now);
    } else if (eventName === 'PostInvocation') {
      writeActivitySnapshot(payload.transcriptPath, snapshotDir, convId, now, {
        minIntervalMs: POST_SNAPSHOT_MIN_INTERVAL_MS,
        maxTranscriptBytes: MAX_POST_SNAPSHOT_TRANSCRIPT_BYTES,
      });
    }
  } catch {
    // 静默容错，绝不影响宿主 Agent 流程
  }
}

await main();
process.stdout.write('{}\n');
process.exit(0);
