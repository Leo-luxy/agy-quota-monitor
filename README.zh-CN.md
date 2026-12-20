<div align="center">

<img src="docs/images/banner.svg" alt="Quota Monitor for Antigravity" width="100%" />

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%2B-0ea5e9.svg" alt="Antigravity 2.0+" />
  <img src="https://img.shields.io/badge/Dependencies-Zero%20npm%20deps-10b981.svg" alt="Zero npm dependencies" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg" alt="Cross Platform" />
  <a href="https://www.agensi.io/r/LEOLU?to=/skills/agent-context-cost-optimizer-cache-hits-token-audits&utm_source=github"><img src="https://img.shields.io/badge/Agensi-跨%20Agent%20通用%20SKILL.md-7c3aed.svg" alt="Agensi 跨 Agent 通用 SKILL.md" /></a>
</p>

<p>
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

</div>

**Quota Monitor** 是一款专为 **Google Antigravity 2.0** 右侧辅助面板（Auxiliary Pane）设计的卡片式**当前对话实时遥测、模型限额监控、开发活跃热力图与 Google Colab 云端算力监控**插件。

> **使用 Claude Code、Cursor、Codex CLI、Copilot 或 Gemini CLI？** 可在 Agensi 获取跨 20+ 智能体通用的独立 `SKILL.md` 版本（**Agent Context Cost Optimizer: Cache Hits & Token Audits**）：**[直达该技能](https://www.agensi.io/r/LEOLU?to=/skills/agent-context-cost-optimizer-cache-hits-token-audits&utm_source=github)** · **[全部技能商店 (agensi.io/r/LEOLU)](https://www.agensi.io/r/LEOLU?to=/creators/leo-lu&utm_source=github)**

---

## 界面预览

| 亮色模式 · 遥测概览、分组限额与 Colab 算力 | 暗色模式 · 展开遥测明细与本月活跃热力图 | 亮色模式 · 模型明细卡片视图 |
| :---: | :---: | :---: |
| <img src="docs/images/overview-light.png" alt="Quota Monitor 亮色概览" width="290" /> | <img src="docs/images/telemetry-dark.png" alt="Quota Monitor 暗色遥测与热力图" width="295" /> | <img src="docs/images/models-detail-light.png" alt="Quota Monitor 模型明细" width="290" /> |

---

## 核心功能

- **当前对话实时遥测大卡片**：自动跟随当前正在查看的对话（每 2 秒基于 `mtime + size` 缓存增量同步）：
  - **模型识别与混合调度展示**：自动识别用户选定的主模型与实际执行模型（兼容 Plan/Execute 及 Orchestrator 编排混合模式），在混合调用时展示提示徽章与分模型步数分布。
  - **上下文窗口占用百分比（对齐官方口径）**：直连本地 Language Server 的 `GetCascadeTrajectoryGeneratorMetadata` 读取当前会话实际生效窗口上限（如 Antigravity 的 `512K` 自动压缩上限，十进制 `1K = 1,000`）与 `usage` 实测值（自动剔除不进入下轮历史的思考过程 Token），展示与官方完全一致的整数百分比（无 LS 时自动回退 `transcript.jsonl` + 官方生效上限映射），并在展开明细中呈现「指令与工具 / 对话历史 / 可用空间」原生拆分与细分项胶囊。达到 75% 时自动提醒运行 `/compact`。
  - **前缀缓存命中率**：精准展示单步与会话累计的 `cache_read_tokens` 命中占比（首轮智能显示“首轮冷启”）。
  - **毫秒级端到端 Token 输出速度（`t/s`）**：内置轻量无侵入生命周期计时 Hook（`hooks.json` 中的 `PreInvocation` / `PostInvocation` / `Stop`，绝不拦截工具也不向对话注入系统消息），以毫秒级精度测算每步生成速度；历史旧对话自动回退至日志时间戳估算。
- **15 天 Token 趋势图与本月开发活跃热力图**：展开“明细”后可查看会话输入/输出比、累计缓存节省、近 15 天每日 Token 消耗柱状+平滑曲线图、全本地跨对话的本月开发活跃热力图，以及逐轮步骤明细表。
- **官方分组限额与模型明细**：直接对接本地 Antigravity Language Server（`RetrieveUserQuotaSummary` 与 `GetUserStatus`），呈现 Gemini / Claude & GPT / Argon 等分组的 5 小时与每周限额、颜色编码进度环、每秒实时倒计时及可合并思考档位的模型明细视图。
- **Google Colab 云端算力卡片**（可选）：静默复用本机 `google-colab-cli` 凭据，实时显示 Compute Units 余额（`CU`）、当前计费耗速（`CU/h`）、预计可运行时长、活跃 GPU/TPU 实例（含一键复制停机命令）以及账号可用算力芯片配额（`T4`、`L4`、`A100`、`TPU`）。
- **Google Flow 创作积分卡片**（可选）：纯本地只读同步 `flow-studio` 合规观察到的剩余积分、周期累计消耗、重置日与近期消费流水，不抓包、不读取浏览器 Cookie。

---

## 安装指南

### 1. 克隆到 Antigravity 插件目录

**零 npm 外部依赖**，仅依赖 Antigravity 自带 Node.js 运行环境，克隆即可使用：

```bash
git clone https://github.com/Leo-luxy/agy-quota-monitor.git ~/.gemini/config/plugins/quota-monitor
```

### 2. 可选：启用 Google Colab 算力监控

如果你在本机安装了 `google-colab-cli`（例如通过 `uv tool install google-colab-cli` 安装并运行过 `colab usage` 完成授权），插件会自动探测其 Python 路径并静默读取状态；未安装时该模块会自动折叠提示，不影响其它全部功能。

若 `google-colab-cli` 安装在自定义路径，可通过环境变量显式指定：

```bash
export COLAB_CLI_PYTHON=/path/to/colab-cli/bin/python
```

### 3. 在 Antigravity 中启用

前往 Antigravity 的 **Customizations → Plugins** 启用 `quota-monitor`（或执行 `agy plugin enable quota-monitor`），随后在右侧辅助面板顶部切换至 **剩余额度** 即可使用。

---

## 架构与隐私说明

- **纯本地运行与零干扰设计**：
  - 额度与当前会话上下文元数据仅通过本地 Language Server（`ANTIGRAVITY_LS_ADDRESS`：`RetrieveUserQuotaSummary`、`GetUserStatus` 与 `GetCascadeTrajectoryGeneratorMetadata`）读取。
  - 对话遥测与热力图仅在本地读取 `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` 及 `sidecar_data/` 下的 Hook 计时记录，绝不上传任何对话内容。
  - 计时 Hook（`scripts/telemetry-hook.mjs`）任何异常均静默回退并恒定输出 `{}`，绝不阻塞或影响宿主 Agent 执行。
- **邮箱脱敏保护**：账号邮箱默认采用掩码显示（如 `al***@example.com`），点击即可切换明文/脱敏。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
