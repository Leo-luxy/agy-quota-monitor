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
  readSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR_NAME = basename(dirname(dirname(fileURLToPath(import.meta.url)))) || 'quota-monitor';
const CONV_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
const TAIL_BYTES = 64 * 1024;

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
 * 读取 transcript.jsonl 末尾最多 64KB，提取最新步骤与最近一条 PLANNER_RESPONSE 快照。
 */
function readTranscriptTailSnapshot(transcriptPath) {
  const empty = {
    lastStepIndex: null,
    lastStepType: null,
    lastPlannerStepIndex: null,
    lastPlannerHasToolCalls: null,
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

    const readSize = Math.min(st.size, TAIL_BYTES);
    const startPos = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    const bytesRead = readSync(fd, buf, 0, readSize, startPos);
    if (bytesRead <= 0) return empty;

    let text = buf.subarray(0, bytesRead).toString('utf-8');
    // 若从文件中间截断读取，丢弃首个可能不完整的行
    if (startPos > 0) {
      const firstNl = text.indexOf('\n');
      text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
    }

    const lines = text.split('\n');
    let lastStepIndex = null;
    let lastStepType = null;
    let lastPlannerStepIndex = null;
    let lastPlannerHasToolCalls = null;
    let lastPlannerOutputTokens = null;

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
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
        lastPlannerOutputTokens = Number.isFinite(Number(row.output_tokens))
          ? Number(row.output_tokens)
          : null;
      }

      if (lastStepIndex !== null && lastPlannerStepIndex !== null) {
        break;
      }
    }

    return {
      lastStepIndex,
      lastStepType,
      lastPlannerStepIndex,
      lastPlannerHasToolCalls,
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
    const telemetryDir = join(appDataDir, 'sidecar_data', PLUGIN_DIR_NAME, 'quota_card', 'data', 'telemetry');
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
        lastStepIndex: snap.lastStepIndex,
      };
    }

    if (record) {
      appendFileSync(outFile, `${JSON.stringify(record)}\n`, 'utf-8');
    }
  } catch {
    // 静默容错，绝不影响宿主 Agent 流程
  }
}

await main();
process.stdout.write('{}\n');
process.exit(0);
