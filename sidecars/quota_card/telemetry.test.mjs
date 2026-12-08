import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOfficialContextBreakdown,
  computeTelemetry,
  extractOfficialContextSnapshot,
  parseTranscriptLines,
  resolveContextWindow,
} from './telemetry.mjs';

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
