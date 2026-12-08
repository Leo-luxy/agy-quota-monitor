<div align="center">

<img src="docs/images/banner.svg" alt="Quota Monitor for Antigravity" width="100%" />

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%2B-0ea5e9.svg" alt="Antigravity 2.0+" />
  <img src="https://img.shields.io/badge/Dependencies-Zero%20npm%20deps-10b981.svg" alt="Zero npm dependencies" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg" alt="Cross Platform" />
</p>

<p>
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

</div>

**Quota Monitor** is a card-based real-time conversation telemetry, model quota monitor, activity heatmap, and Google Colab Compute Units dashboard for the **Google Antigravity 2.0** Auxiliary Pane.

---

## Visual Preview

| Light Mode · Telemetry, Group Quotas & Colab GPU | Dark Mode · Expanded Telemetry & Activity Heatmap | Light Mode · Per-Model Quota Cards |
| :---: | :---: | :---: |
| <img src="docs/images/overview-light.png" alt="Quota Monitor Overview Light" width="290" /> | <img src="docs/images/telemetry-dark.png" alt="Quota Monitor Telemetry Dark" width="295" /> | <img src="docs/images/models-detail-light.png" alt="Quota Monitor Models Light" width="290" /> |

---

## Core Features

- **Real-Time Conversation Telemetry Card**: Automatically tracks the conversation you are currently viewing (2-second incremental sync via `mtime + size` LRU caching):
  - **Model & Hybrid Dispatch Detection**: Identifies both the user-selected primary model and the actual execution model in Plan/Execute or Orchestrator workflows, showing a hybrid badge and per-step breakdown.
  - **Context Window Usage (Official Parity)**: Queries the local Language Server (`GetCascadeTrajectoryGeneratorMetadata`) for the active session's effective compaction ceiling (e.g., Antigravity's `512K` limit, decimal `1K = 1,000`) and measured `usage` excluding thinking tokens, matching the native indicator percentage. Gracefully falls back to `transcript.jsonl` + official effective window presets when LS metadata is unavailable, and expands to show the `Instructions and tools / Conversation / Free` breakdown with subcategory chips. Alerts at ≥75% to suggest `/compact`.
  - **Prefix Cache Hit Rate**: Displays per-step and session-cumulative `cache_read_tokens` hit ratios (gracefully indicating cold starts on turn 1).
  - **Millisecond End-to-End Token Speed (`t/s`)**: Uses lightweight, non-intrusive lifecycle timing hooks (`PreInvocation` / `PostInvocation` / `Stop` in `hooks.json`) that never block tools or inject system messages. Falls back to transcript timestamp estimation for older conversations.
- **15-Day Token Chart & Monthly Activity Heatmap**: Expands to reveal cumulative token I/O ratio, cache savings, a 15-day stacked token bar + smooth spline trend chart, a GitHub-style monthly activity heatmap across all local conversations, and a scrollable step-by-step telemetry table.
- **Official Model Group Quotas & Model Details**: Queries the local Antigravity Language Server (`RetrieveUserQuotaSummary` & `GetUserStatus`) for 5-hour and weekly rolling limits, color-coded progress rings, live 1-second reset countdowns, and toggleable per-model / thinking-tier cards.
- **Google Colab Compute Units Card** *(Optional)*: Integrates non-destructively with `google-colab-cli` to display remaining Compute Units (`CU`), hourly burn rate (`CU/h`), estimated remaining runtime, active GPU/TPU sessions with one-click stop command copy, and eligible accelerator chips (`T4`, `L4`, `A100`, `TPU`).

---

## Installation

### 1. Clone into Antigravity Plugins Directory

**Zero npm dependencies required** — works immediately with Node.js ≥ 18:

```bash
git clone https://github.com/Leo-luxy/agy-quota-monitor.git ~/.gemini/config/plugins/quota-monitor
```

### 2. Optional: Google Colab Monitoring

If you use [google-colab-cli](https://pypi.org/project/google-colab-cli/) (for example via `uv tool install google-colab-cli` and authenticated via `colab usage`), Quota Monitor automatically discovers its Python runtime and keyring credentials without interactive prompts.

If your `google-colab-cli` lives in a custom environment, you can optionally set:

```bash
export COLAB_CLI_PYTHON=/path/to/colab-cli/bin/python
```

### 3. Enable in Antigravity

Open **Customizations → Plugins** in Antigravity (or run `agy plugin enable quota-monitor`), then switch to **剩余额度 (Quota Monitor)** in the Auxiliary Pane.

---

## Architecture & Privacy

- **100% Local & Non-Intrusive**:
  - Reads quota and active session context metadata exclusively from the local Antigravity Language Server (`ANTIGRAVITY_LS_ADDRESS`).
  - Reads conversation telemetry strictly from local `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` and local hook timing files under `sidecar_data/`.
  - Hooks (`scripts/telemetry-hook.mjs`) always fail silently and return `{}` so they never interrupt or slow down agent execution.
- **Email Privacy Masking**: Account email addresses are masked by default (`al***@example.com`) and can be toggled on click.

---

## License

Released under the [MIT License](LICENSE).
