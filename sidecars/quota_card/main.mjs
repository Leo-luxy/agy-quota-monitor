/**
 * Quota Monitor for Antigravity — Sidecar 后端服务
 *
 * 结合 RetrieveUserQuotaSummary（官方分组、5 小时限额与每周限额）
 * 与 GetUserStatus（订阅等级、账户信息与具体模型明细），提供完整实时额度数据。
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { getActivitySummary, getTelemetrySnapshot, resolveTargetConversation } from './telemetry.mjs';
import { readFlowCreditsSnapshot } from './flow_credits.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const COLAB_PROBE = join(__dirname, 'colab_probe.py');
const IS_WIN = process.platform === 'win32';
let cachedColabPython = null;

/**
 * 按环境变量、uv tool 默认目录与 colab CLI 脚本 shebang 依次探测可用的 Python 解释器。
 */
function resolveColabPython() {
  if (cachedColabPython && existsSync(cachedColabPython)) {
    return cachedColabPython;
  }

  const envPy = process.env.COLAB_CLI_PYTHON?.trim();
  if (envPy && existsSync(envPy)) {
    cachedColabPython = envPy;
    return cachedColabPython;
  }

  const home = homedir();
  const candidates = [
    join(home, '.local', 'share', 'uv', 'tools', 'google-colab-cli', 'bin', 'python'),
    join(home, '.local', 'share', 'uv', 'tools', 'google-colab-cli', 'bin', 'python3'),
    join(home, 'Library', 'Application Support', 'uv', 'tools', 'google-colab-cli', 'bin', 'python'),
    join(home, '.local', 'share', 'uv', 'tools', 'google-colab-cli', 'Scripts', 'python.exe'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      cachedColabPython = p;
      return cachedColabPython;
    }
  }

  const pathDirs = [
    ...(process.env.PATH ? process.env.PATH.split(IS_WIN ? ';' : ':') : []),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);

  for (const dir of pathDirs) {
    const binPath = join(dir, IS_WIN ? 'colab.exe' : 'colab');
    if (!existsSync(binPath)) continue;
    try {
      const head = readFileSync(binPath, 'utf-8').slice(0, 256);
      const firstLine = head.split(/\r?\n/)[0] || '';
      if (firstLine.startsWith('#!')) {
        const shebangTarget = firstLine.slice(2).trim().split(/\s+/)[0];
        if (shebangTarget && isAbsolute(shebangTarget) && existsSync(shebangTarget)) {
          cachedColabPython = shebangTarget;
          return cachedColabPython;
        }
      }
    } catch {
      // 忽略非文本或不可读的可执行文件
    }
  }

  return '';
}
const COLAB_EMAIL_TTL_MS = 30 * 60 * 1000;
const MODEL_CONFIG_TTL_MS = 5 * 60 * 1000;
const ACTIVITY_CACHE_TTL_MS = 10 * 1000;
const GEN_META_CACHE_TTL_MS = 1800;
const MAX_GEN_META_CACHE = 12;
const GEN_META_FULL_REFRESH_EVERY = 15;

const colabCache = { data: null, fetchedAt: 0 };
const colabEmailCache = { email: '', fetchedAt: 0 };
const activityCache = new Map(); // cacheKey ('__current__' | 'YYYY-MM') -> { data, fetchedAt }
const genMetaCache = new Map(); // conversationId -> { entries, fetchedAt, pollsSinceFull, emptyStreak }
const inflightGenMeta = new Map();
let inflightColab = null;
let cachedModelConfigs = [];
let cachedModelConfigsAt = 0;
let inflightModelConfigs = null;

function execFileAsync(file, args, options = {}) {
  return new Promise((resolvePromise) => {
    execFile(file, args, { encoding: 'utf-8', timeout: 12000, ...options }, (err, stdout, stderr) => {
      resolvePromise({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

async function fetchColabStatus(force = false) {
  const now = Date.now();
  if (!force && colabCache.data?.ok) {
    const ttl = colabCache.data.assignmentsCount > 0 ? 15000 : 30000;
    if (now - colabCache.fetchedAt < ttl) {
      return colabCache.data;
    }
  }

  if (inflightColab) {
    return await inflightColab;
  }

  inflightColab = (async () => {
    const colabPython = resolveColabPython();
    if (!colabPython) {
      return {
        ok: false,
        code: 'cli_not_installed',
        error: '未检测到 google-colab-cli，请先安装并登录。',
        fetchedAt: Date.now(),
      };
    }
    if (!existsSync(COLAB_PROBE)) {
      return {
        ok: false,
        code: 'probe_missing',
        error: '缺少 Colab 探测脚本 colab_probe.py。',
        fetchedAt: Date.now(),
      };
    }

    const needEmail =
      force ||
      !colabEmailCache.email ||
      Date.now() - colabEmailCache.fetchedAt >= COLAB_EMAIL_TTL_MS;
    const args = needEmail ? [COLAB_PROBE, '--include-email'] : [COLAB_PROBE];

    const { err, stdout, stderr } = await execFileAsync(colabPython, args, {
      timeout: 12000,
      maxBuffer: 1024 * 1024,
    });

    const trimmed = stdout.trim();
    if (!trimmed) {
      return {
        ok: false,
        code: 'probe_failed',
        error: stderr.trim() || err?.message || 'Colab 状态探测无输出。',
        fetchedAt: Date.now(),
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (parseErr) {
      return {
        ok: false,
        code: 'parse_error',
        error: `解析 Colab 状态失败：${parseErr.message}`,
        fetchedAt: Date.now(),
      };
    }

    const doneAt = Date.now();
    if (parsed.ok) {
      if (parsed.email) {
        colabEmailCache.email = parsed.email;
        colabEmailCache.fetchedAt = doneAt;
      } else if (colabEmailCache.email) {
        parsed.email = colabEmailCache.email;
      }
      const result = { ...parsed, fetchedAt: doneAt };
      colabCache.data = result;
      colabCache.fetchedAt = doneAt;
      return result;
    }

    if (['not_authenticated', 'token_expired', 'auth_failed'].includes(parsed.code)) {
      colabCache.data = null;
      colabCache.fetchedAt = 0;
    }
    return { ...parsed, fetchedAt: doneAt };
  })().finally(() => {
    inflightColab = null;
  });

  return await inflightColab;
}

async function callLsRpc(method, payload = {}, timeoutMs = 5000) {
  const lsAddrRaw = String(process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387').trim();
  const base = /^https?:\/\//i.test(lsAddrRaw) ? lsAddrRaw.replace(/\/+$/, '') : `http://${lsAddrRaw}`;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const url = `${base}/exa.language_server_pb.LanguageServerService/${method}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': csrf,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`LS RPC ${method} 返回 ${res.status}: ${txt.slice(0, 200)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function ensureModelConfigs() {
  const now = Date.now();
  if (cachedModelConfigs.length > 0 && now - cachedModelConfigsAt < MODEL_CONFIG_TTL_MS) {
    return cachedModelConfigs;
  }
  if (inflightModelConfigs) {
    return await inflightModelConfigs;
  }

  inflightModelConfigs = (async () => {
    try {
      const res = await callLsRpc('GetUserStatus', {}, 1500);
      const configs = res?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
      if (Array.isArray(configs) && configs.length > 0) {
        cachedModelConfigs = configs;
        cachedModelConfigsAt = Date.now();
      }
    } catch {
      // 静默回退现有缓存，不阻塞 /api/telemetry
    }
    return cachedModelConfigs;
  })().finally(() => {
    inflightModelConfigs = null;
  });

  return await inflightModelConfigs;
}

/**
 * 增量拉取当前会话的 GetCascadeTrajectoryGeneratorMetadata，提取官方上下文容量与 tokenBreakdown。
 * 任何 RPC 异常均静默降级返回已有缓存或 null，绝不阻塞 /api/telemetry。
 */
async function fetchGeneratorMetadata(conversationId) {
  if (!conversationId) return null;

  const now = Date.now();
  const existing = genMetaCache.get(conversationId);
  if (existing && now - existing.fetchedAt < GEN_META_CACHE_TTL_MS) {
    genMetaCache.delete(conversationId);
    genMetaCache.set(conversationId, existing);
    return existing.entries;
  }

  if (inflightGenMeta.has(conversationId)) {
    return await inflightGenMeta.get(conversationId);
  }

  const task = (async () => {
    const state = existing || { entries: [], fetchedAt: 0, pollsSinceFull: 0, emptyStreak: 0 };
    let full =
      state.entries.length === 0 ||
      state.pollsSinceFull >= GEN_META_FULL_REFRESH_EVERY ||
      state.emptyStreak >= 2;
    const offset = full ? 0 : Math.max(0, state.entries.length - 1);

    try {
      let res;
      try {
        res = await callLsRpc(
          'GetCascadeTrajectoryGeneratorMetadata',
          { cascade_id: conversationId, generator_metadata_offset: offset },
          2500
        );
      } catch (err) {
        if (!full) {
          // /rewind 后增量 offset 可能失效，回退全量拉取重试一次
          full = true;
          res = await callLsRpc(
            'GetCascadeTrajectoryGeneratorMetadata',
            { cascade_id: conversationId, generator_metadata_offset: 0 },
            2500
          );
        } else {
          throw err;
        }
      }

      const incoming = Array.isArray(res?.generatorMetadata) ? res.generatorMetadata : [];
      if (full || state.entries.length === 0) {
        state.entries = incoming;
      } else if (incoming.length > 0) {
        state.entries = state.entries.slice(0, offset).concat(incoming);
      }

      state.emptyStreak = incoming.length > 0 ? 0 : state.emptyStreak + 1;
      state.pollsSinceFull = full ? 0 : state.pollsSinceFull + 1;
      state.fetchedAt = Date.now();

      if (genMetaCache.has(conversationId)) {
        genMetaCache.delete(conversationId);
      }
      genMetaCache.set(conversationId, state);
      while (genMetaCache.size > MAX_GEN_META_CACHE) {
        const oldest = genMetaCache.keys().next().value;
        if (oldest === undefined) break;
        genMetaCache.delete(oldest);
      }

      return state.entries;
    } catch {
      return state.entries.length > 0 ? state.entries : null;
    }
  })().finally(() => {
    inflightGenMeta.delete(conversationId);
  });

  inflightGenMeta.set(conversationId, task);
  return await task;
}

const app = new SidecarApp();

const NO_CACHE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

app.page(
  '/',
  () =>
    new Response(readFileSync(join(__dirname, 'index.html'), 'utf-8'), {
      contentType: 'text/html; charset=utf-8',
      headers: NO_CACHE,
    })
);

app.api(
  '/styles.css',
  () =>
    new Response(readFileSync(join(__dirname, 'styles.css'), 'utf-8'), {
      contentType: 'text/css; charset=utf-8',
      headers: NO_CACHE,
    }),
  'GET'
);

app.api(
  '/app.js',
  () =>
    new Response(readFileSync(join(__dirname, 'app.js'), 'utf-8'), {
      contentType: 'application/javascript; charset=utf-8',
      headers: NO_CACHE,
    }),
  'GET'
);

app.api(
  '/api/quota',
  async () => {
    const [summaryRes, userRes] = await Promise.allSettled([
      callLsRpc('RetrieveUserQuotaSummary', {}),
      callLsRpc('GetUserStatus', {}),
    ]);

    if (summaryRes.status === 'rejected' && userRes.status === 'rejected') {
      return new Response(
        JSON.stringify({ error: summaryRes.reason?.message || userRes.reason?.message || '获取额度失败' }),
        { status: 502, contentType: 'application/json' }
      );
    }

    const summaryData = summaryRes.status === 'fulfilled' ? summaryRes.value?.response || {} : {};
    const us = userRes.status === 'fulfilled' ? userRes.value?.userStatus || {} : {};
    const planStatus = us.planStatus || {};
    const planInfo = planStatus.planInfo || {};
    const userTier = us.userTier || {};
    const configs = us.cascadeModelConfigData?.clientModelConfigs || [];
    if (Array.isArray(configs) && configs.length > 0) {
      cachedModelConfigs = configs;
      cachedModelConfigsAt = Date.now();
    }

    const tierId = userTier.id || '';
    const tierName = userTier.name || planInfo.planName || 'Free';
    const tierProbe = `${tierId} ${tierName} ${planInfo.planName || ''} ${planInfo.teamsTier || ''}`.toLowerCase();
    let tierKind = 'other';
    let tierBadge = tierName;
    if (tierProbe.includes('ultra')) {
      tierKind = 'ultra';
      tierBadge = 'Ultra';
    } else if (tierProbe.includes('pro')) {
      tierKind = 'pro';
      tierBadge = 'Pro';
    } else if (tierProbe.includes('free')) {
      tierKind = 'free';
      tierBadge = 'Free';
    }

    const groups = (summaryData.groups || []).map((g) => ({
      displayName: g.displayName || 'Model Group',
      description: g.description || '',
      buckets: (g.buckets || []).map((b) => ({
        bucketId: b.bucketId || '',
        displayName: b.displayName || '',
        description: b.description || '',
        window: b.window || '', // '5h' | 'weekly'
        remainingFraction: typeof b.remainingFraction === 'number' ? b.remainingFraction : null,
        resetTime: b.resetTime || null,
      })),
    }));

    const models = configs.map((cfg) => ({
      label: cfg.label || cfg.modelOrAlias?.model || 'Unknown',
      model: cfg.modelOrAlias?.model || '',
      remainingFraction:
        typeof cfg.quotaInfo?.remainingFraction === 'number' ? cfg.quotaInfo.remainingFraction : null,
      resetTime: cfg.quotaInfo?.resetTime || null,
      tagTitle: cfg.tagTitle || '',
      disabled: Boolean(cfg.disabled),
    }));

    return {
      fetchedAt: Date.now(),
      account: {
        name: us.name || '',
        email: us.email || '',
        planName: tierBadge,
        tierName,
        tierId,
        tierKind,
        legacyPlanName: planInfo.planName || '',
        teamsTier: planInfo.teamsTier || '',
      },
      summary: {
        description: summaryData.description || '',
        groups,
      },
      models,
    };
  },
  'GET'
);

app.api(
  '/api/colab',
  async (data) => {
    const force = data?.force === '1' || data?.force === 'true' || data?.force === true;
    return await fetchColabStatus(force);
  },
  'GET'
);

app.api(
  '/api/flow',
  async () => readFlowCreditsSnapshot(),
  'GET'
);

app.api(
  '/api/telemetry',
  async (data) => {
    try {
      const conversationId = typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
      const resolved = resolveTargetConversation({ conversationId });
      if (!resolved.ok) {
        return {
          ok: false,
          error: resolved.error,
          fetchedAt: Date.now(),
        };
      }
      const targetConvId = resolved.conversationId;
      const [modelConfigs, generatorMetadata] = await Promise.all([
        ensureModelConfigs(),
        targetConvId ? fetchGeneratorMetadata(targetConvId) : Promise.resolve(null),
      ]);
      return getTelemetrySnapshot({ conversationId: targetConvId, modelConfigs, generatorMetadata });
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, error: err?.message || '读取对话遥测失败' }),
        { status: 500, contentType: 'application/json' }
      );
    }
  },
  'GET'
);

app.api(
  '/api/telemetry/activity',
  async (data) => {
    try {
      const force = data?.force === '1' || data?.force === 'true' || data?.force === true;
      const rawMonth = typeof data?.month === 'string' ? data.month.trim() : '';
      const month = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : '';
      const cacheKey = month || '__current__';
      const now = Date.now();
      const cached = activityCache.get(cacheKey);
      if (!force && cached && now - cached.fetchedAt < ACTIVITY_CACHE_TTL_MS) {
        return cached.data;
      }
      const summary = getActivitySummary({ now, month });
      if (activityCache.has(cacheKey)) {
        activityCache.delete(cacheKey);
      }
      activityCache.set(cacheKey, { data: summary, fetchedAt: now });
      while (activityCache.size > 24) {
        const oldest = activityCache.keys().next().value;
        if (oldest === undefined) break;
        activityCache.delete(oldest);
      }
      return summary;
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, error: err?.message || '汇总近期开发活动失败' }),
        { status: 500, contentType: 'application/json' }
      );
    }
  },
  'GET'
);

app.run();
