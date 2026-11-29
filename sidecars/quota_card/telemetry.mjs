/**
 * Quota Monitor 遥测解析与计算模块
 *
 * 读取当前对话的 transcript.jsonl 与 Hook 计时 JSONL，计算：
 * - 缓存命中率（单步与会话累计）
 * - 上下文窗口占用百分比（结合 Language Server 模型配置与内置窗口上限映射）
 * - 端到端 Token 输出速度（优先采用 Pre/PostInvocation 毫秒级 Hook，历史步骤回退日志时间戳估算）
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR_NAME =
  basename(dirname(dirname(dirname(fileURLToPath(import.meta.url))))) || 'quota-monitor';
const CONV_ID_RE = /^[0-9a-fA-F-]{8,64}$/;
const MAX_FILE_CACHE = 16;
const IN_PROGRESS_TTL_MS = 10 * 60 * 1000;
const MIN_HOOK_ELAPSED_MS = 200;
const MIN_SECOND_GRANULARITY_ELAPSED_MS = 1000;
const MAX_ESTIMATED_SHORT_TPS = 500;
const MAX_HOOK_ELAPSED_MS = 600_000;
const MAX_TRANSCRIPT_ELAPSED_MS = 300_000;

const TIER_MAP = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

const SPECIAL_TOKENS = {
  gpt: 'GPT',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
  ai: 'AI',
  pro: 'Pro',
  flash: 'Flash',
  lite: 'Lite',
  mini: 'Mini',
  nano: 'Nano',
  ultra: 'Ultra',
  argon: 'Argon',
  neon: 'Neon',
  hydrogen: 'Hydrogen',
  carbon: 'Carbon',
  worker: 'Worker',
  claude: 'Claude',
  gemini: 'Gemini',
  sonnet: 'Sonnet',
  opus: 'Opus',
  haiku: 'Haiku',
  orchestrator: 'Orchestrator',
};

/** 通用文件解析 LRU 缓存：path -> { key: `${mtimeMs}:${size}`, parsed } */
const parsedFileCache = new Map();

function readParsedCached(filePath, parser) {
  if (!filePath || !existsSync(filePath)) return null;
  let st;
  try {
    st = statSync(filePath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  const key = `${st.mtimeMs}:${st.size}`;
  const hit = parsedFileCache.get(filePath);
  if (hit && hit.key === key) {
    // 刷新 LRU 顺序
    parsedFileCache.delete(filePath);
    parsedFileCache.set(filePath, hit);
    return hit.parsed;
  }

  let text;
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  const parsed = parser(text);
  if (parsedFileCache.has(filePath)) {
    parsedFileCache.delete(filePath);
  }
  parsedFileCache.set(filePath, { key, parsed });
  while (parsedFileCache.size > MAX_FILE_CACHE) {
    const oldest = parsedFileCache.keys().next().value;
    if (oldest === undefined) break;
    parsedFileCache.delete(oldest);
  }
  return parsed;
}

function findParentOfDir(startDir, targetName) {
  let cur = startDir;
  for (let i = 0; i < 12; i++) {
    if (basename(cur) === targetName) {
      return dirname(cur);
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * 解析 Antigravity appDataDir、brainDir 与 telemetryDir。
 */
export function resolveAppPaths({ dataDir, appDataDir } = {}) {
  let resolvedDataDir = typeof dataDir === 'string' && dataDir.trim() ? dataDir.trim() : '';
  let resolvedAppData = typeof appDataDir === 'string' && appDataDir.trim() ? appDataDir.trim() : '';

  if (resolvedDataDir) {
    if (!resolvedAppData) {
      resolvedAppData =
        findParentOfDir(resolvedDataDir, 'sidecar_data') ||
        process.env.ANTIGRAVITY_APP_DATA_DIR ||
        join(homedir(), '.gemini', 'antigravity');
    }
  } else if (resolvedAppData) {
    resolvedDataDir = join(resolvedAppData, 'sidecar_data', PLUGIN_DIR_NAME, 'quota_card', 'data');
  } else if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    resolvedDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim();
    resolvedAppData =
      findParentOfDir(resolvedDataDir, 'sidecar_data') ||
      process.env.ANTIGRAVITY_APP_DATA_DIR ||
      join(homedir(), '.gemini', 'antigravity');
  } else {
    resolvedAppData = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
    resolvedDataDir = join(resolvedAppData, 'sidecar_data', PLUGIN_DIR_NAME, 'quota_card', 'data');
  }

  return {
    appDataDir: resolvedAppData,
    brainDir: join(resolvedAppData, 'brain'),
    dataDir: resolvedDataDir,
    telemetryDir: join(resolvedDataDir, 'telemetry'),
  };
}

function normalizeModelKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function matchModelConfig(modelId, modelConfigs = []) {
  if (!modelId || !Array.isArray(modelConfigs) || modelConfigs.length === 0) return null;
  const lower = String(modelId).trim().toLowerCase();
  const norm = normalizeModelKey(lower);

  for (const cfg of modelConfigs) {
    const raw = String(cfg?.modelOrAlias?.model || '').trim().toLowerCase();
    if (raw && raw === lower) return cfg;
  }
  for (const cfg of modelConfigs) {
    const rawNorm = normalizeModelKey(cfg?.modelOrAlias?.model);
    const labelNorm = normalizeModelKey(cfg?.label);
    if ((rawNorm && rawNorm === norm) || (labelNorm && labelNorm === norm)) return cfg;
  }
  return null;
}

/**
 * 解析模型的上下文窗口上限（tokens）。
 */
export function resolveContextWindow(modelId, modelConfigs = []) {
  const cfg = matchModelConfig(modelId, modelConfigs);
  if (cfg && typeof cfg === 'object') {
    const candidateKeys = [
      'contextWindow',
      'maxContextTokens',
      'maxInputTokens',
      'maxTokens',
      'inputTokenLimit',
      'contextLength',
    ];
    for (const k of candidateKeys) {
      const val = Number(cfg[k]);
      if (Number.isFinite(val) && val >= 32768) {
        return { tokens: val, source: 'ls' };
      }
    }
  }

  const lower = String(modelId || '').toLowerCase();
  if (lower.includes('gemini') || lower.includes('orchestrator')) {
    return { tokens: 1_048_576, source: 'preset' };
  }
  if (lower.includes('claude')) {
    return { tokens: lower.includes('1m') ? 1_000_000 : 200_000, source: 'preset' };
  }
  if (lower.includes('gpt-4.1') || lower.includes('gpt4.1')) {
    return { tokens: 1_047_576, source: 'preset' };
  }
  if (lower.includes('gpt-5') || lower.includes('o3') || lower.includes('o4')) {
    return { tokens: lower.includes('400k') ? 400_000 : 200_000, source: 'preset' };
  }
  if (lower.includes('gpt-4o')) {
    return { tokens: 128_000, source: 'preset' };
  }

  return { tokens: 1_048_576, source: 'default' };
}

const INTERNAL_SLUG_LABELS = [
  [/^gemini-pro-orchestrator-neon$/i, 'Orchestrator (Neon)'],
  [/^gemini-pro-orchestrator-argon$/i, 'Orchestrator (Argon)'],
  [/^gemini-pro-orchestrator-g1-pro$/i, 'Orchestrator (G1 Pro)'],
  [/^gemini-pro-orchestrator$/i, 'Orchestrator'],
  [/^gemini-flash-worker(?:-agy)?$/i, 'Gemini Flash Worker'],
];

/**
 * 将模型 slug 转为人类可读展示名，优先采用 GetUserStatus 下发的 label，其次识别内部编排与工作模型。
 */
export function formatModelLabel(modelId, modelConfigs = []) {
  if (!modelId || typeof modelId !== 'string') return '等待模型响应';
  const trimmed = modelId.trim();
  if (!trimmed) return '等待模型响应';

  const cfg = matchModelConfig(trimmed, modelConfigs);
  if (cfg?.label) return cfg.label;

  for (const [re, mapped] of INTERNAL_SLUG_LABELS) {
    if (re.test(trimmed)) return mapped;
  }

  let base = trimmed.replace(/-tiered(?=-|$)/gi, '');
  let tier = '';
  const tierMatch = base.match(/[-_](low|medium|high|xhigh|max)$/i);
  if (tierMatch) {
    tier = TIER_MAP[tierMatch[1].toLowerCase()] || tierMatch[1];
    base = base.slice(0, tierMatch.index);
  }

  const parts = base.split(/[-_]+/).filter(Boolean);
  const words = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const lower = part.toLowerCase();
    // 如 claude-sonnet-4-5 -> Claude Sonnet 4.5
    if (
      /^\d+$/.test(part) &&
      i > 0 &&
      /^\d+$/.test(parts[i - 1]) &&
      words.length > 0 &&
      /^\d+$/.test(words[words.length - 1])
    ) {
      words[words.length - 1] = `${words[words.length - 1]}.${part}`;
      continue;
    }
    if (SPECIAL_TOKENS[lower]) {
      words.push(SPECIAL_TOKENS[lower]);
    } else if (/^\d/.test(part)) {
      words.push(part);
    } else {
      words.push(part.charAt(0).toUpperCase() + part.slice(1));
    }
  }

  let label = words.join(' ');
  if (label.startsWith('GPT ')) {
    label = `GPT-${label.slice(4)}`;
  }
  return tier ? `${label} (${tier})` : label;
}

const MODEL_CHANGE_RE = /The user changed setting\s+`Model Selection`\s+from\s+.+?\s+to\s+(.+?)\./i;

/**
 * 解析 transcript.jsonl 文本，提取全部步骤索引、用户选定模型变更记录和 PLANNER_RESPONSE 遥测明细。
 */
export function parseTranscriptLines(text) {
  const steps = [];
  const plannerIndices = [];
  let selectedModelLabel = null;
  let turnCount = 0;

  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;

    const stepIndex = Number.isFinite(Number(row.step_index))
      ? Number(row.step_index)
      : steps.length;
    const type = typeof row.type === 'string' ? row.type : '';
    const createdAt = typeof row.created_at === 'string' ? row.created_at : null;
    const createdAtMs = createdAt ? Date.parse(createdAt) : NaN;

    if (type === 'USER_INPUT') {
      turnCount += 1;
    }

    if (
      type === 'USER_INPUT' &&
      typeof row.content === 'string' &&
      row.content.includes('<USER_SETTINGS_CHANGE>')
    ) {
      const m = row.content.match(MODEL_CHANGE_RE);
      if (m && m[1]) {
        const cand = m[1].trim();
        if (cand && cand.toLowerCase() !== 'none') {
          selectedModelLabel = cand;
        }
      }
    }

    const stepEntry = {
      stepIndex,
      type,
      createdAt,
      createdAtMs,
      planner: null,
    };

    if (type === 'PLANNER_RESPONSE') {
      const uncachedIn = Math.max(0, Number(row.input_tokens) || 0);
      const cacheRead = Math.max(0, Number(row.cache_read_tokens) || 0);
      const cacheWrite = Math.max(
        0,
        Number(row.cache_creation_tokens ?? row.cache_creation_input_tokens) || 0
      );
      const output = Math.max(0, Number(row.output_tokens) || 0);
      const totalIn = uncachedIn + cacheRead + cacheWrite;
      const contextTokens = totalIn + output;
      const hasToolCalls = Array.isArray(row.tool_calls) && row.tool_calls.length > 0;

      stepEntry.planner = {
        stepIndex,
        createdAt,
        createdAtMs,
        model: typeof row.model === 'string' ? row.model : '',
        uncachedIn,
        cacheRead,
        cacheWrite,
        totalIn,
        output,
        contextTokens,
        cacheHitFraction: totalIn > 0 ? cacheRead / totalIn : null,
        hasToolCalls,
        lastToolStepCreatedAtMs: NaN,
        toolStepCount: 0,
      };
      plannerIndices.push(steps.length);
    }

    steps.push(stepEntry);
  }

  // 为每条 PLANNER_RESPONSE 查找同轮最后一个非 USER_INPUT 工具步骤时间戳（处理流式并行派发多工具的场景）
  const plannerSteps = [];
  for (const pos of plannerIndices) {
    const p = steps[pos].planner;
    for (let j = pos + 1; j < steps.length; j++) {
      const next = steps[j];
      if (next.type === 'PLANNER_RESPONSE') break;
      if (next.type !== 'USER_INPUT' && Number.isFinite(next.createdAtMs)) {
        p.lastToolStepCreatedAtMs = next.createdAtMs;
        p.toolStepCount += 1;
      }
    }
    plannerSteps.push(p);
  }

  return { steps, plannerSteps, selectedModelLabel, turnCount };
}

/**
 * 解析 Hook 写入的计时 JSONL，配对成完整的调用记录与未闭合的进行中记录。
 */
export function parseTimingLines(text) {
  const invocations = [];
  let openPre = null;

  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object' || !Number.isFinite(Number(ev.ts))) continue;

    if (ev.event === 'pre') {
      openPre = ev;
    } else if (ev.event === 'post') {
      if (openPre && ev.ts >= openPre.ts) {
        invocations.push({ pre: openPre, post: ev });
      }
      openPre = null;
    } else if (ev.event === 'stop') {
      openPre = null;
    }
  }

  return { invocations, openPre };
}

function findMatchingInvocation(step, invocations, usedInvocations) {
  // 1. 优先用 PostInvocation 写入的 lastPlannerStepIndex 精确绑定
  for (let i = 0; i < invocations.length; i++) {
    if (usedInvocations.has(i)) continue;
    const inv = invocations[i];
    if (
      Number.isFinite(inv.post.lastPlannerStepIndex) &&
      inv.post.lastPlannerStepIndex === step.stepIndex
    ) {
      usedInvocations.add(i);
      return inv;
    }
  }

  // 2. 次选用 stepIndex 落入 [initialNumSteps, lastStepIndex] 范围且时间最接近的记录
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 0; i < invocations.length; i++) {
    if (usedInvocations.has(i)) continue;
    const inv = invocations[i];
    const startStep = Number(inv.pre.initialNumSteps);
    const endStep = inv.post.lastStepIndex;
    const inStepRange =
      Number.isFinite(startStep) &&
      step.stepIndex >= startStep &&
      (endStep === null || endStep === undefined || step.stepIndex <= Number(endStep));

    const hasTs = Number.isFinite(step.createdAtMs);
    const inTimeWindow =
      hasTs && step.createdAtMs >= inv.pre.ts - 2000 && step.createdAtMs <= inv.post.ts + 2000;

    if (inStepRange || inTimeWindow) {
      const dist = hasTs ? Math.abs(step.createdAtMs - inv.pre.ts) : 0;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
  }

  if (bestIdx >= 0) {
    usedInvocations.add(bestIdx);
    return invocations[bestIdx];
  }
  return null;
}

/**
 * 综合 transcript 与 Hook 计时数据，输出完整遥测视图。
 */
export function computeTelemetry({
  transcriptParsed,
  timingParsed,
  modelConfigs = [],
  now = Date.now(),
} = {}) {
  const plannerSteps = transcriptParsed?.plannerSteps || [];
  const invocations = timingParsed?.invocations || [];
  const rawOpenPre = timingParsed?.openPre || null;

  let inProgress = null;
  if (rawOpenPre && now - rawOpenPre.ts >= 0 && now - rawOpenPre.ts < IN_PROGRESS_TTL_MS) {
    inProgress = {
      startedAt: rawOpenPre.ts,
      elapsedMs: now - rawOpenPre.ts,
      model: rawOpenPre.modelName || '',
      modelLabel: formatModelLabel(rawOpenPre.modelName, modelConfigs),
      invocationNum: rawOpenPre.invocationNum ?? null,
    };
  }

  if (plannerSteps.length === 0 && !inProgress) {
    return { empty: true };
  }

  const usedInvocations = new Set();
  let totalUncachedIn = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalIn = 0;
  let totalOutput = 0;
  let timedOutputSum = 0;
  let timedElapsedMsSum = 0;
  let timedStepCount = 0;
  let hookTimedStepCount = 0;

  const enriched = plannerSteps.map((step) => {
    totalUncachedIn += step.uncachedIn;
    totalCacheRead += step.cacheRead;
    totalCacheWrite += step.cacheWrite;
    totalIn += step.totalIn;
    totalOutput += step.output;

    const inv = findMatchingInvocation(step, invocations, usedInvocations);
    let elapsedMs = null;
    let timingSource = 'none';

    if (inv) {
      const rawHookMs = inv.post.ts - inv.pre.ts;
      if (inv.post.lastStepType === 'PLANNER_RESPONSE' || !step.hasToolCalls) {
        if (rawHookMs > 0) {
          elapsedMs = rawHookMs;
          timingSource = 'hook';
        }
      } else if (
        Number.isFinite(step.lastToolStepCreatedAtMs) &&
        step.lastToolStepCreatedAtMs > inv.pre.ts
      ) {
        elapsedMs = step.lastToolStepCreatedAtMs - inv.pre.ts;
        timingSource = 'hook_hybrid';
      }
    }

    if (
      elapsedMs === null &&
      Number.isFinite(step.lastToolStepCreatedAtMs) &&
      Number.isFinite(step.createdAtMs)
    ) {
      const diff = step.lastToolStepCreatedAtMs - step.createdAtMs;
      if (diff > 0 && diff <= MAX_TRANSCRIPT_ELAPSED_MS) {
        elapsedMs = diff;
        timingSource = 'transcript';
      }
    }

    let tokensPerSec = null;
    const minElapsed =
      timingSource === 'hook' ? MIN_HOOK_ELAPSED_MS : MIN_SECOND_GRANULARITY_ELAPSED_MS;
    if (
      elapsedMs !== null &&
      elapsedMs >= minElapsed &&
      elapsedMs <= MAX_HOOK_ELAPSED_MS &&
      step.output > 0
    ) {
      const candTps = step.output / (elapsedMs / 1000);
      const isEstimatedTruncatedSpike =
        timingSource !== 'hook' && elapsedMs < 2000 && candTps > MAX_ESTIMATED_SHORT_TPS;
      if (!isEstimatedTruncatedSpike) {
        tokensPerSec = candTps;
        timedOutputSum += step.output;
        timedElapsedMsSum += elapsedMs;
        timedStepCount += 1;
        if (timingSource === 'hook' || timingSource === 'hook_hybrid') {
          hookTimedStepCount += 1;
        }
      } else {
        timingSource = 'none';
        elapsedMs = null;
      }
    } else {
      timingSource = 'none';
      elapsedMs = null;
    }

    const win = resolveContextWindow(step.model, modelConfigs);
    const contextUsageFraction = win.tokens > 0 ? step.contextTokens / win.tokens : null;

    return {
      stepIndex: step.stepIndex,
      model: step.model,
      modelLabel: formatModelLabel(step.model, modelConfigs),
      contextWindowTokens: win.tokens,
      contextWindowSource: win.source,
      uncachedIn: step.uncachedIn,
      cacheRead: step.cacheRead,
      cacheWrite: step.cacheWrite,
      totalIn: step.totalIn,
      output: step.output,
      contextTokens: step.contextTokens,
      contextUsageFraction,
      cacheHitFraction: step.cacheHitFraction,
      elapsedMs,
      tokensPerSec,
      timingSource,
      createdAt: step.createdAt,
    };
  });

  const last = enriched[enriched.length - 1] || null;

  // 统计本对话所有 PLANNER_RESPONSE 的模型步数分布并构建 modelInfo
  const modelCounts = new Map();
  for (const s of enriched) {
    if (!s.modelLabel || s.modelLabel === '等待模型响应') continue;
    modelCounts.set(s.modelLabel, (modelCounts.get(s.modelLabel) || 0) + 1);
  }
  const breakdown = [...modelCounts.entries()]
    .map(([label, stepCount]) => ({ label, steps: stepCount }))
    .sort((a, b) => b.steps - a.steps);

  const selectedLabel = transcriptParsed?.selectedModelLabel || null;
  const activeId = inProgress?.model || last?.model || '';
  const activeLabel =
    (inProgress?.modelLabel && inProgress.modelLabel !== '等待模型响应'
      ? inProgress.modelLabel
      : '') ||
    last?.modelLabel ||
    '等待模型响应';
  const displayLabel = selectedLabel || activeLabel;
  const isHybrid =
    breakdown.length > 1 ||
    Boolean(
      selectedLabel &&
        activeLabel &&
        activeLabel !== '等待模型响应' &&
        normalizeModelKey(selectedLabel) !== normalizeModelKey(activeLabel)
    );
  const executionLabel =
    isHybrid &&
    activeLabel &&
    activeLabel !== '等待模型响应' &&
    normalizeModelKey(activeLabel) !== normalizeModelKey(displayLabel)
      ? activeLabel
      : null;

  const modelInfo = {
    displayLabel,
    selectedLabel,
    activeId,
    activeLabel,
    executionLabel,
    isHybrid,
    breakdown,
  };

  const session = {
    stepCount: enriched.length,
    turnCount: transcriptParsed?.turnCount || (enriched.length > 0 ? 1 : 0),
    totalUncachedIn,
    totalCacheRead,
    totalCacheWrite,
    totalIn,
    totalOutput,
    inputOutputRatio: totalOutput > 0 ? totalIn / totalOutput : null,
    cacheHitFraction: totalIn > 0 ? totalCacheRead / totalIn : null,
    avgTokensPerSec:
      timedElapsedMsSum > 0 && timedOutputSum > 0
        ? timedOutputSum / (timedElapsedMsSum / 1000)
        : null,
    timedStepCount,
    hookTimedStepCount,
  };

  let latest = null;
  let contextAlert = 'ok';
  if (last) {
    latest = {
      ...last,
      isColdStart: last.cacheRead === 0 && enriched.length === 1,
    };
    if (typeof last.contextUsageFraction === 'number') {
      if (last.contextUsageFraction >= 0.75) contextAlert = 'danger';
      else if (last.contextUsageFraction >= 0.5) contextAlert = 'warn';
    }
  }

  return {
    empty: false,
    modelInfo,
    latest,
    session,
    inProgress,
    contextAlert,
    recentSteps: enriched.slice(-100),
  };
}

function findLatestTranscript(brainDir) {
  if (!existsSync(brainDir)) return null;
  let dirs;
  try {
    dirs = readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }

  let best = null;
  for (const ent of dirs) {
    if (!ent.isDirectory() || !CONV_ID_RE.test(ent.name)) continue;
    const tp = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(tp)) continue;
    try {
      const st = statSync(tp);
      if (!st.isFile()) continue;
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = { conversationId: ent.name, transcriptPath: tp, mtimeMs: st.mtimeMs };
      }
    } catch {
      // 忽略异常目录
    }
  }
  return best;
}

/**
 * 获取指定对话（或最近活跃对话）的遥测快照。
 */
export function getTelemetrySnapshot({
  conversationId = '',
  modelConfigs = [],
  dataDir,
  appDataDir,
  now = Date.now(),
} = {}) {
  const paths = resolveAppPaths({ dataDir, appDataDir });
  const rawConv = typeof conversationId === 'string' ? conversationId.trim() : '';

  if (rawConv && !CONV_ID_RE.test(rawConv)) {
    return {
      ok: false,
      error: '无效的 conversationId 参数',
      fetchedAt: now,
    };
  }

  let targetConvId = rawConv;
  let resolvedBy = 'active';
  let transcriptPath = targetConvId
    ? join(paths.brainDir, targetConvId, '.system_generated', 'logs', 'transcript.jsonl')
    : '';
  let timingPath = targetConvId ? join(paths.telemetryDir, `${targetConvId}.jsonl`) : '';

  if (!targetConvId) {
    const latest = findLatestTranscript(paths.brainDir);
    if (!latest) {
      return {
        ok: true,
        empty: true,
        conversationId: '',
        resolvedBy: 'latest',
        reason: 'no_transcript',
        fetchedAt: now,
      };
    }
    targetConvId = latest.conversationId;
    transcriptPath = latest.transcriptPath;
    timingPath = join(paths.telemetryDir, `${targetConvId}.jsonl`);
    resolvedBy = 'latest';
  } else if (!existsSync(transcriptPath) && !existsSync(timingPath)) {
    return {
      ok: true,
      empty: true,
      conversationId: targetConvId,
      resolvedBy: 'active',
      reason: 'waiting_first_turn',
      fetchedAt: now,
    };
  }

  const transcriptParsed = readParsedCached(transcriptPath, parseTranscriptLines);
  const timingParsed = readParsedCached(timingPath, parseTimingLines);

  const computed = computeTelemetry({
    transcriptParsed,
    timingParsed,
    modelConfigs,
    now,
  });

  if (computed.empty) {
    return {
      ok: true,
      empty: true,
      conversationId: targetConvId,
      resolvedBy,
      reason: 'waiting_first_turn',
      fetchedAt: now,
    };
  }

  return {
    ok: true,
    empty: false,
    conversationId: targetConvId,
    resolvedBy,
    hasHookTiming: Boolean(timingParsed && (timingParsed.invocations.length > 0 || timingParsed.openPre)),
    ...computed,
    fetchedAt: now,
  };
}

// ---------- 跨对话每日 Token 消耗与本月活跃热力图聚合 ----------
/** 月度活跃热力图四档阶梯阈值（基于日常 Token 消耗量级校准：轻度 / 常规 / 高强度 / 峰值） */
export const HEATMAP_LEVEL_THRESHOLDS = [15_000_000, 50_000_000, 100_000_000];

/** 计算单日热力图活跃等级（0~4） */
export function computeHeatmapLevel(totalTokens, steps = 0, thresholds = HEATMAP_LEVEL_THRESHOLDS) {
  const tokens = Math.max(0, Number(totalTokens) || 0);
  const stepCount = Math.max(0, Number(steps) || 0);
  if (tokens <= 0 && stepCount <= 0) return 0;
  const [t1, t2, t3] = thresholds;
  if (tokens < t1) return 1;
  if (tokens < t2) return 2;
  if (tokens < t3) return 3;
  return 4;
}

const dailyFileCache = new Map(); // filePath -> { key: `${mtimeMs}:${size}`, byDate: Record<string, object> }

function toLocalDateKey(msOrDate) {
  const d = msOrDate instanceof Date ? msOrDate : new Date(msOrDate);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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

function readDailyCached(filePath, st) {
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = dailyFileCache.get(filePath);
  if (hit && hit.key === key) {
    return hit.byDate;
  }
  let text = '';
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
  const byDate = parseTranscriptDaily(text);
  dailyFileCache.set(filePath, { key, byDate });
  if (dailyFileCache.size > 128) {
    const oldest = dailyFileCache.keys().next().value;
    if (oldest !== undefined) dailyFileCache.delete(oldest);
  }
  return byDate;
}

/**
 * 汇总本地所有对话日志，返回近 15 天每日 Token 消耗与本月开发活跃热力图数据。
 */
export function getActivitySummary({
  dataDir,
  appDataDir,
  now = Date.now(),
} = {}) {
  const paths = resolveAppPaths({ dataDir, appDataDir });
  const nowDate = new Date(now);
  const year = nowDate.getFullYear();
  const month = nowDate.getMonth() + 1;
  const todayDay = nowDate.getDate();
  const todayKey = toLocalDateKey(nowDate);

  const monthStartMs = new Date(year, month - 1, 1).getTime();
  const fifteenStartMs = new Date(year, month - 1, todayDay - 14).getTime();
  const scanCutoffMs = Math.min(monthStartMs, fifteenStartMs) - 2 * 86_400_000;

  const dailyTotals = Object.create(null);
  const convSets = Object.create(null);

  if (existsSync(paths.brainDir)) {
    let dirs = [];
    try {
      dirs = readdirSync(paths.brainDir, { withFileTypes: true });
    } catch {
      dirs = [];
    }

    for (const ent of dirs) {
      if (!ent.isDirectory() || !CONV_ID_RE.test(ent.name)) continue;
      const tp = join(paths.brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(tp)) continue;
      let st;
      try {
        st = statSync(tp);
        if (!st.isFile() || st.mtimeMs < scanCutoffMs) continue;
      } catch {
        continue;
      }

      const byDate = readDailyCached(tp, st);
      if (!byDate) continue;

      for (const [dateKey, b] of Object.entries(byDate)) {
        let agg = dailyTotals[dateKey];
        if (!agg) {
          agg = { uncachedIn: 0, cacheRead: 0, cacheWrite: 0, output: 0, steps: 0 };
          dailyTotals[dateKey] = agg;
        }
        agg.uncachedIn += b.uncachedIn;
        agg.cacheRead += b.cacheRead;
        agg.cacheWrite += b.cacheWrite;
        agg.output += b.output;
        agg.steps += b.steps;

        if (b.steps > 0) {
          if (!convSets[dateKey]) convSets[dateKey] = new Set();
          convSets[dateKey].add(ent.name);
        }
      }
    }
  }

  // 构建近 15 天序列
  const last15Days = [];
  let last15TotalTokens = 0;
  let last15MaxTokens = 0;

  for (let offset = 14; offset >= 0; offset--) {
    const d = new Date(year, month - 1, todayDay - offset);
    const dateKey = toLocalDateKey(d);
    const shortLabel = `${d.getMonth() + 1}/${d.getDate()}`;
    const b = dailyTotals[dateKey] || { uncachedIn: 0, cacheRead: 0, cacheWrite: 0, output: 0, steps: 0 };
    const newAndOutputTokens = b.uncachedIn + b.cacheWrite + b.output;
    const totalTokens = newAndOutputTokens + b.cacheRead;
    const conversations = convSets[dateKey] ? convSets[dateKey].size : 0;

    last15TotalTokens += totalTokens;
    if (totalTokens > last15MaxTokens) last15MaxTokens = totalTokens;

    last15Days.push({
      date: dateKey,
      shortLabel,
      totalTokens,
      newAndOutputTokens,
      uncachedIn: b.uncachedIn,
      cacheRead: b.cacheRead,
      cacheWrite: b.cacheWrite,
      output: b.output,
      steps: b.steps,
      conversations,
      isToday: dateKey === todayKey,
    });
  }

  // 构建本月密集热力图数据（周一=0 ~ 周日=6）
  const daysInMonth = new Date(year, month, 0).getDate();
  const firstWeekdayMon0 = (new Date(year, month - 1, 1).getDay() + 6) % 7;

  let maxDayTokens = 0;
  const rawMonthDays = [];
  for (let day = 1; day <= daysInMonth; day++) {
    const d = new Date(year, month - 1, day);
    const dateKey = toLocalDateKey(d);
    const b = dailyTotals[dateKey] || { uncachedIn: 0, cacheRead: 0, cacheWrite: 0, output: 0, steps: 0 };
    const totalTokens = b.uncachedIn + b.cacheRead + b.cacheWrite + b.output;
    const conversations = convSets[dateKey] ? convSets[dateKey].size : 0;
    if (totalTokens > maxDayTokens) maxDayTokens = totalTokens;
    rawMonthDays.push({
      day,
      date: dateKey,
      totalTokens,
      steps: b.steps,
      conversations,
      isToday: day === todayDay,
      isFuture: day > todayDay,
    });
  }

  let activeDays = 0;
  const days = rawMonthDays.map((item) => {
    const level = computeHeatmapLevel(item.totalTokens, item.steps);
    if (level > 0) activeDays += 1;
    return { ...item, level };
  });

  return {
    ok: true,
    last15Days,
    last15TotalTokens,
    last15MaxTokens,
    currentMonth: {
      year,
      month,
      daysInMonth,
      firstWeekdayMon0,
      todayDay,
      activeDays,
      elapsedDays: todayDay,
      maxDayTokens,
      levelThresholds: [...HEATMAP_LEVEL_THRESHOLDS],
      days,
    },
    fetchedAt: now,
  };
}
