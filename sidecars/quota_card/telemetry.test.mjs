import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildOfficialContextBreakdown,
  computeTelemetry,
  extractOfficialContextSnapshot,
  formatModelLabel,
  getActivitySummary,
  parseTimingLines,
  parseTranscriptLines,
  resolveContextWindow,
} from './telemetry.mjs';

function withTempAppDirs(fn) {
  const root = mkdtempSync(join(tmpdir(), 'qm-telemetry-test-'));
  const appDataDir = join(root, 'antigravity');
  const dataDir = join(appDataDir, 'sidecar_data', 'agy-quota-monitor', 'quota_card', 'data');
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  try {
    fn({ root, appDataDir, dataDir });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('截图数据闭环：52K 指令与工具 + 343.6K 对话历史 = 395.6K / 512K (77%)，剩余 116.4K', () => {
  const transcriptText = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-08T17:10:00Z',
      content: 'hi',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T17:10:05Z',
      model: 'gemini-4-neon-high',
      input_tokens: 10000,
      cache_read_tokens: 380000,
      output_tokens: 8000,
    }),
  ].join('\n');

  const generatorMetadata = [
    {
      stepIndices: [1],
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M1',
        responseModel: 'gemini-4-neon-high',
        modelDisplayName: 'Gemini 4 Neon (High)',
        usage: {
          inputTokens: '15000',
          cacheReadTokens: '380000',
          cacheWriteTokens: '0',
          outputTokens: '2600',
          thinkingOutputTokens: '2000',
        },
        chatStartMetadata: {
          checkpointIndex: -1,
          contextWindowMetadata: {
            estimatedTokensUsed: 394000,
            maxContextTokens: 512000,
            tokenBreakdown: {
              totalTokens: 395600,
              groups: [
                { type: 'CONTEXT_TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 12000 },
                { type: 'CONTEXT_TOKEN_TYPE_TOOLS', numTokens: 8000 },
                { type: 'CONTEXT_TOKEN_TYPE_MCP_TOOLS', numTokens: 18000 },
                { type: 'CONTEXT_TOKEN_TYPE_RULES', numTokens: 4000 },
                { type: 'CONTEXT_TOKEN_TYPE_SKILLS', numTokens: 10000 },
                { type: 'CONTEXT_TOKEN_TYPE_CHAT_MESSAGES', numTokens: 343600 },
              ],
            },
          },
        },
      },
    },
  ];

  const transcriptParsed = parseTranscriptLines(transcriptText);
  const res = computeTelemetry({ transcriptParsed, generatorMetadata });

  assert.equal(res.empty, false);
  assert.equal(res.latest.contextTokens, 395600);
  assert.equal(res.latest.contextWindowTokens, 512000);
  assert.equal(res.latest.contextWindowSource, 'ls_session');
  assert.equal(res.latest.contextUsedSource, 'ls_usage');
  assert.equal(Math.round(res.latest.contextUsageFraction * 100), 77);
  assert.equal(res.latest.freeTokens, 116400);
  assert.equal(res.contextAlert, 'danger');

  const bd = res.latest.contextBreakdown;
  assert.ok(bd);
  assert.equal(bd.instructionsTokens, 52000);
  assert.equal(bd.conversationTokens, 343600);
  assert.equal(bd.freeTokens, 116400);
  assert.equal(bd.instructionsTokens + bd.conversationTokens, bd.usedTokens);
  assert.equal(bd.usedTokens + bd.freeTokens, bd.maxTokens);
  assert.equal(bd.subcategories.length, 5);
  assert.deepEqual(
    bd.subcategories.map((s) => s.key),
    ['system_prompt', 'tools', 'mcp_tools', 'rules', 'skills']
  );
});

test('usage 优先使用 responseOutputTokens，且无 usage 时回退 estimatedTokensUsed', () => {
  const snapWithResponseOut = extractOfficialContextSnapshot([
    {
      stepIndices: [3],
      chatModel: {
        usage: {
          inputTokens: 1000,
          cacheReadTokens: 40000,
          cacheWriteTokens: 1000,
          outputTokens: 3500,
          responseOutputTokens: 500,
          thinkingOutputTokens: 2900,
        },
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 41800,
            maxContextTokens: 512000,
          },
        },
      },
    },
  ]);

  assert.equal(snapWithResponseOut.usedTokens, 42500);
  assert.equal(snapWithResponseOut.usedSource, 'ls_usage');
  assert.equal(snapWithResponseOut.maxContextTokens, 512000);

  const snapEstimatedOnly = extractOfficialContextSnapshot([
    {
      stepIndices: [4],
      chatModel: {
        usage: {},
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 128500,
            maxContextTokens: 512000,
          },
        },
      },
    },
  ]);

  assert.equal(snapEstimatedOnly.usedTokens, 128500);
  assert.equal(snapEstimatedOnly.usedSource, 'ls_estimated');
});

test('tokenBreakdown 数字枚举与超额/差额对齐闭环', () => {
  // 1) 预估总和 > 实测 usedTokens 时按比例缩放到严格等于 usedTokens
  const scaled = buildOfficialContextBreakdown(100000, 512000, {
    groups: [
      { type: 1, numTokens: 30000 }, // SYSTEM_PROMPT
      { type: 4, numTokens: 30000 }, // MCP_TOOLS
      { type: 7, numTokens: 60000 }, // CHAT_MESSAGES
    ],
  });
  assert.equal(scaled.instructionsTokens + scaled.conversationTokens, 100000);
  assert.equal(scaled.freeTokens, 412000);
  assert.equal(scaled.instructionsTokens, 50000);
  assert.equal(scaled.conversationTokens, 50000);

  // 2) 预估总和 < 实测 usedTokens 时差额归入 conversationTokens
  const padded = buildOfficialContextBreakdown(150000, 512000, {
    groups: [
      { type: 1, numTokens: 20000 },
      { type: 7, numTokens: 100000 },
    ],
  });
  assert.equal(padded.instructionsTokens, 20000);
  assert.equal(padded.conversationTokens, 130000);
  assert.equal(padded.instructionsTokens + padded.conversationTokens, 150000);
});

test('离线降级与 ModelConfigs 1M 覆盖防护：Gemini / Orchestrator 遵循 Antigravity 512K 生效上限', () => {
  const mockConfigs = [
    {
      label: 'Gemini 4 Neon (High)',
      modelOrAlias: { model: 'gemini-4-neon-high' },
      maxInputTokens: 1_048_576,
    },
  ];

  // 无 sessionMaxTokens 时，不被 GetUserStatus 的 1M 原生上限误拉偏
  const presetWin = resolveContextWindow('gemini-4-neon-high', mockConfigs);
  assert.equal(presetWin.tokens, 512_000);
  assert.equal(presetWin.source, 'preset');
  assert.equal(presetWin.nativeTokens, 1_048_576);

  // 有 sessionMaxTokens 时优先采纳会话生效上限
  const sessionWin = resolveContextWindow('gemini-4-neon-high', mockConfigs, {
    sessionMaxTokens: 512_000,
  });
  assert.equal(sessionWin.tokens, 512_000);
  assert.equal(sessionWin.source, 'ls_session');

  // 非 512K 裁剪的 Claude 模型保持 200K / 1M
  assert.equal(resolveContextWindow('claude-sonnet-5-5-thinking', []).tokens, 200_000);
  assert.equal(resolveContextWindow('claude-opus-4-6-1m', []).tokens, 1_000_000);

  // 离线 transcript 解析：TPS 用完整 output，上下文占用扣除 thinking_output_tokens
  const parsed = parseTranscriptLines(
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-08T17:10:05Z',
      model: 'gemini-4-neon-high',
      input_tokens: 10000,
      cache_read_tokens: 40000,
      output_tokens: 3000,
      thinking_output_tokens: 2200,
    })
  );
  const offlineTelemetry = computeTelemetry({
    transcriptParsed: parsed,
    modelConfigs: mockConfigs,
  });
  assert.equal(offlineTelemetry.latest.output, 3000);
  assert.equal(offlineTelemetry.latest.contextTokens, 50800);
  assert.equal(offlineTelemetry.latest.contextWindowTokens, 512000);
  assert.equal(offlineTelemetry.latest.contextBreakdown, null);
});

test('formatModelLabel：覆盖 Carbon / Helium / Orchestrator / Claude Sonnet 4.5 与配置优先', () => {
  assert.equal(formatModelLabel('gemini-4-helium-high'), 'Gemini 4 Helium (High)');
  assert.equal(formatModelLabel('gemini-4-carbon-medium'), 'Gemini 4 Carbon (Medium)');
  assert.equal(formatModelLabel('gemini-pro-orchestrator-neon'), 'Orchestrator (Neon)');
  assert.equal(formatModelLabel('gemini-pro-orchestrator-carbon'), 'Orchestrator (Carbon)');
  assert.equal(formatModelLabel('gemini-pro-orchestrator-helium'), 'Orchestrator (Helium)');
  assert.equal(formatModelLabel('gemini-flash-worker-agy'), 'Gemini Flash Worker');
  assert.equal(formatModelLabel('claude-sonnet-4-5'), 'Claude Sonnet 4.5');
  assert.equal(formatModelLabel('gpt-4.1-mini'), 'GPT-4.1 Mini');
  assert.equal(
    formatModelLabel('custom-model-x', [
      { modelOrAlias: { model: 'custom-model-x' }, label: 'Custom Display Label' },
    ]),
    'Custom Display Label'
  );
  assert.equal(formatModelLabel(''), '等待模型响应');
  assert.equal(formatModelLabel(null), '等待模型响应');
});

test('parseTranscriptLines：混合模型切换、思考 Token 剔除与残缺行跳过', () => {
  const text = [
    '',
    '{not valid json',
    'null',
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-12-19T10:00:00Z',
      content:
        '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Gemini 4 Carbon to Orchestrator (Neon).</USER_SETTINGS_CHANGE>',
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T10:00:02Z',
      model: 'gemini-4-carbon-high',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      cache_creation_tokens: 500,
      output_tokens: 2000,
      thinking_output_tokens: 1500,
      tool_calls: [{ name: 'read_file' }, { name: 'edit_file' }],
    }),
    JSON.stringify({
      step_index: 2,
      type: 'TOOL_RESULT',
      created_at: '2026-12-19T10:00:04Z',
    }),
    JSON.stringify({
      step_index: 3,
      type: 'TOOL_RESULT',
      created_at: '2026-12-19T10:00:07Z',
    }),
    JSON.stringify({
      step_index: 4,
      type: 'USER_INPUT',
      created_at: '2026-12-19T10:00:10Z',
      content: 'continue',
    }),
    JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-19T10:00:12Z',
      model: 'gemini-4-helium-high',
      input_tokens: 2000,
      cache_read_tokens: 12000,
      output_tokens: 4000,
      response_output_tokens: 600,
      thinking_output_tokens: 3200,
    }),
  ].join('\n');

  const parsed = parseTranscriptLines(text);
  assert.equal(parsed.selectedModelLabel, 'Orchestrator (Neon)');
  assert.equal(parsed.turnCount, 2);
  assert.equal(parsed.plannerSteps.length, 2);

  // 第 1 步剔除 thinking_output_tokens（2000 - 1500 = 500）且关联同轮最后一个工具时间戳
  const s1 = parsed.plannerSteps[0];
  assert.equal(s1.totalIn, 10500);
  assert.equal(s1.visibleOutput, 500);
  assert.equal(s1.contextTokens, 11000);
  assert.equal(s1.toolStepCount, 2);
  assert.equal(s1.lastToolStepCreatedAtMs, Date.parse('2026-12-19T10:00:07Z'));

  // 第 2 步优先采纳 response_output_tokens = 600
  const s2 = parsed.plannerSteps[1];
  assert.equal(s2.visibleOutput, 600);
  assert.equal(s2.contextTokens, 14600);
});

test('parseTimingLines：Pre/Post 配对、重复 pre 覆盖、stop 清空与坏行跳过', () => {
  const baseTs = Date.parse('2026-12-19T10:00:00Z');
  const text = [
    '{broken',
    JSON.stringify({ event: 'pre', ts: 'bad' }),
    JSON.stringify({ event: 'pre', ts: baseTs, invocationNum: 1 }),
    // 重复 pre 覆盖前一次未闭合记录
    JSON.stringify({ event: 'pre', ts: baseTs + 500, invocationNum: 2, initialNumSteps: 1 }),
    JSON.stringify({
      event: 'post',
      ts: baseTs + 2500,
      lastPlannerStepIndex: 1,
      lastStepType: 'PLANNER_RESPONSE',
    }),
    // stop 会清空未闭合的 pre
    JSON.stringify({ event: 'pre', ts: baseTs + 3000, invocationNum: 3 }),
    JSON.stringify({ event: 'stop', ts: baseTs + 3500 }),
    // 最后一条未闭合的 pre 保留在 openPre
    JSON.stringify({ event: 'pre', ts: baseTs + 4000, invocationNum: 4, modelName: 'gemini-4-helium-high' }),
  ].join('\n');

  const parsed = parseTimingLines(text);
  assert.equal(parsed.invocations.length, 1);
  assert.equal(parsed.invocations[0].pre.invocationNum, 2);
  assert.equal(parsed.invocations[0].post.ts - parsed.invocations[0].pre.ts, 2000);
  assert.ok(parsed.openPre);
  assert.equal(parsed.openPre.invocationNum, 4);
});

test('computeTelemetry：Pre/Post Hook 毫秒测速配对、进行中状态与混合模型 isHybrid 拆解', () => {
  const t0 = Date.parse('2026-12-19T10:00:00Z');
  const transcriptParsed = parseTranscriptLines(
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date(t0).toISOString(),
        content:
          '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Gemini 4 Neon to Orchestrator (Neon).</USER_SETTINGS_CHANGE>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 1000).toISOString(),
        model: 'gemini-4-carbon-high',
        input_tokens: 5000,
        cache_read_tokens: 15000,
        output_tokens: 1000,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 5000).toISOString(),
        model: 'gemini-4-helium-high',
        input_tokens: 2000,
        cache_read_tokens: 19000,
        output_tokens: 500,
      }),
    ].join('\n')
  );

  const timingParsed = parseTimingLines(
    [
      JSON.stringify({ event: 'pre', ts: t0 + 100, initialNumSteps: 1 }),
      JSON.stringify({
        event: 'post',
        ts: t0 + 2100,
        lastPlannerStepIndex: 1,
        lastStepType: 'PLANNER_RESPONSE',
      }),
      JSON.stringify({ event: 'pre', ts: t0 + 4000, initialNumSteps: 2 }),
      JSON.stringify({
        event: 'post',
        ts: t0 + 5000,
        lastPlannerStepIndex: 2,
        lastStepType: 'PLANNER_RESPONSE',
      }),
      JSON.stringify({
        event: 'pre',
        ts: t0 + 6000,
        invocationNum: 3,
        modelName: 'gemini-4-helium-high',
      }),
    ].join('\n')
  );

  const active = computeTelemetry({
    transcriptParsed,
    timingParsed,
    now: t0 + 7500,
  });

  assert.equal(active.empty, false);
  assert.equal(active.modelInfo.isHybrid, true);
  assert.equal(active.modelInfo.displayLabel, 'Orchestrator (Neon)');
  assert.equal(active.modelInfo.executionLabel, 'Gemini 4 Helium (High)');
  assert.deepEqual(active.modelInfo.breakdown, [
    { label: 'Gemini 4 Carbon (High)', steps: 1 },
    { label: 'Gemini 4 Helium (High)', steps: 1 },
  ]);

  // 进行中状态
  assert.ok(active.inProgress);
  assert.equal(active.inProgress.elapsedMs, 1500);
  assert.equal(active.inProgress.modelLabel, 'Gemini 4 Helium (High)');

  // Hook 毫秒测速配对
  assert.equal(active.session.hookTimedStepCount, 2);
  assert.equal(active.recentSteps[0].timingSource, 'hook');
  assert.equal(active.recentSteps[0].elapsedMs, 2000);
  assert.equal(active.recentSteps[0].tokensPerSec, 500);
  assert.equal(active.latest.timingSource, 'hook');
  assert.equal(active.latest.elapsedMs, 1000);
  assert.equal(active.latest.tokensPerSec, 500);

  // 超过 10 分钟 TTL 的 openPre 自动失效
  const stale = computeTelemetry({
    transcriptParsed,
    timingParsed,
    now: t0 + 20 * 60 * 1000,
  });
  assert.equal(stale.inProgress, null);
});

test('computeTelemetry：hook_hybrid 与秒级截断毛刺过滤', () => {
  const t0 = Date.parse('2026-12-19T11:00:00Z');
  const transcriptParsed = parseTranscriptLines(
    [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0).toISOString(),
        model: 'gemini-4-helium-high',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 300,
        tool_calls: [{ name: 'run_command' }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'TOOL_RESULT',
        created_at: new Date(t0 + 2500).toISOString(),
      }),
      // 短秒级估算毛刺（1s 输出 2000 tokens -> 2000 t/s > 500 t/s），应被过滤
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 10000).toISOString(),
        model: 'gemini-4-helium-high',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 2000,
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({
        step_index: 4,
        type: 'TOOL_RESULT',
        created_at: new Date(t0 + 11000).toISOString(),
      }),
    ].join('\n')
  );

  const timingParsed = parseTimingLines(
    [
      JSON.stringify({ event: 'pre', ts: t0 - 500, initialNumSteps: 1 }),
      JSON.stringify({
        event: 'post',
        ts: t0 + 5000,
        lastPlannerStepIndex: 1,
        lastStepType: 'TOOL_RESULT',
      }),
    ].join('\n')
  );

  const res = computeTelemetry({ transcriptParsed, timingParsed, now: t0 + 20000 });
  assert.equal(res.recentSteps[0].timingSource, 'hook_hybrid');
  assert.equal(res.recentSteps[0].elapsedMs, 3000);
  assert.equal(res.recentSteps[0].tokensPerSec, 100);
  assert.equal(res.recentSteps[1].timingSource, 'none');
  assert.equal(res.recentSteps[1].tokensPerSec, null);
});

test('getActivitySummary：三层持久化台账合并与跨月 YYYY-MM 翻页', () => {
  withTempAppDirs(({ appDataDir, dataDir }) => {
    const now = new Date(2026, 11, 19, 12, 0, 0).getTime(); // 2026-12-19 本地时区

    // 1. 活跃对话 transcript.jsonl（2026-12-18 与 2026-11-25）
    const convActive = '11111111-1111-1111-1111-111111111111';
    const activeLogDir = join(appDataDir, 'brain', convActive, '.system_generated', 'logs');
    mkdirSync(activeLogDir, { recursive: true });
    writeFileSync(
      join(activeLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(2026, 11, 18, 10, 0, 0).toISOString(),
          input_tokens: 1_000_000,
          cache_read_tokens: 9_000_000,
          output_tokens: 100_000,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(2026, 10, 25, 14, 0, 0).toISOString(),
          input_tokens: 2_000_000,
          cache_read_tokens: 18_000_000,
          output_tokens: 200_000,
        }),
      ].join('\n'),
      'utf-8'
    );

    // 2. 已删对话 Stop 快照（2026-12-19）
    const convSnap = '22222222-2222-2222-2222-222222222222';
    const snapDir = join(dataDir, 'activity-snapshots');
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(
      join(snapDir, `${convSnap}.json`),
      JSON.stringify({
        byDate: {
          '2026-12-19': {
            uncachedIn: 5_000_000,
            cacheRead: 20_000_000,
            cacheWrite: 0,
            output: 500_000,
            steps: 3,
          },
        },
      }),
      'utf-8'
    );

    // 3. 已删对话 Hook 逐轮兜底（为快照会话补齐未触发 Stop 的跨天尾步，并新增纯 Hook 会话）
    const convHook = '33333333-3333-3333-3333-333333333333';
    const telDir = join(dataDir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    writeFileSync(
      join(telDir, `${convSnap}.jsonl`),
      JSON.stringify({
        event: 'post',
        ts: new Date(2026, 11, 19, 11, 0, 0).getTime(),
        lastPlannerStepIndex: 10,
        lastPlannerCreatedAt: new Date(2026, 11, 19, 11, 0, 0).toISOString(),
        lastPlannerInputTokens: 6_000_000,
        lastPlannerCacheReadTokens: 25_000_000,
        lastPlannerCacheWriteTokens: 0,
        lastPlannerOutputTokens: 600_000,
      }),
      'utf-8'
    );
    writeFileSync(
      join(telDir, `${convHook}.jsonl`),
      JSON.stringify({
        event: 'post',
        ts: new Date(2026, 11, 19, 11, 30, 0).getTime(),
        lastPlannerStepIndex: 5,
        lastPlannerCreatedAt: new Date(2026, 11, 19, 11, 30, 0).toISOString(),
        lastPlannerInputTokens: 500_000,
        lastPlannerCacheReadTokens: 1_500_000,
        lastPlannerCacheWriteTokens: 0,
        lastPlannerOutputTokens: 100_000,
      }),
      'utf-8'
    );

    // 当月视图（2026-12）
    const dec = getActivitySummary({ dataDir, appDataDir, now });
    assert.equal(dec.ok, true);
    assert.equal(dec.currentMonth.monthKey, '2026-12');
    assert.equal(dec.currentMonth.isCurrentMonth, true);
    assert.equal(dec.currentMonth.canGoNext, false);
    assert.equal(dec.currentMonth.canGoPrev, true);
    assert.equal(dec.currentMonth.prevMonthKey, '2026-11');
    assert.equal(dec.currentMonth.nextMonthKey, null);

    // 12-18 来自 transcript，12-19 来自 snapshot + hook（同日期未回退但步数减少不会覆盖 snapshot，另加 hook 会话）
    const day18 = dec.last15Days.find((d) => d.date === '2026-12-18');
    const day19 = dec.last15Days.find((d) => d.date === '2026-12-19');
    assert.equal(day18.totalTokens, 10_100_000);
    assert.equal(day18.conversations, 1);
    assert.equal(day19.totalTokens, 25_500_000 + 2_100_000);
    assert.equal(day19.conversations, 2);
    assert.equal(dec.currentMonth.activeDays, 2);

    // 翻页到上个月（2026-11）
    const nov = getActivitySummary({ dataDir, appDataDir, now, month: '2026-11' });
    assert.equal(nov.currentMonth.monthKey, '2026-11');
    assert.equal(nov.currentMonth.isCurrentMonth, false);
    assert.equal(nov.currentMonth.canGoNext, true);
    assert.equal(nov.currentMonth.nextMonthKey, '2026-12');
    assert.equal(nov.currentMonth.totalTokens, 20_200_000);
    assert.equal(nov.currentMonth.activeDays, 1);
    assert.equal(nov.currentMonth.todayDay, null);
  });
});

test('getActivitySummary：非法 month 参数与下界/未来月钳制、非法 now 安全回退', () => {
  withTempAppDirs(({ appDataDir, dataDir }) => {
    const now = new Date(2026, 11, 19, 12, 0, 0).getTime();

    for (const badMonth of ['2026-99', '2026-00', 'abc', '2026-1', '', null, 202612, '2099-05']) {
      const res = getActivitySummary({ dataDir, appDataDir, now, month: badMonth });
      assert.equal(res.ok, true);
      assert.equal(res.currentMonth.monthKey, '2026-12');
      assert.equal(res.currentMonth.isCurrentMonth, true);
      assert.equal(Number.isNaN(res.currentMonth.daysInMonth), false);
      assert.equal(res.currentMonth.days.length, 31);
    }

    // 低于 MIN_HEATMAP_YEAR (2020) 时钳制到 2020-01
    const early = getActivitySummary({ dataDir, appDataDir, now, month: '2015-05' });
    assert.equal(early.ok, true);
    assert.equal(early.currentMonth.monthKey, '2020-01');
    assert.equal(early.currentMonth.canGoPrev, false);
    assert.equal(early.currentMonth.prevMonthKey, null);
    assert.equal(early.currentMonth.canGoNext, true);

    // 非法 now 参数不抛异常也不产生 Invalid Date
    const badNow = getActivitySummary({ dataDir, appDataDir, now: NaN, month: '2026-99' });
    assert.equal(badNow.ok, true);
    assert.match(badNow.currentMonth.monthKey, /^\d{4}-\d{2}$/);
    assert.equal(Number.isFinite(badNow.fetchedAt), true);
  });
});

test('computeTelemetry：仅存在官方元数据（无本地 transcript）时的优雅渲染与上下文预警', () => {
  const res = computeTelemetry({
    transcriptParsed: null,
    timingParsed: null,
    generatorMetadata: [
      {
        stepIndices: [1],
        chatModel: {
          responseModel: 'gemini-4-helium-high',
          modelDisplayName: 'Gemini 4 Helium (High)',
          usage: {
            inputTokens: 100000,
            cacheReadTokens: 200000,
            cacheWriteTokens: 0,
            outputTokens: 5000,
            thinkingOutputTokens: 4000,
          },
          chatStartMetadata: {
            contextWindowMetadata: {
              maxContextTokens: 512000,
              tokenBreakdown: {
                groups: [
                  { type: 'CONTEXT_TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 40000 },
                  { type: 'CONTEXT_TOKEN_TYPE_CHAT_MESSAGES', numTokens: 261000 },
                ],
              },
            },
          },
        },
      },
    ],
  });

  assert.equal(res.empty, false);
  assert.equal(res.latest.contextTokens, 301000);
  assert.equal(res.latest.contextWindowTokens, 512000);
  assert.equal(res.contextAlert, 'warn');
  assert.equal(res.latest.isColdStart, false);
  assert.equal(res.modelInfo.displayLabel, 'Gemini 4 Helium (High)');
  assert.equal(res.latest.contextBreakdown.instructionsTokens, 40000);
  assert.equal(res.latest.contextBreakdown.conversationTokens, 261000);
});

test('buildOfficialContextBreakdown：空 groups、usedTokens 为 0 与非法输入边界防护', () => {
  assert.equal(buildOfficialContextBreakdown(null, 512000, { groups: [] }), null);
  assert.equal(buildOfficialContextBreakdown(1000, 512000, null), null);
  assert.equal(buildOfficialContextBreakdown(1000, 512000, { groups: [null, { type: 1, numTokens: 0 }] }), null);

  const zeroUsed = buildOfficialContextBreakdown(0, 512000, {
    groups: [
      { type: 'CONTEXT_TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 5000 },
      { type: 'CONTEXT_TOKEN_TYPE_CHAT_MESSAGES', numTokens: 1000 },
    ],
  });
  assert.ok(zeroUsed);
  assert.equal(zeroUsed.instructionsTokens, 0);
  assert.equal(zeroUsed.conversationTokens, 0);
  assert.equal(zeroUsed.freeTokens, 512000);
});

test('getActivitySummary：Hook 单调安全合并与持久化台账写入（已删会话不丢失）', () => {
  withTempAppDirs(({ appDataDir, dataDir }) => {
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime();
    const convId = '44444444-4444-4444-4444-444444444444';
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    const tp = join(logDir, 'transcript.jsonl');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      tp,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(2026, 11, 19, 9, 0, 0).toISOString(),
        input_tokens: 1_000_000,
        cache_read_tokens: 2_000_000,
        output_tokens: 500_000,
      }),
      'utf-8'
    );

    // 首次扫描将活跃日志写入持久化台账 activity-ledger.json
    const first = getActivitySummary({ dataDir, appDataDir, now });
    assert.equal(first.last15Days[14].totalTokens, 3_500_000);

    // 删除原始 transcript.jsonl，模拟会话被清理后再次汇总仍从台账保留历史
    rmSync(join(appDataDir, 'brain', convId), { recursive: true, force: true });
    const afterDelete = getActivitySummary({ dataDir, appDataDir, now });
    assert.equal(afterDelete.last15Days[14].totalTokens, 3_500_000);
    assert.equal(afterDelete.last15Days[14].conversations, 1);

    // 同时存在含更早/新增跨天尾步的 Hook 日志时，安全合并补齐新日期
    const telDir = join(dataDir, 'telemetry');
    mkdirSync(telDir, { recursive: true });
    writeFileSync(
      join(telDir, `${convId}.jsonl`),
      JSON.stringify({
        event: 'post',
        ts: new Date(2026, 11, 17, 10, 0, 0).getTime(),
        lastPlannerStepIndex: 2,
        lastPlannerCreatedAt: new Date(2026, 11, 17, 10, 0, 0).toISOString(),
        lastPlannerInputTokens: 300_000,
        lastPlannerCacheReadTokens: 700_000,
        lastPlannerCacheWriteTokens: 0,
        lastPlannerOutputTokens: 100_000,
      }),
      'utf-8'
    );
    const merged = getActivitySummary({ dataDir, appDataDir, now });
    assert.equal(merged.last15Days.find((d) => d.date === '2026-12-19').totalTokens, 3_500_000);
    assert.equal(merged.last15Days.find((d) => d.date === '2026-12-17').totalTokens, 1_100_000);
  });
});
