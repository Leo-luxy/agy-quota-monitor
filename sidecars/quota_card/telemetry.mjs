/**
 * Quota Monitor 遥测解析与计算模块
 *
 * 读取当前对话的 transcript.jsonl 与 Hook 计时 JSONL，计算：
 * - 缓存命中率（单步与会话累计）
 * - 上下文窗口占用百分比（结合 Language Server 模型配置与内置窗口上限映射）
 * - 端到端 Token 输出速度（优先采用 Pre/PostInvocation 毫秒级 Hook，历史步骤回退日志时间戳估算）
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
  helium: 'Helium',
  krypton: 'Krypton',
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
    activitySnapshotsDir: join(resolvedDataDir, 'activity-snapshots'),
    activityLedgerPath: join(resolvedDataDir, 'activity-ledger.json'),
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
 * 优先采用 Language Server 会话级有效上限（如 Antigravity 512K 自动压缩上限），
 * 其次按 Antigravity 官方有效窗口预设（十进制 K = 1,000）兜底。
 */
export function resolveContextWindow(modelId, modelConfigs = [], { sessionMaxTokens } = {}) {
  const cfg = matchModelConfig(modelId, modelConfigs);
  let cfgTokens = null;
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
      if (Number.isFinite(val) && val >= 16_384) {
        cfgTokens = Math.round(val);
        break;
      }
    }
  }

  const lower = String(modelId || '').toLowerCase();
  const isAntigravity512kFamily =
    lower.includes('gemini') ||
    lower.includes('orchestrator') ||
    lower.includes('gpt-4.1') ||
    lower.includes('gpt4.1');

  let nativeTokens = cfgTokens;
  if (!nativeTokens && (lower.includes('gemini') || lower.includes('orchestrator'))) {
    nativeTokens = 1_048_576;
  } else if (!nativeTokens && (lower.includes('gpt-4.1') || lower.includes('gpt4.1'))) {
    nativeTokens = 1_000_000;
  }

  const sessionVal = Number(sessionMaxTokens);
  if (Number.isFinite(sessionVal) && sessionVal >= 16_384) {
    return { tokens: Math.round(sessionVal), source: 'ls_session', nativeTokens };
  }

  // GetUserStatus 的 clientModelConfigs 若返回 <= 512K（或非 512K 裁剪系列）可直接采纳；
  // 若对 Gemini/Orchestrator 等返回了 1M 原生上限，则仅作 nativeTokens 保留，窗口按官方 512K 生效上限计。
  if (cfgTokens && (!isAntigravity512kFamily || cfgTokens <= 512_000)) {
    return { tokens: cfgTokens, source: 'ls', nativeTokens };
  }

  if (lower.includes('gemini') || lower.includes('orchestrator')) {
    return { tokens: 512_000, source: 'preset', nativeTokens: nativeTokens || 1_048_576 };
  }
  if (lower.includes('claude')) {
    return { tokens: lower.includes('1m') ? 1_000_000 : 200_000, source: 'preset', nativeTokens };
  }
  if (lower.includes('gpt-4.1') || lower.includes('gpt4.1')) {
    return { tokens: 512_000, source: 'preset', nativeTokens: nativeTokens || 1_000_000 };
  }
  if (lower.includes('gpt-5') || lower.includes('o3') || lower.includes('o4')) {
    return { tokens: lower.includes('400k') ? 400_000 : 200_000, source: 'preset', nativeTokens };
  }
  if (lower.includes('gpt-4o') || lower.includes('gpt-oss')) {
    return { tokens: 128_000, source: 'preset', nativeTokens };
  }

  return { tokens: 512_000, source: 'default', nativeTokens };
}

function parseNonNegInt(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  }
  return null;
}

const TOKEN_GROUP_META = [
  { match: /(?:^|_)SYSTEM_PROMPT$|^1$/i, key: 'system_prompt', label: '系统提示词', bucket: 'instructions', order: 1 },
  { match: /(?:^|_)MCP_TOOLS$|^4$/i, key: 'mcp_tools', label: 'MCP 工具', bucket: 'instructions', order: 3 },
  { match: /(?:^|_)(?:SYSTEM_)?TOOLS$|^2$/i, key: 'tools', label: '系统工具', bucket: 'instructions', order: 2 },
  { match: /(?:^|_)RULES$|^3$/i, key: 'rules', label: '规则文件', bucket: 'instructions', order: 4 },
  { match: /(?:^|_)SKILLS$|^5$/i, key: 'skills', label: '技能定义', bucket: 'instructions', order: 5 },
  { match: /(?:^|_)SUBAGENTS$|^6$/i, key: 'subagents', label: '子代理', bucket: 'instructions', order: 6 },
  {
    match: /(?:^|_)(?:LEGACY_)?(?:WORKFLOWS|PLUGINS|FLOWS)$|^(?:8|9|10)$/i,
    key: 'extensions',
    label: '扩展与工作流',
    bucket: 'instructions',
    order: 7,
  },
  { match: /(?:^|_)CHAT_MESSAGES$|^7$/i, key: 'chat_messages', label: '对话历史', bucket: 'conversation', order: 9 },
];

function resolveTokenGroupMeta(rawType) {
  const str = String(rawType ?? '').trim();
  for (const item of TOKEN_GROUP_META) {
    if (item.match.test(str)) return item;
  }
  return { key: 'other', label: '其他系统开销', bucket: 'instructions', order: 8 };
}

/**
 * 将 Language Server 下发的 tokenBreakdown.groups 聚合对齐为官方的
 * 「指令与工具 (Instructions and tools) / 对话历史 (Conversation) / 可用空间 (Free)」三段式构成。
 */
export function buildOfficialContextBreakdown(usedTokens, maxTokens, rawBreakdown) {
  const used = parseNonNegInt(usedTokens);
  if (used === null) return null;
  const max = parseNonNegInt(maxTokens) ?? 0;

  const rawGroups = Array.isArray(rawBreakdown?.groups) ? rawBreakdown.groups : [];
  if (rawGroups.length === 0) return null;

  const grouped = new Map();
  for (const grp of rawGroups) {
    if (!grp || typeof grp !== 'object') continue;
    const n = parseNonNegInt(grp.numTokens ?? grp.tokens);
    if (n === null || n <= 0) continue;
    const meta = resolveTokenGroupMeta(grp.type);
    const prev = grouped.get(meta.key);
    if (prev) {
      prev.tokens += n;
    } else {
      grouped.set(meta.key, {
        key: meta.key,
        label: meta.label,
        bucket: meta.bucket,
        order: meta.order,
        tokens: n,
      });
    }
  }

  if (grouped.size === 0) return null;

  const entries = [...grouped.values()].sort((a, b) => a.order - b.order);
  const rawTotal = entries.reduce((sum, item) => sum + item.tokens, 0);

  if (rawTotal > used && used > 0) {
    const scale = used / rawTotal;
    let allocated = 0;
    for (let i = 0; i < entries.length - 1; i++) {
      const scaled = Math.min(used - allocated, Math.round(entries[i].tokens * scale));
      entries[i].tokens = Math.max(0, scaled);
      allocated += entries[i].tokens;
    }
    entries[entries.length - 1].tokens = Math.max(0, used - allocated);
  } else if (rawTotal > used && used === 0) {
    for (const item of entries) item.tokens = 0;
  } else if (rawTotal < used) {
    const delta = used - rawTotal;
    const chatEntry = entries.find((item) => item.key === 'chat_messages');
    if (chatEntry) {
      chatEntry.tokens += delta;
    } else {
      entries.push({
        key: 'chat_messages',
        label: '对话历史',
        bucket: 'conversation',
        order: 9,
        tokens: delta,
      });
    }
  }

  let instructionsTokens = 0;
  let conversationTokens = 0;
  const subcategories = [];
  for (const item of entries) {
    if (item.tokens <= 0) continue;
    if (item.bucket === 'conversation') {
      conversationTokens += item.tokens;
    } else {
      instructionsTokens += item.tokens;
      subcategories.push({
        key: item.key,
        label: item.label,
        tokens: item.tokens,
        bucket: item.bucket,
      });
    }
  }

  const freeTokens = max > 0 ? Math.max(0, max - used) : 0;
  return {
    usedTokens: used,
    maxTokens: max,
    freeTokens,
    instructionsTokens,
    conversationTokens,
    instructionsFraction: max > 0 ? instructionsTokens / max : 0,
    conversationFraction: max > 0 ? conversationTokens / max : 0,
    freeFraction: max > 0 ? freeTokens / max : 0,
    subcategories,
  };
}

function getMaxStepIndexFromEntry(entry) {
  const indices = Array.isArray(entry?.stepIndices)
    ? entry.stepIndices.map((v) => Number(v)).filter((v) => Number.isFinite(v))
    : [];
  return indices.length > 0 ? Math.max(...indices) : NaN;
}

/**
 * 从 GetCascadeTrajectoryGeneratorMetadata 返回的数组中提取最新官方上下文快照。
 */
export function extractOfficialContextSnapshot(generatorMetadata = []) {
  if (!Array.isArray(generatorMetadata) || generatorMetadata.length === 0) return null;

  let latestIdx = -1;
  for (let i = generatorMetadata.length - 1; i >= 0; i--) {
    const cm = generatorMetadata[i]?.chatModel;
    if (!cm || typeof cm !== 'object') continue;
    const usage = cm.usage || {};
    const cwm = cm.chatStartMetadata?.contextWindowMetadata || {};
    const hasUsage =
      (parseNonNegInt(usage.inputTokens) ?? 0) > 0 ||
      (parseNonNegInt(usage.cacheReadTokens) ?? 0) > 0 ||
      (parseNonNegInt(usage.cacheWriteTokens) ?? 0) > 0 ||
      (parseNonNegInt(usage.outputTokens) ?? 0) > 0;
    const hasCwm =
      parseNonNegInt(cwm.estimatedTokensUsed) !== null ||
      (parseNonNegInt(cwm.maxContextTokens) ?? 0) > 0;
    if (hasUsage || hasCwm) {
      latestIdx = i;
      break;
    }
  }

  if (latestIdx < 0) return null;

  const latestEntry = generatorMetadata[latestIdx];
  const cm = latestEntry.chatModel || {};
  const usage = cm.usage || {};
  const cwm = cm.chatStartMetadata?.contextWindowMetadata || {};

  let maxContextTokens = parseNonNegInt(cwm.maxContextTokens);
  if (!maxContextTokens || maxContextTokens <= 0) {
    maxContextTokens = null;
    for (let i = latestIdx - 1; i >= 0; i--) {
      const mx = parseNonNegInt(
        generatorMetadata[i]?.chatModel?.chatStartMetadata?.contextWindowMetadata?.maxContextTokens
      );
      if (mx && mx > 0) {
        maxContextTokens = mx;
        break;
      }
    }
  }

  let rawBreakdown = cwm.tokenBreakdown;
  if (!Array.isArray(rawBreakdown?.groups) || rawBreakdown.groups.length === 0) {
    for (let i = latestIdx - 1; i >= 0; i--) {
      const tb = generatorMetadata[i]?.chatModel?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown;
      if (Array.isArray(tb?.groups) && tb.groups.length > 0) {
        rawBreakdown = tb;
        break;
      }
    }
  }

  const inputTokens = parseNonNegInt(usage.inputTokens) ?? 0;
  const cacheReadTokens = parseNonNegInt(usage.cacheReadTokens) ?? 0;
  const cacheWriteTokens = parseNonNegInt(usage.cacheWriteTokens) ?? 0;
  const outputTokens = parseNonNegInt(usage.outputTokens);
  const responseOutputTokens = parseNonNegInt(usage.responseOutputTokens);
  const thinkingOutputTokens = parseNonNegInt(usage.thinkingOutputTokens);
  const totalIn = inputTokens + cacheReadTokens + cacheWriteTokens;

  // 官方上下文占位只计入可见回复，剔除不进入下轮历史的思考过程 Token
  const visibleOutput =
    responseOutputTokens !== null
      ? responseOutputTokens
      : outputTokens !== null && thinkingOutputTokens !== null
        ? Math.max(0, outputTokens - thinkingOutputTokens)
        : outputTokens ?? 0;

  const estimatedTokensUsed = parseNonNegInt(cwm.estimatedTokensUsed);
  let usedTokens = null;
  let usedSource = null;
  if (totalIn > 0) {
    usedTokens = totalIn + visibleOutput;
    usedSource = 'ls_usage';
  } else if (estimatedTokensUsed !== null) {
    usedTokens = estimatedTokensUsed;
    usedSource = 'ls_estimated';
  }

  const checkpointRaw = Number(cm.chatStartMetadata?.checkpointIndex);
  const checkpointIndex = Number.isFinite(checkpointRaw) ? checkpointRaw : null;
  const breakdown =
    usedTokens !== null ? buildOfficialContextBreakdown(usedTokens, maxContextTokens ?? 0, rawBreakdown) : null;

  return {
    stepIndex: getMaxStepIndexFromEntry(latestEntry),
    model: typeof cm.responseModel === 'string' && cm.responseModel ? cm.responseModel : typeof cm.model === 'string' ? cm.model : '',
    modelDisplayName: typeof cm.modelDisplayName === 'string' ? cm.modelDisplayName : '',
    usedTokens,
    usedSource,
    estimatedTokensUsed,
    maxContextTokens,
    visibleOutput,
    thinkingOutputTokens: thinkingOutputTokens ?? 0,
    checkpointIndex,
    usage: {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens: outputTokens ?? 0,
      visibleOutput,
      thinkingOutputTokens: thinkingOutputTokens ?? 0,
      totalIn,
    },
    rawBreakdown: rawBreakdown || null,
    breakdown,
  };
}

const INTERNAL_SLUG_LABELS = [
  [/^gemini-pro-orchestrator-neon$/i, 'Orchestrator (Neon)'],
  [/^gemini-pro-orchestrator-carbon$/i, 'Orchestrator (Carbon)'],
  [/^gemini-pro-orchestrator-helium$/i, 'Orchestrator (Helium)'],
  [/^gemini-pro-orchestrator-hydrogen$/i, 'Orchestrator (Hydrogen)'],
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
      const responseOutput = parseNonNegInt(row.response_output_tokens);
      const thinkingOutput = parseNonNegInt(row.thinking_output_tokens);
      const visibleOutput =
        responseOutput !== null
          ? responseOutput
          : thinkingOutput !== null
            ? Math.max(0, output - thinkingOutput)
            : output;
      const totalIn = uncachedIn + cacheRead + cacheWrite;
      const contextTokens = totalIn + visibleOutput;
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
        visibleOutput,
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
  generatorMetadata = null,
  now = Date.now(),
} = {}) {
  const plannerSteps = transcriptParsed?.plannerSteps || [];
  const invocations = timingParsed?.invocations || [];
  const rawOpenPre = timingParsed?.openPre || null;
  const officialCtx = extractOfficialContextSnapshot(generatorMetadata);
  const sessionMaxTokens = officialCtx?.maxContextTokens || null;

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

  if (plannerSteps.length === 0 && !inProgress && !officialCtx) {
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

    const win = resolveContextWindow(step.model, modelConfigs, { sessionMaxTokens });
    const contextUsageFraction = win.tokens > 0 ? step.contextTokens / win.tokens : null;

    return {
      stepIndex: step.stepIndex,
      model: step.model,
      modelLabel: formatModelLabel(step.model, modelConfigs),
      contextWindowTokens: win.tokens,
      contextWindowSource: win.source,
      contextWindowNativeTokens: win.nativeTokens || null,
      uncachedIn: step.uncachedIn,
      cacheRead: step.cacheRead,
      cacheWrite: step.cacheWrite,
      totalIn: step.totalIn,
      output: step.output,
      visibleOutput: step.visibleOutput,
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
  const activeId = inProgress?.model || last?.model || officialCtx?.model || '';
  const activeLabel =
    (inProgress?.modelLabel && inProgress.modelLabel !== '等待模型响应'
      ? inProgress.modelLabel
      : '') ||
    last?.modelLabel ||
    (officialCtx?.modelDisplayName || (officialCtx?.model ? formatModelLabel(officialCtx.model, modelConfigs) : '')) ||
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
      contextUsedSource: 'transcript',
      estimatedTokensUsed: officialCtx?.estimatedTokensUsed ?? null,
      checkpointIndex: officialCtx?.checkpointIndex ?? null,
      contextBreakdown: null,
    };

    const officialMatchesLatest =
      officialCtx &&
      (!Number.isFinite(officialCtx.stepIndex) ||
        !Number.isFinite(last.stepIndex) ||
        officialCtx.stepIndex >= last.stepIndex - 2 ||
        (officialCtx.usedTokens ?? 0) > 0);

    if (officialMatchesLatest) {
      if (officialCtx.maxContextTokens && officialCtx.maxContextTokens > 0) {
        latest.contextWindowTokens = officialCtx.maxContextTokens;
        latest.contextWindowSource = 'ls_session';
      }
      if (officialCtx.usedTokens !== null && officialCtx.usedTokens >= 0) {
        latest.contextTokens = officialCtx.usedTokens;
        latest.contextUsedSource = officialCtx.usedSource || 'ls_usage';
      }
      latest.contextUsageFraction =
        latest.contextWindowTokens > 0 ? latest.contextTokens / latest.contextWindowTokens : null;
      latest.contextBreakdown =
        buildOfficialContextBreakdown(
          latest.contextTokens,
          latest.contextWindowTokens,
          officialCtx.rawBreakdown
        ) || null;
    }
    latest.freeTokens =
      latest.contextWindowTokens > 0
        ? Math.max(0, latest.contextWindowTokens - latest.contextTokens)
        : 0;
  } else if (officialCtx && officialCtx.usedTokens !== null) {
    const win = resolveContextWindow(officialCtx.model, modelConfigs, { sessionMaxTokens });
    const u = officialCtx.usage;
    latest = {
      stepIndex: Number.isFinite(officialCtx.stepIndex) ? officialCtx.stepIndex : 0,
      model: officialCtx.model,
      modelLabel: activeLabel,
      contextWindowTokens: win.tokens,
      contextWindowSource: win.source,
      contextWindowNativeTokens: win.nativeTokens || null,
      uncachedIn: u.inputTokens,
      cacheRead: u.cacheReadTokens,
      cacheWrite: u.cacheWriteTokens,
      totalIn: u.totalIn,
      output: u.outputTokens,
      visibleOutput: u.visibleOutput,
      contextTokens: officialCtx.usedTokens,
      contextUsageFraction: win.tokens > 0 ? officialCtx.usedTokens / win.tokens : null,
      contextUsedSource: officialCtx.usedSource || 'ls_usage',
      estimatedTokensUsed: officialCtx.estimatedTokensUsed ?? null,
      checkpointIndex: officialCtx.checkpointIndex ?? null,
      contextBreakdown:
        buildOfficialContextBreakdown(
          officialCtx.usedTokens,
          win.tokens,
          officialCtx.rawBreakdown
        ) || null,
      freeTokens: win.tokens > 0 ? Math.max(0, win.tokens - officialCtx.usedTokens) : 0,
      cacheHitFraction: u.totalIn > 0 ? u.cacheReadTokens / u.totalIn : null,
      elapsedMs: null,
      tokensPerSec: null,
      timingSource: 'none',
      createdAt: null,
      isColdStart: u.cacheReadTokens === 0,
    };
  }

  if (latest && typeof latest.contextUsageFraction === 'number') {
    if (latest.contextUsageFraction >= 0.75) contextAlert = 'danger';
    else if (latest.contextUsageFraction >= 0.5) contextAlert = 'warn';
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
 * 解析并校验目标对话 ID 及其本地路径（供 sidecar 服务端提前决定需查询哪个会话的 LS 元数据）。
 */
export function resolveTargetConversation({
  conversationId = '',
  dataDir,
  appDataDir,
} = {}) {
  const paths = resolveAppPaths({ dataDir, appDataDir });
  const rawConv = typeof conversationId === 'string' ? conversationId.trim() : '';

  if (rawConv && !CONV_ID_RE.test(rawConv)) {
    return {
      ok: false,
      error: '无效的 conversationId 参数',
      paths,
    };
  }

  if (rawConv) {
    return {
      ok: true,
      conversationId: rawConv,
      resolvedBy: 'active',
      transcriptPath: join(paths.brainDir, rawConv, '.system_generated', 'logs', 'transcript.jsonl'),
      timingPath: join(paths.telemetryDir, `${rawConv}.jsonl`),
      paths,
    };
  }

  const latest = findLatestTranscript(paths.brainDir);
  if (!latest) {
    return {
      ok: true,
      conversationId: '',
      resolvedBy: 'latest',
      reason: 'no_transcript',
      transcriptPath: '',
      timingPath: '',
      paths,
    };
  }

  return {
    ok: true,
    conversationId: latest.conversationId,
    resolvedBy: 'latest',
    transcriptPath: latest.transcriptPath,
    timingPath: join(paths.telemetryDir, `${latest.conversationId}.jsonl`),
    paths,
  };
}

/**
 * 获取指定对话（或最近活跃对话）的遥测快照。
 */
export function getTelemetrySnapshot({
  conversationId = '',
  modelConfigs = [],
  generatorMetadata = null,
  dataDir,
  appDataDir,
  now = Date.now(),
} = {}) {
  const resolved = resolveTargetConversation({ conversationId, dataDir, appDataDir });
  if (!resolved.ok) {
    return {
      ok: false,
      error: resolved.error,
      fetchedAt: now,
    };
  }

  const { conversationId: targetConvId, resolvedBy, transcriptPath, timingPath } = resolved;

  if (!targetConvId) {
    return {
      ok: true,
      empty: true,
      conversationId: '',
      resolvedBy: 'latest',
      reason: resolved.reason || 'no_transcript',
      fetchedAt: now,
    };
  }

  const hasLocalFiles = existsSync(transcriptPath) || existsSync(timingPath);
  const hasOfficialMeta = Array.isArray(generatorMetadata) && generatorMetadata.length > 0;
  if (!hasLocalFiles && !hasOfficialMeta) {
    return {
      ok: true,
      empty: true,
      conversationId: targetConvId,
      resolvedBy,
      reason: 'waiting_first_turn',
      fetchedAt: now,
    };
  }

  const transcriptParsed = existsSync(transcriptPath)
    ? readParsedCached(transcriptPath, parseTranscriptLines)
    : null;
  const timingParsed = existsSync(timingPath)
    ? readParsedCached(timingPath, parseTimingLines)
    : null;

  const computed = computeTelemetry({
    transcriptParsed,
    timingParsed,
    modelConfigs,
    generatorMetadata,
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

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^(\d{4})-(\d{2})$/;
const MIN_HEATMAP_YEAR = 2020;
const LEDGER_VERSION = 1;
const SNAPSHOT_FILE_RE = /^([0-9a-fA-F-]{8,64})\.json$/;
const TIMING_FILE_RE = /^([0-9a-fA-F-]{8,64})\.jsonl$/;

const dailyFileCache = new Map(); // filePath -> { key: `${mtimeMs}:${size}`, byDate: Record<string, object> }
const timingDailyFileCache = new Map(); // filePath -> { key: `${mtimeMs}:${size}`, byDate: Record<string, object> }
const ledgerCache = new Map(); // ledgerPath -> { mtimeMs, size, data }

function formatMonthKey(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function shiftMonth(year, month, delta) {
  const d = new Date(year, month - 1 + delta, 1);
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

function resolveTargetMonth(monthParam, nowYear, nowMonth) {
  const raw = typeof monthParam === 'string' ? monthParam.trim() : '';
  const m = raw.match(MONTH_KEY_RE);
  if (!m) return { year: nowYear, month: nowMonth };

  const y = Number(m[1]);
  const mon = Number(m[2]);
  if (!Number.isInteger(y) || !Number.isInteger(mon) || mon < 1 || mon > 12) {
    return { year: nowYear, month: nowMonth };
  }
  if (y > nowYear || (y === nowYear && mon > nowMonth)) {
    return { year: nowYear, month: nowMonth };
  }
  if (y < MIN_HEATMAP_YEAR) {
    return { year: MIN_HEATMAP_YEAR, month: 1 };
  }
  return { year: y, month: mon };
}

function toLocalDateKey(msOrDate) {
  const d = msOrDate instanceof Date ? msOrDate : new Date(msOrDate);
  if (!Number.isFinite(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeDailyBucket(b) {
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return {
    uncachedIn: num(b?.uncachedIn),
    cacheRead: num(b?.cacheRead),
    cacheWrite: num(b?.cacheWrite),
    output: num(b?.output),
    steps: num(b?.steps),
  };
}

function normalizeByDate(raw) {
  const clean = Object.create(null);
  if (!raw || typeof raw !== 'object') return clean;
  for (const [dateKey, bucket] of Object.entries(raw)) {
    if (!DATE_KEY_RE.test(dateKey) || !bucket || typeof bucket !== 'object') continue;
    const norm = normalizeDailyBucket(bucket);
    if (
      norm.uncachedIn === 0 &&
      norm.cacheRead === 0 &&
      norm.cacheWrite === 0 &&
      norm.output === 0 &&
      norm.steps === 0
    ) {
      continue;
    }
    clean[dateKey] = norm;
  }
  return clean;
}

function summarizeByDate(byDate) {
  let totalSteps = 0;
  let totalTokens = 0;
  if (!byDate || typeof byDate !== 'object') {
    return { totalSteps, totalTokens };
  }
  for (const b of Object.values(byDate)) {
    totalSteps += b.steps || 0;
    totalTokens += (b.uncachedIn || 0) + (b.cacheRead || 0) + (b.cacheWrite || 0) + (b.output || 0);
  }
  return { totalSteps, totalTokens };
}

function byDateEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const ba = a[k];
    const bb = b[k];
    if (!bb) return false;
    if (
      ba.uncachedIn !== bb.uncachedIn ||
      ba.cacheRead !== bb.cacheRead ||
      ba.cacheWrite !== bb.cacheWrite ||
      ba.output !== bb.output ||
      ba.steps !== bb.steps
    ) {
      return false;
    }
  }
  return true;
}

function createEmptyLedger() {
  return {
    version: LEDGER_VERSION,
    updatedAt: 0,
    conversations: Object.create(null),
  };
}

function cloneLedger(ledger) {
  const conversations = Object.create(null);
  for (const [convId, entry] of Object.entries(ledger.conversations || {})) {
    conversations[convId] = entry;
  }
  return {
    version: ledger.version || LEDGER_VERSION,
    updatedAt: ledger.updatedAt || 0,
    conversations,
  };
}

function loadActivityLedger(ledgerPath) {
  if (!ledgerPath || !existsSync(ledgerPath)) {
    return createEmptyLedger();
  }
  let st;
  try {
    st = statSync(ledgerPath);
    if (!st.isFile()) return createEmptyLedger();
  } catch {
    return createEmptyLedger();
  }

  const cached = ledgerCache.get(ledgerPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cloneLedger(cached.data);
  }

  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return createEmptyLedger();
    const ledger = createEmptyLedger();
    ledger.version = Number.isFinite(Number(parsed.version)) ? Number(parsed.version) : LEDGER_VERSION;
    ledger.updatedAt = Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0;

    if (parsed.conversations && typeof parsed.conversations === 'object') {
      for (const [convId, entry] of Object.entries(parsed.conversations)) {
        if (!CONV_ID_RE.test(convId) || !entry || typeof entry !== 'object') continue;
        const byDate = normalizeByDate(entry.byDate);
        if (Object.keys(byDate).length === 0) continue;
        const source =
          entry.source === 'transcript' || entry.source === 'snapshot' || entry.source === 'hook'
            ? entry.source
            : 'transcript';
        ledger.conversations[convId] = {
          source,
          mtimeMs: Number.isFinite(Number(entry.mtimeMs)) ? Number(entry.mtimeMs) : 0,
          size: Number.isFinite(Number(entry.size)) ? Number(entry.size) : 0,
          updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
          byDate,
        };
      }
    }

    ledgerCache.set(ledgerPath, { mtimeMs: st.mtimeMs, size: st.size, data: ledger });
    return cloneLedger(ledger);
  } catch {
    return createEmptyLedger();
  }
}

function saveActivityLedger(ledgerPath, ledger) {
  let tmpFile = '';
  try {
    mkdirSync(dirname(ledgerPath), { recursive: true });
    tmpFile = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
    const serializable = {
      version: ledger.version || LEDGER_VERSION,
      updatedAt: ledger.updatedAt || Date.now(),
      conversations: ledger.conversations,
    };
    writeFileSync(tmpFile, JSON.stringify(serializable), 'utf-8');
    renameSync(tmpFile, ledgerPath);
    tmpFile = '';

    const st = statSync(ledgerPath);
    ledgerCache.set(ledgerPath, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      data: cloneLedger(serializable),
    });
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
 * 解析 Hook 计时 JSONL 中记录的 PLANNER_RESPONSE Token 数据（按 stepIndex 去重，用于兜底恢复已删对话）。
 */
export function parseTimingDaily(text) {
  const byDate = Object.create(null);
  const seenSteps = new Set();

  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.event !== 'post' && ev.event !== 'stop') continue;

    const stepIndex = Number(ev.lastPlannerStepIndex);
    if (!Number.isFinite(stepIndex) || seenSteps.has(stepIndex)) continue;

    const tokenFields = [
      ev.lastPlannerInputTokens,
      ev.lastPlannerCacheReadTokens,
      ev.lastPlannerCacheWriteTokens,
      ev.lastPlannerOutputTokens,
    ];
    const hasAnyToken = tokenFields.some((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
    if (!hasAnyToken) continue;

    let ms = typeof ev.lastPlannerCreatedAt === 'string' ? Date.parse(ev.lastPlannerCreatedAt) : NaN;
    if (!Number.isFinite(ms)) {
      ms = Number(ev.ts);
    }
    if (!Number.isFinite(ms)) continue;

    seenSteps.add(stepIndex);

    const num = (v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
    const dateKey = toLocalDateKey(ms);
    let bucket = byDate[dateKey];
    if (!bucket) {
      bucket = { uncachedIn: 0, cacheRead: 0, cacheWrite: 0, output: 0, steps: 0 };
      byDate[dateKey] = bucket;
    }

    bucket.uncachedIn += num(ev.lastPlannerInputTokens);
    bucket.cacheRead += num(ev.lastPlannerCacheReadTokens);
    bucket.cacheWrite += num(ev.lastPlannerCacheWriteTokens);
    bucket.output += num(ev.lastPlannerOutputTokens);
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
  if (dailyFileCache.size > 256) {
    const oldest = dailyFileCache.keys().next().value;
    if (oldest !== undefined) dailyFileCache.delete(oldest);
  }
  return byDate;
}

function readTimingDailyCached(filePath, st) {
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = timingDailyFileCache.get(filePath);
  if (hit && hit.key === key) {
    return hit.byDate;
  }
  let text = '';
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
  const byDate = parseTimingDaily(text);
  timingDailyFileCache.set(filePath, { key, byDate });
  if (timingDailyFileCache.size > 256) {
    const oldest = timingDailyFileCache.keys().next().value;
    if (oldest !== undefined) timingDailyFileCache.delete(oldest);
  }
  return byDate;
}

/**
 * 将 Hook 逐轮统计单调安全地合并进已有的 transcript/snapshot 按日汇总中：
 * - 新增日期（例如跨天继续对话但未触发 Stop 即删除）直接补齐；
 * - 已有日期仅在所有 Token 分量均不回退且步数或总 Token 严格增加时才升级，防止旧版缺字段 Hook 覆盖完整数据。
 */
export function mergeHookIntoByDate(existingByDate, hookByDate) {
  const merged = Object.create(null);
  if (existingByDate && typeof existingByDate === 'object') {
    for (const [dateKey, b] of Object.entries(existingByDate)) {
      if (!b || typeof b !== 'object') continue;
      merged[dateKey] = { ...b };
    }
  }

  let changed = false;
  if (!hookByDate || typeof hookByDate !== 'object') {
    return { merged, changed };
  }

  for (const [dateKey, hb] of Object.entries(hookByDate)) {
    if (!hb || typeof hb !== 'object') continue;
    const eb = merged[dateKey];
    if (!eb) {
      merged[dateKey] = { ...hb };
      changed = true;
      continue;
    }

    const noRegression =
      hb.uncachedIn >= eb.uncachedIn &&
      hb.cacheRead >= eb.cacheRead &&
      hb.cacheWrite >= eb.cacheWrite &&
      hb.output >= eb.output;
    if (!noRegression) continue;

    const hbTotal = hb.uncachedIn + hb.cacheRead + hb.cacheWrite + hb.output;
    const ebTotal = eb.uncachedIn + eb.cacheRead + eb.cacheWrite + eb.output;
    const hasIncrement = hb.steps > eb.steps || (hb.steps === eb.steps && hbTotal > ebTotal);

    if (hasIncrement) {
      merged[dateKey] = { ...hb };
      changed = true;
    }
  }

  return { merged, changed };
}

/**
 * 汇总本地对话日志与持久化账本，返回近 15 天每日 Token 消耗与指定月份（默认本月）开发活跃热力图数据。
 */
export function getActivitySummary({
  dataDir,
  appDataDir,
  now = Date.now(),
  month = '',
} = {}) {
  const paths = resolveAppPaths({ dataDir, appDataDir });
  const rawNowDate = new Date(now);
  const nowDate = Number.isFinite(rawNowDate.getTime()) ? rawNowDate : new Date();
  const safeNow = nowDate.getTime();
  const nowYear = nowDate.getFullYear();
  const nowMonth = nowDate.getMonth() + 1;
  const todayDay = nowDate.getDate();
  const todayKey = toLocalDateKey(nowDate);

  const { year: viewYear, month: viewMonth } = resolveTargetMonth(month, nowYear, nowMonth);

  const monthStartMs = new Date(nowYear, nowMonth - 1, 1).getTime();
  const fifteenStartMs = new Date(nowYear, nowMonth - 1, todayDay - 14).getTime();
  const viewMonthStartMs = new Date(viewYear, viewMonth - 1, 1).getTime();
  const scanCutoffMs = Math.min(monthStartMs, fifteenStartMs, viewMonthStartMs) - 2 * 86_400_000;

  const ledger = loadActivityLedger(paths.activityLedgerPath);
  let dirty = false;
  const liveConvIds = new Set();

  // 第 1 层（权威源）：扫描活跃 brain/<convId>/transcript.jsonl 并增量更新账本
  if (existsSync(paths.brainDir)) {
    let dirs = [];
    try {
      dirs = readdirSync(paths.brainDir, { withFileTypes: true });
    } catch {
      dirs = [];
    }

    for (const ent of dirs) {
      if (!ent.isDirectory() || !CONV_ID_RE.test(ent.name)) continue;
      const convId = ent.name;
      const tp = join(paths.brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(tp)) continue;
      let st;
      try {
        st = statSync(tp);
        if (!st.isFile()) continue;
      } catch {
        continue;
      }

      liveConvIds.add(convId);
      const existing = ledger.conversations[convId];
      if (
        existing?.source === 'transcript' &&
        existing.mtimeMs === st.mtimeMs &&
        existing.size === st.size
      ) {
        continue;
      }
      if (!existing && st.mtimeMs < scanCutoffMs) continue;

      const rawByDate = readDailyCached(tp, st);
      if (!rawByDate) continue;
      const byDate = normalizeByDate(rawByDate);
      if (Object.keys(byDate).length === 0) continue;

      if (
        !existing ||
        existing.source !== 'transcript' ||
        existing.mtimeMs !== st.mtimeMs ||
        existing.size !== st.size ||
        !byDateEqual(existing.byDate, byDate)
      ) {
        ledger.conversations[convId] = {
          source: 'transcript',
          mtimeMs: st.mtimeMs,
          size: st.size,
          updatedAt: safeNow,
          byDate,
        };
        dirty = true;
      }
    }
  }

  // 第 2 层（Stop 全量快照）：恢复或升级未在面板扫描前就被删除的对话记录
  if (existsSync(paths.activitySnapshotsDir)) {
    let snapFiles = [];
    try {
      snapFiles = readdirSync(paths.activitySnapshotsDir, { withFileTypes: true });
    } catch {
      snapFiles = [];
    }

    for (const ent of snapFiles) {
      if (!ent.isFile()) continue;
      const m = ent.name.match(SNAPSHOT_FILE_RE);
      if (!m) continue;
      const convId = m[1];
      const existing = ledger.conversations[convId];
      if (liveConvIds.has(convId) && existing?.source === 'transcript') continue;

      const snapPath = join(paths.activitySnapshotsDir, ent.name);
      let st;
      try {
        st = statSync(snapPath);
        if (!st.isFile()) continue;
      } catch {
        continue;
      }

      if (
        existing?.source === 'snapshot' &&
        existing.mtimeMs === st.mtimeMs &&
        existing.size === st.size
      ) {
        continue;
      }
      if (!existing && st.mtimeMs < scanCutoffMs) continue;

      let parsed;
      try {
        parsed = JSON.parse(readFileSync(snapPath, 'utf-8'));
      } catch {
        continue;
      }
      const byDate = normalizeByDate(parsed?.byDate);
      if (Object.keys(byDate).length === 0) continue;

      const snapSummary = summarizeByDate(byDate);
      let shouldWrite = false;
      if (!existing || existing.source === 'hook') {
        shouldWrite = true;
      } else {
        const existSummary = summarizeByDate(existing.byDate);
        if (existing.source === 'transcript') {
          shouldWrite =
            snapSummary.totalSteps > existSummary.totalSteps ||
            (snapSummary.totalSteps === existSummary.totalSteps &&
              snapSummary.totalTokens > existSummary.totalTokens);
        } else if (existing.source === 'snapshot') {
          shouldWrite =
            snapSummary.totalSteps > existSummary.totalSteps ||
            (snapSummary.totalSteps === existSummary.totalSteps &&
              snapSummary.totalTokens > existSummary.totalTokens) ||
            (st.mtimeMs > (existing.mtimeMs || 0) &&
              snapSummary.totalSteps >= existSummary.totalSteps &&
              snapSummary.totalTokens >= existSummary.totalTokens);
        }
      }

      if (shouldWrite) {
        ledger.conversations[convId] = {
          source: 'snapshot',
          mtimeMs: st.mtimeMs,
          size: st.size,
          updatedAt: safeNow,
          byDate,
        };
        dirty = true;
      }
    }
  }

  // 第 3 层（Hook 逐轮兜底）：恢复未触发 Stop 就异常中断并被删除的对话记录，或为已入账的已删对话补齐尾步
  if (existsSync(paths.telemetryDir)) {
    let timingFiles = [];
    try {
      timingFiles = readdirSync(paths.telemetryDir, { withFileTypes: true });
    } catch {
      timingFiles = [];
    }

    for (const ent of timingFiles) {
      if (!ent.isFile()) continue;
      const m = ent.name.match(TIMING_FILE_RE);
      if (!m) continue;
      const convId = m[1];
      if (liveConvIds.has(convId)) continue;

      const existing = ledger.conversations[convId];

      const timingPath = join(paths.telemetryDir, ent.name);
      let st;
      try {
        st = statSync(timingPath);
        if (!st.isFile()) continue;
      } catch {
        continue;
      }

      if (existing?.source === 'hook' && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
        continue;
      }
      if (!existing && st.mtimeMs < scanCutoffMs) continue;

      const rawByDate = readTimingDailyCached(timingPath, st);
      if (!rawByDate) continue;
      const byDate = normalizeByDate(rawByDate);
      if (Object.keys(byDate).length === 0) continue;

      if (existing && (existing.source === 'transcript' || existing.source === 'snapshot')) {
        const { merged, changed } = mergeHookIntoByDate(existing.byDate, byDate);
        if (changed) {
          ledger.conversations[convId] = {
            source: existing.source,
            mtimeMs: existing.mtimeMs,
            size: existing.size,
            updatedAt: safeNow,
            byDate: merged,
          };
          dirty = true;
        }
        continue;
      }

      if (
        !existing ||
        existing.source !== 'hook' ||
        existing.mtimeMs !== st.mtimeMs ||
        existing.size !== st.size ||
        !byDateEqual(existing.byDate, byDate)
      ) {
        ledger.conversations[convId] = {
          source: 'hook',
          mtimeMs: st.mtimeMs,
          size: st.size,
          updatedAt: safeNow,
          byDate,
        };
        dirty = true;
      }
    }
  }

  if (dirty) {
    ledger.updatedAt = safeNow;
    saveActivityLedger(paths.activityLedgerPath, ledger);
  }

  const dailyTotals = Object.create(null);
  const convSets = Object.create(null);

  for (const [convId, entry] of Object.entries(ledger.conversations)) {
    if (!entry?.byDate) continue;
    for (const [dateKey, b] of Object.entries(entry.byDate)) {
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
        convSets[dateKey].add(convId);
      }
    }
  }

  // 构建近 15 天序列（始终以真实当前日期为基准）
  const last15Days = [];
  let last15TotalTokens = 0;
  let last15MaxTokens = 0;

  for (let offset = 14; offset >= 0; offset--) {
    const d = new Date(nowYear, nowMonth - 1, todayDay - offset);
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

  // 构建指定月份密集热力图数据（周一=0 ~ 周日=6）
  const isCurrentMonth = viewYear === nowYear && viewMonth === nowMonth;
  const daysInMonth = new Date(viewYear, viewMonth, 0).getDate();
  const firstWeekdayMon0 = (new Date(viewYear, viewMonth - 1, 1).getDay() + 6) % 7;
  const elapsedDays = isCurrentMonth ? todayDay : daysInMonth;

  let maxDayTokens = 0;
  let totalMonthTokens = 0;
  const rawMonthDays = [];
  for (let day = 1; day <= daysInMonth; day++) {
    const d = new Date(viewYear, viewMonth - 1, day);
    const dateKey = toLocalDateKey(d);
    const b = dailyTotals[dateKey] || { uncachedIn: 0, cacheRead: 0, cacheWrite: 0, output: 0, steps: 0 };
    const totalTokens = b.uncachedIn + b.cacheRead + b.cacheWrite + b.output;
    const conversations = convSets[dateKey] ? convSets[dateKey].size : 0;
    if (totalTokens > maxDayTokens) maxDayTokens = totalTokens;
    totalMonthTokens += totalTokens;
    rawMonthDays.push({
      day,
      date: dateKey,
      totalTokens,
      steps: b.steps,
      conversations,
      isToday: dateKey === todayKey,
      isFuture: isCurrentMonth && day > todayDay,
    });
  }

  let activeDays = 0;
  const days = rawMonthDays.map((item) => {
    const level = computeHeatmapLevel(item.totalTokens, item.steps);
    if (level > 0) activeDays += 1;
    return { ...item, level };
  });

  const canGoPrev = viewYear > MIN_HEATMAP_YEAR || viewMonth > 1;
  const canGoNext = !isCurrentMonth;
  const prevTarget = canGoPrev ? shiftMonth(viewYear, viewMonth, -1) : null;
  const nextTarget = canGoNext ? shiftMonth(viewYear, viewMonth, 1) : null;

  return {
    ok: true,
    last15Days,
    last15TotalTokens,
    last15MaxTokens,
    currentMonth: {
      year: viewYear,
      month: viewMonth,
      monthKey: formatMonthKey(viewYear, viewMonth),
      currentMonthKey: formatMonthKey(nowYear, nowMonth),
      isCurrentMonth,
      canGoPrev,
      canGoNext,
      prevMonthKey: prevTarget ? formatMonthKey(prevTarget.year, prevTarget.month) : null,
      nextMonthKey: nextTarget ? formatMonthKey(nextTarget.year, nextTarget.month) : null,
      daysInMonth,
      firstWeekdayMon0,
      todayDay: isCurrentMonth ? todayDay : null,
      activeDays,
      elapsedDays,
      maxDayTokens,
      totalTokens: totalMonthTokens,
      levelThresholds: [...HEATMAP_LEVEL_THRESHOLDS],
      days,
    },
    fetchedAt: safeNow,
  };
}
