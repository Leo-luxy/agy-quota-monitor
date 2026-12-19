/*
 * Quota Monitor for Antigravity — 前端逻辑
 *
 * 按官方 RetrieveUserQuotaSummary 分组逻辑呈现：
 * - Gemini Models（每周限额 + 5 小时限额）
 * - Claude and GPT models（每周限额 + 5 小时限额）
 * - Gemini 4 Argon（独立每周限额）
 * 并关联 GetUserStatus 的订阅信息与具体模型/思考档位明细。
 */
(() => {
  const apiFetch = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
  const $ = (id) => document.getElementById(id);
  const getCurrentConvId = () =>
    window.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';

  const STATE = {
    data: null,
    colab: null,
    colabLoading: false,
    colabError: null,
    flow: null,
    flowLoading: false,
    flowError: null,
    flowExpanded: false,
    telemetry: null,
    telemetryLoading: false,
    telemetryError: null,
    telemetryConvId: '',
    telemetryExpanded: localStorage.getItem('qm_telemetry_detail') === '1',
    lastTelemetrySig: '',
    lastRenderedConvId: '',
    activity: null,
    activityLoading: false,
    activityError: null,
    selectedHeatmapMonth: '',
    activityReqSeq: 0,
    view: localStorage.getItem('qm_view') || 'summary', // 'summary' | 'models'
    groupVariants: localStorage.getItem('qm_group_variants') !== '0',
    maskEmail: localStorage.getItem('qm_mask_email') === '1',
    showHelp: false,
    showDisabled: false,
    expandedGroups: new Set(),
    loading: false,
  };

  // ---------- 主题同步 ----------
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #ffffff)';
    document.documentElement.appendChild(probe);
    const col = getComputedStyle(probe).color;
    probe.remove();
    const nums = (col.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = col.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.dataset.theme = lum < 0.5 ? 'dark' : 'light';
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- 格式化工具 ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function formatTokensShort(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '--';
    if (n < 1000) return String(Math.round(n));
    if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
    return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }

  function formatWindowCap(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '--';
    if (n >= 1_000_000 && n <= 1_060_000) return '1M';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
    return String(Math.round(n));
  }

  function contextSourceLabel(winSrc, usedSrc) {
    const winMap = {
      ls_session: '官方会话生效上限',
      ls: 'Language Server',
      preset: 'Antigravity 官方窗口映射',
      default: 'Antigravity 默认窗口',
    };
    const usedMap = {
      ls_usage: '官方实测 usage（不含思考）',
      ls_estimated: '官方会话预估',
      transcript: '日志实测（回退）',
    };
    return [winMap[winSrc] || '官方窗口映射', usedMap[usedSrc] || ''].filter(Boolean).join(' · ');
  }

  function formatSpeed(tps) {
    if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '--';
    return `${tps.toFixed(1)} t/s`;
  }

  function formatDuration(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '--';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function formatIoRatio(ratio) {
    if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return '--';
    if (ratio >= 100) return `${Math.round(ratio)}:1`;
    if (ratio >= 1) return `${ratio.toFixed(1)}:1`;
    return `1:${(1 / ratio).toFixed(1)}`;
  }

  function contextTone(frac) {
    if (typeof frac !== 'number' || !Number.isFinite(frac)) return 'muted';
    if (frac >= 0.75) return 'danger';
    if (frac >= 0.5) return 'warn';
    return 'ok';
  }

  function cacheTone(frac, isColdStart = false) {
    if (isColdStart || typeof frac !== 'number' || !Number.isFinite(frac)) return 'muted';
    if (frac >= 0.7) return 'ok';
    if (frac >= 0.3) return 'warn';
    return 'muted';
  }

  function timingSourceLabel(src) {
    if (src === 'hook') return 'Hook 毫秒';
    if (src === 'hook_hybrid') return 'Hook+日志';
    if (src === 'transcript') return '日志估算';
    return '--';
  }

  function shortModelTag(label) {
    const s = String(label || '').trim();
    if (!s) return '--';
    return s
      .replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, '')
      .replace(/^Claude\s+/i, '')
      .replace(/^Orchestrator/i, 'Orch');
  }

  function maskEmailAddr(email) {
    if (!email || !STATE.maskEmail) return email || '';
    const [user, domain] = email.split('@');
    if (!domain) return '***';
    const prefix = user.length <= 2 ? user[0] || '*' : user.slice(0, 2);
    return `${prefix}***@${domain}`;
  }

  function toneOf(frac) {
    if (frac === null || frac === undefined) return 'muted';
    const pct = frac * 100;
    if (pct >= 60) return 'ok';
    if (pct >= 25) return 'warn';
    return 'danger';
  }

  /** 对齐官方设置页：大数字取整显示整数百分比，同时 tooltip 提供一位小数精度。 */
  function formatPctInt(frac) {
    if (frac === null || frac === undefined) return '--';
    const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
    return `${pct}%`;
  }

  function formatPctPrecise(frac) {
    if (frac === null || frac === undefined) return '--';
    const pct = Math.max(0, Math.min(100, frac * 100));
    if (pct === 100) return '100%';
    if (pct === 0) return '0%';
    return `${pct.toFixed(1)}%`;
  }

  function formatReset(isoStr) {
    if (!isoStr) return { countdown: '暂未触发重置周期', exact: '' };
    const ts = Date.parse(isoStr);
    if (!Number.isFinite(ts)) return { countdown: '未知重置时间', exact: '' };

    const d = new Date(ts);
    const now = new Date();
    const isSameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();

    const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    const exact = isSameDay
      ? `今天 ${hm} 刷新`
      : `${d.getMonth() + 1}/${d.getDate()} ${hm} 刷新`;

    const diffMs = ts - Date.now();
    if (diffMs <= 0) {
      return { countdown: '已到刷新窗口（即将恢复 100%）', exact };
    }

    const totalSec = Math.floor(diffMs / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;

    let countdown = '';
    if (days > 0) countdown = `${days} 天 ${hours} 小时后重置`;
    else if (hours > 0) countdown = `${hours} 小时 ${mins} 分钟后重置`;
    else if (mins > 0) countdown = `${mins} 分 ${secs} 秒后重置`;
    else countdown = `${secs} 秒后重置`;

    return { countdown, exact };
  }

  function createDonutSvg(frac, forcedTone = null) {
    const r = 15;
    const c = 2 * Math.PI * r;
    const pct = typeof frac === 'number' ? Math.max(0, Math.min(1, frac)) : 0;
    const offset = c * (1 - pct);
    const tone = forcedTone || toneOf(frac);

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 38 38');
    svg.setAttribute('class', 'donut-svg');
    svg.setAttribute('aria-hidden', 'true');

    const track = document.createElementNS(svgNS, 'circle');
    track.setAttribute('cx', '19');
    track.setAttribute('cy', '19');
    track.setAttribute('r', String(r));
    track.setAttribute('class', 'donut-track');

    const fill = document.createElementNS(svgNS, 'circle');
    fill.setAttribute('cx', '19');
    fill.setAttribute('cy', '19');
    fill.setAttribute('r', String(r));
    fill.setAttribute('stroke-dasharray', c.toFixed(2));
    fill.setAttribute('stroke-dashoffset', offset.toFixed(2));
    fill.setAttribute('class', `donut-fill fill-${tone}`);

    svg.appendChild(track);
    svg.appendChild(fill);
    return svg;
  }

  function groupMeta(displayName, hasSeparateArgon = false) {
    const lower = (displayName || '').toLowerCase();
    if (lower.includes('argon')) {
      return {
        cls: 'argon',
        title: 'Gemini 4 Argon',
        svg: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M8 1.5 9.8 6.2 14.5 8 9.8 9.8 8 14.5 6.2 9.8 1.5 8 6.2 6.2 8 1.5z" fill="currentColor"/></svg>',
        matchModel: (m) => m.label.toLowerCase().includes('argon') && !m.disabled,
      };
    }
    if (lower.includes('claude') || lower.includes('gpt')) {
      return {
        cls: 'claude',
        title: 'Claude & GPT 模型组',
        svg: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2.5" y="2.5" width="11" height="11" rx="3" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 8h5M8 5.5v5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
        matchModel: (m) => {
          const l = m.label.toLowerCase();
          return (l.includes('claude') || l.includes('gpt') || l.includes('openai')) && !m.disabled;
        },
      };
    }
    if (lower.includes('gemini')) {
      return {
        cls: 'gemini',
        title: hasSeparateArgon ? 'Gemini 常规模型组' : 'Gemini 模型组',
        svg: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>',
        matchModel: (m) => {
          if (m.disabled) return false;
          const l = m.label.toLowerCase();
          const isGeminiFamily = l.includes('gemini') || l.includes('orchestrator');
          if (!isGeminiFamily) return false;
          return hasSeparateArgon ? !l.includes('argon') : true;
        },
      };
    }
    return {
      cls: 'other',
      title: displayName,
      svg: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5" stroke="currentColor" stroke-width="1.5"/></svg>',
      matchModel: () => false,
    };
  }

  function translateBucketTitle(b) {
    if (b.window === '5h') return '5 小时限额剩余';
    if (b.window === 'weekly') {
      if ((b.displayName || '').toLowerCase().includes('argon')) return 'Gemini 4 Argon 每周限额';
      return '每周限额剩余';
    }
    return b.displayName || '剩余额度';
  }

  function translateGroupDesc(g) {
    const desc = g.description || '';
    if (desc.startsWith('Models within this group:')) {
      return desc.replace('Models within this group:', '包含模型：');
    }
    if (desc.includes('For paid Pro plans, Argon quota is separate')) {
      return 'Pro 套餐下 Argon 拥有独立每周额度池（Ultra 套餐共享更高额度的 Gemini 池）。';
    }
    return desc;
  }

  function translateOfficialSummaryDesc(raw) {
    const extNote =
      ' 此外，「当前对话遥测」大卡片对齐官方 512K 生效窗口，支持三段式官方上下文构成拆解（指令与工具 / 对话历史 / 可用空间，不含思考过程 Token），并实时追踪前缀缓存命中率、端到端 Token 输出速度与混合模型调度状态；「Google Colab 云端算力」实时同步绑定账号的 Compute Units 余额、计费速率（CU/h）、活跃运行时实例与 GPU/TPU 配额；「Google Flow 创作积分」采用纯本地只读合规快照卡展示 Flow Studio 记录的积分余额与最近消耗（不抓包、不读取浏览器 Cookie）。';
    if (!raw) {
      return (
        '每个模型组内共享「每周限额」与「5 小时限额」，按 Token 成本比例消耗。5 小时限额用于平滑全局峰值负载，每周限额则直接对应您的个人订阅等级。' +
        extNote
      );
    }
    return (
      '在每个模型分组内，各模型共享一套「每周限额（Weekly Limit）」和「5 小时限额（Five Hour Limit）」，额度按实际 Token 成本比例消耗（短任务或轻量模型消耗更慢）。其中：5 小时限额用于平滑全局并发负载，每周限额直接绑定您的个人订阅等级。' +
      extNote
    );
  }

  // ---------- 视图一：官方分组卡片 ----------
  function renderSummaryView(data) {
    const container = $('summary-view');
    container.innerHTML = '';

    const groups = data.summary?.groups || [];
    const allModels = data.models || [];

    if (groups.length === 0) {
      container.innerHTML = '<div class="error-box">暂未获取到官方分组限额数据，请切换至「模型明细」查看。</div>';
      return;
    }

    const hasSeparateArgon = groups.some((g) => (g.displayName || '').toLowerCase().includes('argon'));

    for (const g of groups) {
      const meta = groupMeta(g.displayName, hasSeparateArgon);
      const card = document.createElement('article');
      card.className = 'group-card';

      // 卡片头
      const header = document.createElement('div');
      header.className = 'group-header';

      const titleArea = document.createElement('div');
      titleArea.className = 'group-title-area';

      const iconBox = document.createElement('span');
      iconBox.className = `group-icon ${meta.cls}`;
      iconBox.innerHTML = meta.svg;
      titleArea.appendChild(iconBox);

      const textBox = document.createElement('div');
      textBox.className = 'group-title-text';
      const nameRow = document.createElement('div');
      nameRow.className = 'group-name-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'group-name';
      nameEl.textContent = meta.title;
      nameRow.appendChild(nameEl);
      textBox.appendChild(nameRow);

      const descText = translateGroupDesc(g);
      if (descText) {
        const descEl = document.createElement('div');
        descEl.className = 'group-desc';
        descEl.textContent = descText;
        textBox.appendChild(descEl);
      }

      titleArea.appendChild(textBox);
      header.appendChild(titleArea);
      card.appendChild(header);

      // 排序 buckets：5 小时限额在前，每周限额在后（与紧凑监控习惯一致）或保持清晰标牌
      const buckets = [...(g.buckets || [])].sort((a, b) => {
        if (a.window === b.window) return 0;
        return a.window === '5h' ? -1 : 1;
      });

      const list = document.createElement('div');
      list.className = 'buckets-list';

      for (const b of buckets) {
        const row = document.createElement('div');
        row.className = 'bucket-row';

        const left = document.createElement('div');
        left.className = 'bucket-left';

        const lblRow = document.createElement('div');
        lblRow.className = 'bucket-label-row';

        const winBadge = document.createElement('span');
        winBadge.className = `window-badge ${b.window === '5h' ? 'window-5h' : 'window-weekly'}`;
        winBadge.textContent = b.window === '5h' ? '5 小时窗口' : '每周窗口';
        lblRow.appendChild(winBadge);

        const titleEl = document.createElement('span');
        titleEl.className = 'bucket-title';
        titleEl.textContent = translateBucketTitle(b);
        lblRow.appendChild(titleEl);
        left.appendChild(lblRow);

        const cdRow = document.createElement('div');
        cdRow.className = 'bucket-countdown-row';
        const { countdown, exact } = formatReset(b.resetTime);

        const cdEl = document.createElement('span');
        cdEl.className = 'bucket-countdown';
        if (b.resetTime) cdEl.dataset.resetIso = b.resetTime;
        cdEl.textContent = countdown;
        cdRow.appendChild(cdEl);

        if (exact) {
          const exEl = document.createElement('span');
          exEl.textContent = `· ${exact}`;
          cdRow.appendChild(exEl);
        }
        left.appendChild(cdRow);

        const frac = b.remainingFraction;
        const tone = toneOf(frac);
        const pctNum = typeof frac === 'number' ? Math.max(0, Math.min(100, frac * 100)) : 0;

        const barTrack = document.createElement('div');
        barTrack.className = 'bucket-bar-track';
        const barFill = document.createElement('div');
        barFill.className = `bucket-bar-fill fill-${tone}`;
        barFill.style.width = `${pctNum}%`;
        barTrack.appendChild(barFill);
        left.appendChild(barTrack);

        const right = document.createElement('div');
        right.className = 'bucket-right';

        const pctBox = document.createElement('div');
        pctBox.className = 'bucket-pct-box';
        const pctEl = document.createElement('div');
        pctEl.className = `bucket-pct tone-${tone}`;
        pctEl.textContent = formatPctInt(frac);
        pctEl.title = `精确剩余：${formatPctPrecise(frac)}`;
        const subEl = document.createElement('div');
        subEl.className = 'bucket-pct-sub';
        subEl.textContent = formatPctPrecise(frac);
        pctBox.appendChild(pctEl);
        pctBox.appendChild(subEl);

        right.appendChild(pctBox);
        right.appendChild(createDonutSvg(frac));

        row.appendChild(left);
        row.appendChild(right);
        list.appendChild(row);
      }

      card.appendChild(list);

      // 组内关联模型折叠区
      const matched = mergeModelVariants(allModels.filter(meta.matchModel));
      if (matched.length > 0) {
        const footer = document.createElement('div');
        footer.className = 'group-footer';
        const isOpen = STATE.expandedGroups.has(g.displayName);

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'group-models-toggle';
        toggleBtn.innerHTML = `<span>组内模型与档位明细（${matched.length} 个模型）</span><span>${isOpen ? '收起 ▲' : '展开 ▼'}</span>`;
        toggleBtn.addEventListener('click', () => {
          if (STATE.expandedGroups.has(g.displayName)) STATE.expandedGroups.delete(g.displayName);
          else STATE.expandedGroups.add(g.displayName);
          renderSummaryView(STATE.data);
        });
        footer.appendChild(toggleBtn);

        if (isOpen) {
          const detail = document.createElement('div');
          detail.className = 'group-models-detail';
          for (const m of matched) {
            const chip = document.createElement('span');
            chip.className = 'model-chip';
            const tierStr = m.variants.length ? ` (${m.variants.join('/')})` : '';
            const tone = toneOf(m.remainingFraction);
            chip.innerHTML = `<span>${esc(m.title + tierStr)}</span><span class="model-chip-pct tone-${tone}">${formatPctInt(m.remainingFraction)}</span>`;
            detail.appendChild(chip);
          }
          footer.appendChild(detail);
        }
        card.appendChild(footer);
      }

      container.appendChild(card);
    }
  }

  // ---------- 视图二：具体模型明细 ----------
  function mergeModelVariants(models) {
    const groups = new Map();
    const order = [];
    for (const m of models) {
      const match = m.label.match(/^(.+?)\s*\((Low|Medium|High|XHigh)\)$/i);
      const baseName = match ? match[1].trim() : m.label;
      const tier = match ? match[2] : '';
      const key = `${baseName}|${m.disabled ? '1' : '0'}`;

      if (!groups.has(key)) {
        const entry = {
          title: baseName,
          variants: tier ? [tier] : [],
          remainingFraction: m.remainingFraction,
          resetTime: m.resetTime,
          tagTitle: m.tagTitle,
          disabled: m.disabled,
        };
        groups.set(key, entry);
        order.push(entry);
      } else {
        const existing = groups.get(key);
        if (tier && !existing.variants.includes(tier)) existing.variants.push(tier);
        if (
          typeof m.remainingFraction === 'number' &&
          (existing.remainingFraction === null || m.remainingFraction < existing.remainingFraction)
        ) {
          existing.remainingFraction = m.remainingFraction;
        }
      }
    }
    const TIER_ORDER = { low: 1, medium: 2, high: 3, xhigh: 4 };
    for (const entry of order) {
      entry.variants.sort((a, b) => (TIER_ORDER[a.toLowerCase()] || 99) - (TIER_ORDER[b.toLowerCase()] || 99));
    }
    return order;
  }

  function renderModelCard(item) {
    const card = document.createElement('article');
    card.className = `model-card ${item.disabled ? 'is-disabled' : ''}`;

    const head = document.createElement('div');
    head.className = 'model-card-head';

    const nameEl = document.createElement('span');
    nameEl.className = 'model-name';
    nameEl.textContent = item.title;
    head.appendChild(nameEl);

    if (item.tagTitle) {
      const tag = document.createElement('span');
      tag.className = `tag-pill ${item.tagTitle.toLowerCase() === 'new' ? 'new' : ''}`;
      tag.textContent = item.tagTitle;
      head.appendChild(tag);
    }
    card.appendChild(head);

    if (STATE.groupVariants) {
      const vLine = document.createElement('div');
      vLine.className = 'variants-line';
      if (item.variants.length > 0) {
        vLine.textContent = `思考档位：${item.variants.join(' · ')}`;
      } else if (item.title.toLowerCase().includes('orchestrator')) {
        vLine.textContent = '模式：多代理编排';
      } else {
        vLine.textContent = '思考档位：默认';
      }
      card.appendChild(vLine);
    }

    const frac = item.remainingFraction;
    const tone = toneOf(frac);

    const metric = document.createElement('div');
    metric.className = 'model-metric';

    const leftBox = document.createElement('div');
    const pctEl = document.createElement('div');
    pctEl.className = `model-pct tone-${tone}`;
    pctEl.textContent = item.disabled ? '不可用' : formatPctPrecise(frac);
    leftBox.appendChild(pctEl);

    metric.appendChild(leftBox);
    if (!item.disabled) {
      metric.appendChild(createDonutSvg(frac));
    }
    card.appendChild(metric);

    const foot = document.createElement('div');
    foot.className = 'model-foot';
    const { countdown, exact } = formatReset(item.resetTime);
    const cdEl = document.createElement('span');
    cdEl.dataset.resetIso = item.resetTime || '';
    cdEl.textContent = item.disabled ? '当前套餐未开放' : countdown;
    const exEl = document.createElement('span');
    exEl.textContent = item.disabled ? '' : exact;
    foot.appendChild(cdEl);
    foot.appendChild(exEl);
    card.appendChild(foot);

    return card;
  }

  function renderModelsView(data) {
    const rawModels = data.models || [];
    const prepared = STATE.groupVariants
      ? mergeModelVariants(rawModels)
      : rawModels.map((m) => ({
          title: m.label,
          variants: [],
          remainingFraction: m.remainingFraction,
          resetTime: m.resetTime,
          tagTitle: m.tagTitle,
          disabled: m.disabled,
        }));

    const active = prepared.filter((c) => !c.disabled);
    const disabled = prepared.filter((c) => c.disabled);

    $('models-count-label').textContent = `共 ${active.length} 个可用模型`;
    const btnMode = $('btn-group-mode');
    btnMode.classList.toggle('active', STATE.groupVariants);
    btnMode.textContent = STATE.groupVariants ? '合并思考档位' : '展开全部档位';

    const grid = $('models-grid');
    grid.innerHTML = '';
    for (const item of active) {
      grid.appendChild(renderModelCard(item));
    }

    const disSec = $('disabled-section');
    const disBtn = $('btn-toggle-disabled');
    const disGrid = $('disabled-grid');
    if (disabled.length > 0) {
      disSec.classList.remove('hidden');
      disBtn.textContent = STATE.showDisabled
        ? `收起不可用模型 (${disabled.length})`
        : `显示不可用模型 (${disabled.length})`;
      disGrid.classList.toggle('hidden', !STATE.showDisabled);
      disGrid.innerHTML = '';
      if (STATE.showDisabled) {
        for (const item of disabled) {
          disGrid.appendChild(renderModelCard(item));
        }
      }
    } else {
      disSec.classList.add('hidden');
    }
  }

  // ---------- Google Colab 算力卡片 ----------
  function colabBalanceTone(balance) {
    if (typeof balance !== 'number' || !Number.isFinite(balance)) return 'muted';
    if (balance >= 80) return 'ok';
    if (balance >= 20) return 'warn';
    return 'danger';
  }

  function formatRemainingHours(balance, rate) {
    if (typeof balance !== 'number' || typeof rate !== 'number' || rate <= 0) return '';
    const hours = balance / rate;
    if (!Number.isFinite(hours) || hours < 0) return '';
    if (hours >= 1) return `约 ${hours.toFixed(1)} 小时`;
    return `约 ${Math.max(1, Math.round(hours * 60))} 分钟`;
  }

  function formatSyncClock(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function renderColabCard() {
    const sec = $('colab-section');
    if (!sec) return;
    sec.classList.toggle('hidden', STATE.view !== 'summary');
    sec.innerHTML = '';

    const colab = STATE.colab;
    const isOk = Boolean(colab && colab.ok);
    const isInitialLoading = STATE.colabLoading && !colab && !STATE.colabError;

    const card = document.createElement('article');
    card.className = 'group-card colab-card';

    // 卡片头
    const header = document.createElement('div');
    header.className = 'group-header';

    const titleArea = document.createElement('div');
    titleArea.className = 'group-title-area';

    const iconBox = document.createElement('span');
    iconBox.className = 'group-icon colab';
    iconBox.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2.5" y="3.5" width="11" height="9" rx="2" stroke="currentColor" stroke-width="1.4"/><path d="M5 7h6M5 9.5h3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
    titleArea.appendChild(iconBox);

    const textBox = document.createElement('div');
    textBox.className = 'group-title-text';

    const nameRow = document.createElement('div');
    nameRow.className = 'group-name-row colab-name-row';

    const nameEl = document.createElement('span');
    nameEl.className = 'group-name';
    nameEl.textContent = 'Google Colab 云端算力';
    nameRow.appendChild(nameEl);

    const statusPill = document.createElement('span');
    if (isInitialLoading) {
      statusPill.className = 'colab-status-pill is-idle';
      statusPill.textContent = '同步中…';
    } else if (isOk && colab.assignmentsCount > 0) {
      statusPill.className = 'colab-status-pill is-active';
      statusPill.innerHTML = `<span class="pulse-dot" aria-hidden="true"></span><span>${colab.assignmentsCount} 个运行中 · 计费中</span>`;
    } else if (isOk) {
      statusPill.className = 'colab-status-pill is-idle';
      statusPill.textContent = '● 未计费 · 0 运行中';
    } else {
      statusPill.className = 'colab-status-pill is-error';
      statusPill.textContent = '● 未连接';
    }
    nameRow.appendChild(statusPill);
    textBox.appendChild(nameRow);

    const descEl = document.createElement('div');
    descEl.className = 'group-desc';
    if (isInitialLoading) {
      descEl.textContent = '正在读取 Google Colab 计算单元与运行状态…';
    } else if (isOk) {
      const parts = [];
      if (colab.email) {
        const masked = maskEmailAddr(colab.email);
        const sameAsMain =
          STATE.data?.account?.email &&
          STATE.data.account.email.toLowerCase() === colab.email.toLowerCase();
        parts.push(`绑定账号：${masked}${sameAsMain ? '（同主账号）' : ''}`);
      }
      if (colab.fetchedAt) {
        parts.push(`同步于 ${formatSyncClock(colab.fetchedAt)}`);
      }
      descEl.textContent = parts.join(' · ') || 'Google Colab 算力配额';
    } else {
      descEl.textContent = 'Colab CLI 状态待连接';
    }
    textBox.appendChild(descEl);

    titleArea.appendChild(textBox);
    header.appendChild(titleArea);
    card.appendChild(header);

    // 核心额度与运行状况主体
    if (isOk) {
      const balance = Number(colab.currentBalance || 0);
      const rate = Number(colab.consumptionRateHourly || 0);
      const refCap = Math.max(200, Math.ceil(balance / 100) * 100);
      const frac = Math.max(0, Math.min(1, balance / refCap));
      const tone = colabBalanceTone(balance);

      const list = document.createElement('div');
      list.className = 'buckets-list';

      const row = document.createElement('div');
      row.className = 'bucket-row';

      const left = document.createElement('div');
      left.className = 'bucket-left';

      const lblRow = document.createElement('div');
      lblRow.className = 'bucket-label-row';
      const badge = document.createElement('span');
      badge.className = 'window-badge window-colab';
      badge.textContent = '计算单元';
      const titleEl = document.createElement('span');
      titleEl.className = 'bucket-title';
      titleEl.textContent = '剩余 Compute Units';
      lblRow.appendChild(badge);
      lblRow.appendChild(titleEl);
      left.appendChild(lblRow);

      const cdRow = document.createElement('div');
      cdRow.className = 'bucket-countdown-row';
      const cdEl = document.createElement('span');
      cdEl.className = 'bucket-countdown';
      if (rate > 0) {
        const remainStr = formatRemainingHours(balance, rate);
        cdEl.textContent = `当前消耗 ${rate.toFixed(2)} CU/h`;
        cdRow.appendChild(cdEl);
        if (remainStr) {
          const estEl = document.createElement('span');
          estEl.textContent = `· 预计还可运行 ${remainStr}`;
          cdRow.appendChild(estEl);
        }
      } else {
        cdEl.textContent = '当前消耗 0.00 CU/h';
        cdRow.appendChild(cdEl);
        const idleNote = document.createElement('span');
        idleNote.textContent = '· 无计费中的云端实例';
        cdRow.appendChild(idleNote);
      }
      left.appendChild(cdRow);

      const barTrack = document.createElement('div');
      barTrack.className = 'bucket-bar-track';
      barTrack.title = `参考刻度 ${refCap} CU（精确余额 ${balance.toFixed(3)} CU）`;
      const barFill = document.createElement('div');
      barFill.className = `bucket-bar-fill fill-${tone}`;
      barFill.style.width = `${(frac * 100).toFixed(1)}%`;
      barTrack.appendChild(barFill);
      left.appendChild(barTrack);

      const right = document.createElement('div');
      right.className = 'bucket-right';

      const pctBox = document.createElement('div');
      pctBox.className = 'bucket-pct-box';
      const pctEl = document.createElement('div');
      pctEl.className = `bucket-pct tone-${tone}`;
      pctEl.textContent = balance.toFixed(2);
      pctEl.title = `精确余额：${balance.toFixed(3)} CU（参考刻度 ${refCap} CU）`;
      const subEl = document.createElement('div');
      subEl.className = 'bucket-pct-sub';
      subEl.textContent = 'CU';
      pctBox.appendChild(pctEl);
      pctBox.appendChild(subEl);

      right.appendChild(pctBox);
      right.appendChild(createDonutSvg(frac, tone));

      row.appendChild(left);
      row.appendChild(right);
      list.appendChild(row);
      card.appendChild(list);

      // 活跃运行时详情区
      const runtimeBlock = document.createElement('div');
      runtimeBlock.className = 'colab-runtime-block';
      const assignments = Array.isArray(colab.assignments) ? colab.assignments : [];

      if (assignments.length === 0) {
        const emptyBar = document.createElement('div');
        emptyBar.className = 'colab-empty-runtime';
        emptyBar.textContent = '当前无活跃云端运行时 · 随时可通过 colab CLI 按需申请 GPU';
        runtimeBlock.appendChild(emptyBar);
      } else {
        const sessList = document.createElement('div');
        sessList.className = 'colab-sessions-list';

        for (const s of assignments) {
          const item = document.createElement('div');
          item.className = 'colab-session-item';

          const top = document.createElement('div');
          top.className = 'colab-session-top';

          const titleWrap = document.createElement('div');
          titleWrap.className = 'colab-session-title-wrap';

          const sessName = document.createElement('span');
          sessName.className = 'colab-session-name';
          sessName.textContent = s.name || '外部 / 网页端会话';
          titleWrap.appendChild(sessName);

          const srcPill = document.createElement('span');
          srcPill.className = `tag-pill ${s.managedByCli ? 'new' : ''}`;
          srcPill.textContent = s.managedByCli ? 'CLI' : '远端';
          titleWrap.appendChild(srcPill);

          const hwPill = document.createElement('span');
          hwPill.className = 'tag-pill';
          hwPill.textContent = [s.accelerator, s.machineShape].filter(Boolean).join(' · ');
          titleWrap.appendChild(hwPill);

          top.appendChild(titleWrap);

          const stPill = document.createElement('span');
          if (s.status === 'BUSY') {
            stPill.className = 'colab-rt-state is-busy';
            stPill.textContent = s.runningTask ? `BUSY · ${s.runningTask}` : 'BUSY 运行中';
          } else if (s.status === 'IDLE') {
            stPill.className = 'colab-rt-state is-idle-warn';
            stPill.textContent = 'IDLE（空闲仍在计费）';
          } else {
            stPill.className = 'colab-rt-state is-remote';
            stPill.textContent = '运行中';
          }
          top.appendChild(stPill);
          item.appendChild(top);

          const meta = document.createElement('div');
          meta.className = 'colab-session-meta';

          const metaText = document.createElement('span');
          metaText.className = 'colab-session-meta-text';
          const shortEp =
            s.endpoint && s.endpoint.length > 18 ? `${s.endpoint.slice(0, 16)}…` : s.endpoint || '';
          const metaParts = [];
          if (shortEp) metaParts.push(`节点 ${shortEp}`);
          if (s.lastExecution?.file) {
            metaParts.push(`最近运行 ${s.lastExecution.file}`);
          }
          metaText.textContent = metaParts.join(' · ') || '活跃运行时';
          if (s.endpoint) metaText.title = `Endpoint: ${s.endpoint}`;
          meta.appendChild(metaText);

          if (s.managedByCli && s.name) {
            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'copy-cmd-btn';
            copyBtn.textContent = '复制停机命令';
            copyBtn.title = `复制 colab stop -s ${s.name}`;
            copyBtn.addEventListener('click', async () => {
              const ok = await copyText(`colab stop -s ${s.name}`);
              copyBtn.textContent = ok ? '已复制 ✓' : `colab stop -s ${s.name}`;
              setTimeout(() => {
                copyBtn.textContent = '复制停机命令';
              }, 1600);
            });
            meta.appendChild(copyBtn);
          }

          item.appendChild(meta);
          sessList.appendChild(item);
        }

        runtimeBlock.appendChild(sessList);
      }

      card.appendChild(runtimeBlock);

      // 账号可用 GPU / TPU 配额脚标
      const gpus = Array.isArray(colab.eligibleGpus) ? colab.eligibleGpus : [];
      const tpus = Array.isArray(colab.eligibleTpus) ? colab.eligibleTpus : [];
      const blocked = Array.isArray(colab.ineligibleGpus) ? colab.ineligibleGpus : [];

      if (gpus.length > 0 || tpus.length > 0 || blocked.length > 0) {
        const footer = document.createElement('div');
        footer.className = 'group-footer';
        const hwRow = document.createElement('div');
        hwRow.className = 'colab-hw-row';

        const hwLabel = document.createElement('span');
        hwLabel.className = 'colab-hw-label';
        hwLabel.textContent = '可用算力配额';
        hwRow.appendChild(hwLabel);

        for (const gpu of gpus) {
          const chip = document.createElement('span');
          chip.className = 'hw-chip is-gpu';
          chip.title = `当前套餐可申请 ${gpu} GPU`;
          chip.innerHTML = `<span class="hw-dot" aria-hidden="true"></span><span>${esc(gpu)}</span>`;
          hwRow.appendChild(chip);
        }

        for (const tpu of tpus) {
          const chip = document.createElement('span');
          chip.className = 'hw-chip is-tpu';
          chip.title = `当前套餐可申请 ${tpu} TPU`;
          chip.innerHTML = `<span class="hw-dot" aria-hidden="true"></span><span>TPU ${esc(tpu)}</span>`;
          hwRow.appendChild(chip);
        }

        for (const bGpu of blocked) {
          const chip = document.createElement('span');
          chip.className = 'hw-chip is-ineligible';
          chip.title = `当前订阅档位暂未开放 ${bGpu}`;
          chip.textContent = `${bGpu} 未开放`;
          hwRow.appendChild(chip);
        }

        footer.appendChild(hwRow);
        card.appendChild(footer);
      }
    } else if (!isInitialLoading) {
      const errMsg = STATE.colabError || colab?.error || '未能获取 Google Colab 状态。';
      const errBox = document.createElement('div');
      errBox.className = 'colab-fallback-box';

      const msgEl = document.createElement('div');
      msgEl.className = 'colab-fallback-msg';
      msgEl.textContent = errMsg;
      errBox.appendChild(msgEl);

      const actRow = document.createElement('div');
      actRow.className = 'colab-fallback-actions';
      const tipEl = document.createElement('span');
      tipEl.className = 'colab-fallback-tip';
      tipEl.textContent = '提示：可在终端运行 `colab usage` 验证授权后重试';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'pill-btn';
      retryBtn.textContent = STATE.colabLoading ? '重试中…' : '立即重试';
      retryBtn.disabled = STATE.colabLoading;
      retryBtn.addEventListener('click', () => refreshColab(true));

      actRow.appendChild(tipEl);
      actRow.appendChild(retryBtn);
      errBox.appendChild(actRow);
      card.appendChild(errBox);
    }

    sec.appendChild(card);
  }

  function formatFlowSourceLabel(src) {
    if (src === 'manual') return '手动校准';
    if (src === 'estimated') return '本地估算';
    return '内置浏览器同步';
  }

  function renderFlowCard() {
    const sec = $('flow-section');
    if (!sec) return;
    sec.classList.toggle('hidden', STATE.view !== 'summary');
    sec.innerHTML = '';

    const flow = STATE.flow;
    const isOk = Boolean(flow && flow.ok && flow.available);

    const card = document.createElement('article');
    card.className = 'group-card flow-card';

    const header = document.createElement('div');
    header.className = 'group-header';

    const titleArea = document.createElement('div');
    titleArea.className = 'group-title-area';

    const iconBox = document.createElement('span');
    iconBox.className = 'group-icon flow';
    iconBox.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2.2" y="3.2" width="11.6" height="9.6" rx="2.2" stroke="currentColor" stroke-width="1.35"/><path d="M6.4 5.8L10.6 8L6.4 10.2V5.8Z" fill="currentColor"/></svg>';
    titleArea.appendChild(iconBox);

    const textBox = document.createElement('div');
    textBox.className = 'group-title-text';

    const nameRow = document.createElement('div');
    nameRow.className = 'group-name-row colab-name-row';

    const nameEl = document.createElement('span');
    nameEl.className = 'group-name';
    nameEl.textContent = 'Google Flow 创作积分';
    nameRow.appendChild(nameEl);

    const statusPill = document.createElement('span');
    if (STATE.flowLoading && !flow) {
      statusPill.className = 'colab-status-pill is-idle';
      statusPill.textContent = '读取中…';
    } else if (isOk) {
      statusPill.className = 'colab-status-pill is-idle';
      statusPill.textContent = `● ${formatFlowSourceLabel(flow.source)}`;
    } else {
      statusPill.className = 'colab-status-pill is-error';
      statusPill.textContent = '● 待同步';
    }
    nameRow.appendChild(statusPill);
    textBox.appendChild(nameRow);

    const descEl = document.createElement('div');
    descEl.className = 'group-desc';
    if (isOk) {
      const parts = [];
      if (flow.observedAt) parts.push(`记录于 ${formatSyncClock(flow.observedAt)}`);
      if (flow.resetDate) parts.push(`重置日 ${flow.resetDate}`);
      descEl.textContent = parts.join(' · ') || '本地合规快照（仅随官方浏览器操作更新）';
    } else {
      descEl.textContent = '纯本地读取 Flow Studio 快照，无后台抓包请求';
    }
    textBox.appendChild(descEl);

    titleArea.appendChild(textBox);
    header.appendChild(titleArea);
    card.appendChild(header);

    if (isOk) {
      const rem = Number(flow.remaining || 0);
      const total = typeof flow.total === 'number' && flow.total > 0 ? flow.total : null;
      const frac = total ? Math.max(0, Math.min(1, rem / total)) : 1;
      const tone = total ? (frac <= 0.15 ? 'danger' : frac <= 0.35 ? 'warn' : 'ok') : 'ok';

      const list = document.createElement('div');
      list.className = 'buckets-list';

      const row = document.createElement('div');
      row.className = 'bucket-row';

      const left = document.createElement('div');
      left.className = 'bucket-left';

      const lblRow = document.createElement('div');
      lblRow.className = 'bucket-label-row';
      const badge = document.createElement('span');
      badge.className = 'window-badge window-flow';
      badge.textContent = 'Flow 积分';
      const titleEl = document.createElement('span');
      titleEl.className = 'bucket-title';
      titleEl.textContent = total ? `剩余 ${rem} / ${total} 积分` : `当前剩余 ${rem} 积分`;
      lblRow.appendChild(badge);
      lblRow.appendChild(titleEl);
      left.appendChild(lblRow);

      const subRow = document.createElement('div');
      subRow.className = 'bucket-countdown-row';
      const subText = document.createElement('span');
      subText.className = 'bucket-countdown';
      const usedCycle = Number(flow.usedThisCycle || 0);
      subText.textContent =
        usedCycle > 0
          ? `本周期已记录消耗 ${usedCycle} 积分`
          : '在内置浏览器操作 flow.google 后自动更新';
      subRow.appendChild(subText);
      left.appendChild(subRow);

      const barTrack = document.createElement('div');
      barTrack.className = 'bucket-bar-track';
      const barFill = document.createElement('div');
      barFill.className = `bucket-bar-fill fill-${tone}`;
      barFill.style.width = `${(frac * 100).toFixed(1)}%`;
      barTrack.appendChild(barFill);
      left.appendChild(barTrack);

      const right = document.createElement('div');
      right.className = 'bucket-right';

      const pctBox = document.createElement('div');
      pctBox.className = 'bucket-pct-box';
      const pctEl = document.createElement('div');
      pctEl.className = `bucket-pct tone-${tone}`;
      pctEl.textContent = String(rem);
      const subEl = document.createElement('div');
      subEl.className = 'bucket-pct-sub';
      subEl.textContent = total ? `${Math.round(frac * 100)}%` : 'Credits';
      pctBox.appendChild(pctEl);
      pctBox.appendChild(subEl);

      right.appendChild(pctBox);
      right.appendChild(createDonutSvg(frac, tone));

      row.appendChild(left);
      row.appendChild(right);
      list.appendChild(row);
      card.appendChild(list);

      const entries = Array.isArray(flow.recentEntries) ? flow.recentEntries : [];
      const footer = document.createElement('div');
      footer.className = 'group-footer flow-footer';

      const leftActs = document.createElement('div');
      leftActs.className = 'flow-footer-left';
      if (entries.length > 0) {
        const togBtn = document.createElement('button');
        togBtn.type = 'button';
        togBtn.className = 'copy-cmd-btn';
        togBtn.textContent = STATE.flowExpanded ? '收起消耗记录' : `最近消耗 (${entries.length})`;
        togBtn.addEventListener('click', () => {
          STATE.flowExpanded = !STATE.flowExpanded;
          renderFlowCard();
        });
        leftActs.appendChild(togBtn);
      } else {
        const hint = document.createElement('span');
        hint.className = 'colab-fallback-tip';
        hint.textContent = '可通过 Flow Studio 看板随时校准余额';
        leftActs.appendChild(hint);
      }

      const syncPromptBtn = document.createElement('button');
      syncPromptBtn.type = 'button';
      syncPromptBtn.className = 'copy-cmd-btn';
      syncPromptBtn.textContent = '复制核对提示词';
      syncPromptBtn.addEventListener('click', async () => {
        const promptText = '请在内置浏览器打开 flow.google 查看我当前的剩余 Flow 积分，并调用 flow_record_credits 同步快照。';
        const ok = await copyText(promptText);
        syncPromptBtn.textContent = ok ? '已复制 ✓' : '复制失败';
        setTimeout(() => {
          syncPromptBtn.textContent = '复制核对提示词';
        }, 1600);
      });

      footer.appendChild(leftActs);
      footer.appendChild(syncPromptBtn);
      card.appendChild(footer);

      if (STATE.flowExpanded && entries.length > 0) {
        const ledger = document.createElement('div');
        ledger.className = 'flow-ledger';
        for (const item of entries) {
          const li = document.createElement('div');
          li.className = 'flow-ledger-item';
          const noteEl = document.createElement('span');
          noteEl.textContent = item.note || '积分记录';
          const rightEl = document.createElement('span');
          rightEl.className = 'flow-ledger-meta';
          const deltaText = typeof item.delta === 'number' && item.delta > 0 ? `-${item.delta} · ` : '';
          rightEl.textContent = `${deltaText}余 ${item.remainingAfter ?? '--'} · ${formatSyncClock(item.at)}`;
          li.appendChild(noteEl);
          li.appendChild(rightEl);
          ledger.appendChild(li);
        }
        card.appendChild(ledger);
      }
    } else {
      const box = document.createElement('div');
      box.className = 'colab-fallback-box';
      const msg = document.createElement('div');
      msg.className = 'colab-fallback-msg';
      msg.textContent =
        STATE.flowError ||
        '尚未记录 Google Flow 积分。当 Agent 通过内置浏览器操作 flow.google，或在 Flow Studio 看板手动校准余额后，此处会自动显示。';
      box.appendChild(msg);

      const actRow = document.createElement('div');
      actRow.className = 'colab-fallback-actions';
      const tip = document.createElement('span');
      tip.className = 'colab-fallback-tip';
      tip.textContent = '绝对合规：不抓包、不读取浏览器 Cookie';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'pill-btn';
      copyBtn.textContent = '复制核对提示词';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(
          '请在内置浏览器打开 flow.google 查看当前剩余 Flow 积分，并调用 flow_record_credits 同步快照。'
        );
        copyBtn.textContent = ok ? '已复制 ✓' : '复制失败';
        setTimeout(() => {
          copyBtn.textContent = '复制核对提示词';
        }, 1600);
      });
      actRow.appendChild(tip);
      actRow.appendChild(copyBtn);
      box.appendChild(actRow);
      card.appendChild(box);
    }

    sec.appendChild(card);
  }

  // ---------- 顶部当前对话实时遥测卡 ----------
  function buildMonotoneSplinePath(pts) {
    const n = pts.length;
    if (n < 2) return '';
    const dx = new Array(n - 1);
    const secants = new Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
      dx[i] = pts[i + 1].x - pts[i].x;
      secants[i] = dx[i] !== 0 ? (pts[i + 1].y - pts[i].y) / dx[i] : 0;
    }

    const m = new Array(n);
    m[0] = secants[0];
    m[n - 1] = secants[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (
        secants[i - 1] === 0 ||
        secants[i] === 0 ||
        (secants[i - 1] > 0) !== (secants[i] > 0)
      ) {
        m[i] = 0;
      } else {
        m[i] = (secants[i - 1] + secants[i]) / 2;
      }
    }

    for (let i = 0; i < n - 1; i++) {
      const s = secants[i];
      if (s === 0) {
        m[i] = 0;
        m[i + 1] = 0;
        continue;
      }
      const alpha = m[i] / s;
      const beta = m[i + 1] / s;
      const sq = alpha * alpha + beta * beta;
      if (sq > 9) {
        const tau = 3 / Math.sqrt(sq);
        m[i] = tau * alpha * s;
        m[i + 1] = tau * beta * s;
      }
    }

    const cmds = [`M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`];
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3;
      const cp1x = pts[i].x + h;
      const cp1y = pts[i].y + m[i] * h;
      const cp2x = pts[i + 1].x - h;
      const cp2y = pts[i + 1].y - m[i + 1] * h;
      cmds.push(
        `C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${pts[i + 1].x.toFixed(1)},${pts[i + 1].y.toFixed(1)}`
      );
    }
    return cmds.join(' ');
  }

  function renderDailyTokenChart(activity) {
    const days = Array.isArray(activity?.last15Days) ? activity.last15Days : [];
    const total15 = Number(activity?.last15TotalTokens || 0);
    const max15 = Math.max(1, Number(activity?.last15MaxTokens || 0));

    const W = 360;
    const H = 76;
    const padTop = 6;
    const padBot = 3;
    const usableH = H - padTop - padBot;
    const count = Math.max(days.length, 15);
    const slotW = W / count;
    const barW = Math.max(8, Math.min(16, slotW - 5));
    const trendPts = [];

    const bars = days
      .map((d, idx) => {
        const cx = idx * slotW + slotW / 2;
        const x = idx * slotW + (slotW - barW) / 2;
        if (!d.totalTokens) {
          trendPts.push({ x: cx, y: H - padBot });
          const tip = `${d.date}${d.isToday ? ' (今天)' : ''}：无消耗记录`;
          return `<g><title>${esc(tip)}</title><rect x="${x.toFixed(1)}" y="${H - padBot - 2}" width="${barW.toFixed(1)}" height="2" rx="1" fill="var(--border-col)" opacity="0.55"/></g>`;
        }

        const totalH = Math.max(3, Math.round((d.totalTokens / max15) * usableH));
        const newH =
          d.newAndOutputTokens > 0
            ? Math.max(2, Math.min(totalH, Math.round((d.newAndOutputTokens / max15) * usableH)))
            : 0;
        const cacheH = Math.max(0, totalH - newH);
        const topY = H - padBot - totalH;
        const newY = H - padBot - newH;
        trendPts.push({ x: cx, y: topY });

        const tip = `${d.date}${d.isToday ? ' (今天)' : ''}：总计 ${formatTokensShort(d.totalTokens)}（新增+输出 ${formatTokensShort(d.newAndOutputTokens)} · 缓存读取 ${formatTokensShort(d.cacheRead)} · ${d.steps}步/${d.conversations}对话）`;
        const todayRing = d.isToday
          ? `<rect x="${(x - 1).toFixed(1)}" y="${(topY - 1).toFixed(1)}" width="${(barW + 2).toFixed(1)}" height="${totalH + 2}" rx="2.5" fill="none" stroke="var(--accent-col)" stroke-width="1" opacity="0.65"/>`
          : '';
        const cacheRect =
          cacheH > 0
            ? `<rect x="${x.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${cacheH}" rx="1.5" fill="var(--ok)" opacity="0.62"/>`
            : '';
        const newRect =
          newH > 0
            ? `<rect x="${x.toFixed(1)}" y="${newY.toFixed(1)}" width="${barW.toFixed(1)}" height="${newH}" rx="1.5" fill="var(--accent-col)" opacity="0.92"/>`
            : '';
        return `<g><title>${esc(tip)}</title>${cacheRect}${newRect}${todayRing}</g>`;
      })
      .join('');

    const trendPathD =
      activity?.last15MaxTokens > 0 && trendPts.length >= 2
        ? buildMonotoneSplinePath(trendPts)
        : '';
    const trendPath = trendPathD
      ? `<path d="${trendPathD}" fill="none" stroke="var(--warn)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" opacity="0.92" pointer-events="none"/>`
      : '';

    const peakLine =
      activity?.last15MaxTokens > 0
        ? `<line x1="0" y1="${padTop}" x2="${W}" y2="${padTop}" stroke="var(--border-col)" stroke-width="0.9" stroke-dasharray="3 3"/>`
        : '';

    const metaSummary =
      activity?.last15MaxTokens > 0
        ? `共 ${formatTokensShort(total15)} · 峰值 ${formatTokensShort(activity.last15MaxTokens)}`
        : `共 ${formatTokensShort(total15)}`;

    const firstLbl = days[0]?.shortLabel || '';
    const midLbl = days[Math.floor(days.length / 2)]?.shortLabel || '';
    const lastLbl = days.length ? `今天 ${days[days.length - 1].shortLabel}` : '';

    return `
      <div class="telemetry-bar-card">
        <div class="telemetry-chart-head">
          <span class="telemetry-chart-title">近 15 天 Token</span>
          <span class="telemetry-chart-meta">${esc(metaSummary)}</span>
          <span class="telemetry-chart-legend">
            <span class="telemetry-legend-item"><i class="telemetry-legend-swatch" style="background:var(--accent-col)"></i>新增/输出</span>
            <span class="telemetry-legend-item"><i class="telemetry-legend-swatch" style="background:var(--ok);opacity:0.75"></i>缓存读取</span>
            <span class="telemetry-legend-item"><i class="telemetry-legend-line" style="background:var(--warn)"></i>趋势</span>
          </span>
        </div>
        <svg class="telemetry-daily-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="过去 15 天每日 Token 消耗柱状图与趋势曲线">
          ${peakLine}
          <line x1="0" y1="${H - padBot}" x2="${W}" y2="${H - padBot}" stroke="var(--border-col)" stroke-width="1"/>
          ${bars}
          ${trendPath}
        </svg>
        <div class="telemetry-axis-row">
          <span>${esc(firstLbl)}</span>
          <span>${esc(midLbl)}</span>
          <span>${esc(lastLbl)}</span>
        </div>
      </div>
    `;
  }

  const DEFAULT_HEATMAP_THRESHOLDS = [15_000_000, 50_000_000, 100_000_000];
  const HEATMAP_LEVEL_LABELS = ['无开发', '轻度', '常规', '高强度', '峰值'];

  /** 将热力图阈值格式化为整洁档位标签（如 15M、50M、100M） */
  function formatTierBound(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) {
      const m = num / 1_000_000;
      return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
    }
    if (num >= 1_000) {
      const k = num / 1_000;
      return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
    }
    return String(num);
  }

  /** 解析单日热力图等级：优先使用后端返回阈值对应的等级，未重启旧进程时用默认阈值兜底计算 */
  function resolveHeatmapLevel(d, thresholds, hasServerThresholds) {
    if (hasServerThresholds) return Number(d.level || 0);
    const tokens = Math.max(0, Number(d?.totalTokens) || 0);
    const steps = Math.max(0, Number(d?.steps) || 0);
    if (tokens <= 0 && steps <= 0) return 0;
    const [t1, t2, t3] = thresholds;
    if (tokens < t1) return 1;
    if (tokens < t2) return 2;
    if (tokens < t3) return 3;
    return 4;
  }

  function shiftMonthKey(year, month, delta) {
    const d = new Date(year, month - 1 + delta, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  function renderMonthHeatmap(activity) {
    const cm = activity?.currentMonth;
    if (!cm) return '';

    const hasServerThresholds = Array.isArray(cm.levelThresholds) && cm.levelThresholds.length === 3;
    const thresholds = hasServerThresholds ? cm.levelThresholds : DEFAULT_HEATMAP_THRESHOLDS;
    const [b1, b2, b3] = thresholds.map(formatTierBound);

    const nowDate = new Date();
    const nowYear = nowDate.getFullYear();
    const nowMonth = nowDate.getMonth() + 1;
    const currentMonthKey =
      cm.currentMonthKey || `${nowYear}-${String(nowMonth).padStart(2, '0')}`;
    const viewYear = Number(cm.year) || nowYear;
    const viewMonth = Number(cm.month) || nowMonth;
    const monthKey = cm.monthKey || `${viewYear}-${String(viewMonth).padStart(2, '0')}`;
    const isCurrentMonth =
      typeof cm.isCurrentMonth === 'boolean' ? cm.isCurrentMonth : monthKey === currentMonthKey;
    const canGoPrev =
      typeof cm.canGoPrev === 'boolean' ? cm.canGoPrev : viewYear > 2020 || viewMonth > 1;
    const canGoNext = typeof cm.canGoNext === 'boolean' ? cm.canGoNext : !isCurrentMonth;
    const prevKey = cm.prevMonthKey || (canGoPrev ? shiftMonthKey(viewYear, viewMonth, -1) : '');
    const nextKey = cm.nextMonthKey || (canGoNext ? shiftMonthKey(viewYear, viewMonth, 1) : '');
    const monthLabel =
      viewYear === nowYear ? `${viewMonth}月` : `${String(viewYear).slice(-2)}/${viewMonth}月`;
    const monthTotal = Number.isFinite(Number(cm.totalTokens)) ? Number(cm.totalTokens) : null;
    const monthTotalHint = monthTotal !== null ? ` · 累计 ${formatTokensShort(monthTotal)}` : '';
    const monthBtnTitle = isCurrentMonth
      ? `${viewYear}年${viewMonth}月（本月${monthTotalHint}）`
      : `${viewYear}年${viewMonth}月${monthTotalHint}（点击回到本月）`;
    const metaTip = `${viewYear}年${viewMonth}月活跃 ${cm.activeDays}/${cm.elapsedDays} 天${monthTotalHint}`;

    const spacers = Array.from({ length: cm.firstWeekdayMon0 || 0 }, () => '<span class="hm-spacer" aria-hidden="true"></span>').join('');
    const cells = (cm.days || [])
      .map((d) => {
        const lvl = resolveHeatmapLevel(d, thresholds, hasServerThresholds);
        const cls = ['hm-cell', `hm-l${lvl}`];
        if (d.isToday) cls.push('is-today');
        if (d.isFuture) cls.push('is-future');
        const lvlLabel = HEATMAP_LEVEL_LABELS[lvl] || '活跃';
        const tip = d.isFuture
          ? `${d.date}：未到日期`
          : lvl > 0
            ? `${d.date}${d.isToday ? ' (今天)' : ''}：消耗 ${formatTokensShort(d.totalTokens)}（${lvlLabel} · ${d.steps}步/${d.conversations}对话）`
            : `${d.date}${d.isToday ? ' (今天)' : ''}：无开发记录`;
        return `<span class="${cls.join(' ')}" title="${esc(tip)}"></span>`;
      })
      .join('');

    return `
      <div class="telemetry-heatmap-card">
        <div class="telemetry-chart-head hm-head">
          <div class="hm-month-nav">
            <button type="button" class="hm-nav-btn" data-hm-month="${esc(prevKey)}" ${canGoPrev ? '' : 'disabled'} title="${canGoPrev ? `上个月（${esc(prevKey)}）` : '已是最早月份'}" aria-label="上个月">&lsaquo;</button>
            <button type="button" class="hm-month-btn${isCurrentMonth ? '' : ' is-history'}" data-hm-month="__current__" ${isCurrentMonth ? 'disabled' : ''} title="${esc(monthBtnTitle)}">${esc(monthLabel)}</button>
            <button type="button" class="hm-nav-btn" data-hm-month="${esc(nextKey)}" ${canGoNext ? '' : 'disabled'} title="${canGoNext ? `下个月（${esc(nextKey)}）` : '已是最新月份'}" aria-label="下个月">&rsaquo;</button>
          </div>
          <span class="telemetry-chart-meta" title="${esc(metaTip)}">${cm.activeDays}/${cm.elapsedDays}天</span>
        </div>
        <div class="telemetry-weekdays" aria-hidden="true">
          <span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span>
        </div>
        <div class="telemetry-heatmap-grid" aria-label="${viewYear}年${viewMonth}月开发热力图">
          ${spacers}${cells}
        </div>
        <div class="hm-legend-row" aria-label="活跃度阶梯图例">
          <span>少</span>
          <i class="hm-legend-cell hm-l0" title="无开发记录"></i>
          <i class="hm-legend-cell hm-l1" title="轻度：&lt; ${esc(b1)}"></i>
          <i class="hm-legend-cell hm-l2" title="常规：${esc(b1)} – ${esc(b2)}"></i>
          <i class="hm-legend-cell hm-l3" title="高强度：${esc(b2)} – ${esc(b3)}"></i>
          <i class="hm-legend-cell hm-l4" title="峰值：≥ ${esc(b3)}"></i>
          <span>多</span>
        </div>
      </div>
    `;
  }

  /** 计算遥测卡片渲染签名（排除纯时钟类字段，避免无数据变化时重建 DOM） */
  function computeTelemetryRenderSig() {
    const t = STATE.telemetry;
    const a = STATE.activity;
    const steps = Array.isArray(t?.recentSteps) ? t.recentSteps : [];
    const firstStep = steps[0] || null;
    const lastStep = steps.length ? steps[steps.length - 1] : null;
    return JSON.stringify({
      expanded: !!STATE.telemetryExpanded,
      tErr: STATE.telemetryError || null,
      tLoading: !!(STATE.telemetryLoading && !t),
      aErr: STATE.activityError || null,
      selectedMonth: STATE.selectedHeatmapMonth || null,
      convId: t?.conversationId || null,
      resolvedBy: t?.resolvedBy || null,
      empty: !!t?.empty,
      hasHookTiming: !!t?.hasHookTiming,
      contextAlert: t?.contextAlert || null,
      modelInfo: t?.modelInfo || null,
      latest: t?.latest || null,
      session: t?.session || null,
      inProgress: t?.inProgress
        ? { startedAt: t.inProgress.startedAt || null, model: t.inProgress.model || null }
        : null,
      stepsLen: steps.length,
      firstStepIdx: firstStep?.stepIndex ?? null,
      lastStep: lastStep
        ? {
            idx: lastStep.stepIndex ?? null,
            status: lastStep.status ?? null,
            out: lastStep.outputTokens ?? null,
          }
        : null,
      activity: a
        ? {
            total: a.last15TotalTokens ?? null,
            max: a.last15MaxTokens ?? null,
            year: a.currentMonth?.year ?? null,
            month: a.currentMonth?.month ?? null,
            activeDays: a.currentMonth?.activeDays ?? null,
            elapsedDays: a.currentMonth?.elapsedDays ?? null,
            todayDay: a.currentMonth?.todayDay ?? null,
            maxDayTokens: a.currentMonth?.maxDayTokens ?? null,
            totalMonthTokens: a.currentMonth?.totalTokens ?? null,
            todayTokens: a.last15Days?.[14]?.totalTokens ?? null,
            levelThresholds: a.currentMonth?.levelThresholds ?? null,
          }
        : null,
    });
  }

  function renderContextBreakdownCard(latest, ctxFrac) {
    const bd = latest?.contextBreakdown;
    if (!bd) return null;

    const maxTokens = bd.maxTokens > 0 ? bd.maxTokens : latest.contextWindowTokens || 0;
    const instrPct = maxTokens > 0 ? Math.max(0, Math.min(100, (bd.instructionsTokens / maxTokens) * 100)) : 0;
    const convPct =
      maxTokens > 0 ? Math.max(0, Math.min(100 - instrPct, (bd.conversationTokens / maxTokens) * 100)) : 0;
    const freeTokens =
      typeof bd.freeTokens === 'number'
        ? bd.freeTokens
        : maxTokens > 0
          ? Math.max(0, maxTokens - bd.usedTokens)
          : 0;
    const cTone = contextTone(ctxFrac);

    const card = document.createElement('div');
    card.className = 'ctx-breakdown-card';

    const head = document.createElement('div');
    head.className = 'ctx-breakdown-head';
    head.innerHTML = `
      <span class="ctx-breakdown-title">上下文窗口构成</span>
      <span class="ctx-breakdown-meta">${esc(formatTokensShort(bd.usedTokens))} / ${esc(formatWindowCap(maxTokens))} tokens · ${esc(formatPctInt(ctxFrac))}</span>
    `;
    card.appendChild(head);

    const bar = document.createElement('div');
    bar.className = 'ctx-breakdown-bar';
    bar.innerHTML = `
      <div class="ctx-bd-seg seg-instr" style="width:${instrPct.toFixed(2)}%" title="指令与工具：${bd.instructionsTokens.toLocaleString()} tokens"></div>
      <div class="ctx-bd-seg seg-conv fill-${cTone}" style="width:${convPct.toFixed(2)}%" title="对话历史：${bd.conversationTokens.toLocaleString()} tokens"></div>
    `;
    card.appendChild(bar);

    const rows = document.createElement('div');
    rows.className = 'ctx-breakdown-rows';
    const items = [
      {
        dotCls: 'is-instr',
        label: '指令与工具',
        val: bd.instructionsTokens,
        tip: `系统提示词、工具 schema、Rules、Skills 与 MCP：${bd.instructionsTokens.toLocaleString()} tokens`,
      },
      {
        dotCls: `is-conv tone-${cTone}`,
        label: '对话历史',
        val: bd.conversationTokens,
        tip: `用户消息、助手可见回复与工具结果：${bd.conversationTokens.toLocaleString()} tokens`,
      },
      {
        dotCls: 'is-free',
        label: '可用空间',
        val: freeTokens,
        tip: `距离当前窗口上限剩余：${freeTokens.toLocaleString()} tokens`,
      },
    ];
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'ctx-bd-row';
      row.title = item.tip;
      row.innerHTML = `
        <span class="ctx-bd-label"><i class="ctx-bd-dot ${item.dotCls}" aria-hidden="true"></i><span>${esc(item.label)}</span></span>
        <span class="ctx-bd-val">${esc(formatTokensShort(item.val))}</span>
      `;
      rows.appendChild(row);
    }
    card.appendChild(rows);

    const subs = Array.isArray(bd.subcategories) ? bd.subcategories : [];
    if (subs.length > 0) {
      const chips = document.createElement('div');
      chips.className = 'ctx-breakdown-chips';
      for (const sub of subs) {
        const subPct = maxTokens > 0 ? ((sub.tokens / maxTokens) * 100).toFixed(1) : '0.0';
        const chip = document.createElement('span');
        chip.className = 'ctx-bd-chip';
        chip.title = `${sub.label}：${sub.tokens.toLocaleString()} tokens（占窗口 ${subPct}%）`;
        chip.textContent = `${sub.label} ${formatTokensShort(sub.tokens)}`;
        chips.appendChild(chip);
      }
      card.appendChild(chips);
    }

    return card;
  }

  function renderTelemetryCard(force = false) {
    const sec = $('telemetry-section');
    if (!sec) return;

    const sig = computeTelemetryRenderSig();
    if (!force && sig === STATE.lastTelemetrySig) return;

    const nextConvId = STATE.telemetry?.conversationId || '';
    const sameConv = !!STATE.lastRenderedConvId && STATE.lastRenderedConvId === nextConvId;
    const prevWrap = sameConv ? sec.querySelector('.telemetry-table-wrap') : null;
    const savedTop = prevWrap ? prevWrap.scrollTop : 0;
    const savedLeft = prevWrap ? prevWrap.scrollLeft : 0;

    sec.innerHTML = '';
    STATE.lastTelemetrySig = sig;
    STATE.lastRenderedConvId = nextConvId;

    const t = STATE.telemetry;
    const card = document.createElement('article');
    card.className = 'telemetry-card';

    // 1. 头部：模型名称 + 作用域 + 状态胶囊 + 展开明细按钮
    const head = document.createElement('div');
    head.className = 'telemetry-head';

    const modelWrap = document.createElement('div');
    modelWrap.className = 'telemetry-model-wrap';

    const dot = document.createElement('span');
    const isGenerating = Boolean(t && !t.empty && t.inProgress);
    const hasErr = Boolean(STATE.telemetryError && !t);
    const isIdle = !t || t.empty;
    dot.className = `telemetry-dot ${
      isGenerating ? 'is-generating' : hasErr ? 'is-error' : isIdle ? 'is-idle' : ''
    }`;
    dot.setAttribute('aria-hidden', 'true');
    modelWrap.appendChild(dot);

    const modelNameEl = document.createElement('span');
    modelNameEl.className = 'telemetry-model-name';
    const mi = t?.modelInfo || null;
    const breakdownText =
      mi && Array.isArray(mi.breakdown) && mi.breakdown.length > 0
        ? `本对话模型分布：${mi.breakdown.map((b) => `${b.label} (${b.steps}步)`).join(' · ')}`
        : '';

    if (hasErr) {
      modelNameEl.textContent = '对话遥测暂不可用';
    } else if (!t && STATE.telemetryLoading) {
      modelNameEl.textContent = '正在读取当前对话遥测…';
    } else if (!t || t.empty) {
      modelNameEl.textContent = '当前新对话 · 等待首轮响应';
    } else {
      const displayModel =
        mi?.displayLabel ||
        (isGenerating && t.inProgress?.modelLabel) ||
        t.latest?.modelLabel ||
        t.inProgress?.modelLabel ||
        '等待模型响应';
      modelNameEl.textContent = displayModel;
      modelNameEl.title = breakdownText || t.latest?.model || t.inProgress?.model || displayModel;
    }
    modelWrap.appendChild(modelNameEl);

    if (t && !t.empty) {
      const scopePill = document.createElement('span');
      scopePill.className = 'telemetry-scope-pill';
      scopePill.textContent = t.resolvedBy === 'latest' ? '最近对话' : '当前对话';
      if (t.conversationId) {
        scopePill.title = `会话 ID: ${t.conversationId}`;
      }
      modelWrap.appendChild(scopePill);

      if (mi?.isHybrid) {
        const hybridPill = document.createElement('span');
        hybridPill.className = 'telemetry-hybrid-pill';
        hybridPill.textContent = mi.executionLabel
          ? `混合 · 实际: ${mi.executionLabel}`
          : '混合模式';
        hybridPill.title = breakdownText || hybridPill.textContent;
        modelWrap.appendChild(hybridPill);
      }
    }

    head.appendChild(modelWrap);

    const headRight = document.createElement('div');
    headRight.className = 'telemetry-head-right';

    const badge = document.createElement('span');
    if (isGenerating) {
      const liveMs = Math.max(0, Date.now() - t.inProgress.startedAt);
      badge.className = 'telemetry-badge is-generating';
      badge.innerHTML = `<span class="pulse-dot" aria-hidden="true"></span><span>生成中 · <span data-live-elapsed="${t.inProgress.startedAt}">${formatDuration(liveMs)}</span></span>`;
    } else if (t && !t.empty && t.latest) {
      const src = t.latest.timingSource;
      if (src === 'hook' || src === 'hook_hybrid') {
        badge.className = 'telemetry-badge is-hook';
        badge.textContent = 'Hook 毫秒';
      } else if (src === 'transcript') {
        badge.className = 'telemetry-badge is-est';
        badge.textContent = '日志估算';
      } else {
        badge.className = 'telemetry-badge is-idle';
        badge.textContent = t.hasHookTiming ? 'Hook 已就绪' : '待 Hook 测速';
      }
    } else {
      badge.className = 'telemetry-badge is-idle';
      badge.textContent = '待首轮';
    }
    headRight.appendChild(badge);

    if (t && !t.empty && t.latest) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'telemetry-toggle-btn';
      toggleBtn.setAttribute('aria-expanded', String(STATE.telemetryExpanded));
      toggleBtn.textContent = STATE.telemetryExpanded ? '收起 ▲' : '明细 ▼';
      toggleBtn.addEventListener('click', () => {
        STATE.telemetryExpanded = !STATE.telemetryExpanded;
        localStorage.setItem('qm_telemetry_detail', STATE.telemetryExpanded ? '1' : '0');
        renderTelemetryCard(true);
        if (STATE.telemetryExpanded) {
          refreshActivity(false);
        }
      });
      headRight.appendChild(toggleBtn);
    }

    head.appendChild(headRight);
    card.appendChild(head);

    // 2. 空态 / 错误态
    if (hasErr) {
      const errRow = document.createElement('div');
      errRow.className = 'telemetry-empty-row';
      errRow.innerHTML = `<span>无法读取对话遥测：${esc(STATE.telemetryError)}</span>`;
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'telemetry-toggle-btn';
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', () => refreshTelemetry(true));
      errRow.appendChild(retryBtn);
      card.appendChild(errRow);
      sec.appendChild(card);
      return;
    }

    if (!t || t.empty || !t.latest) {
      const emptyRow = document.createElement('div');
      emptyRow.className = 'telemetry-empty-row';
      emptyRow.textContent = isGenerating
        ? '首轮模型推理正在进行中，生成结束后将自动展示上下文占用、缓存命中与输出速度…'
        : '发送首条消息后，将在此实时显示上下文窗口占用、前缀缓存命中率与 Token 输出速度。';
      card.appendChild(emptyRow);
      sec.appendChild(card);
      return;
    }

    // 3. 三列核心指标网格（上下文占用 / 缓存命中 / Token 速度）
    const latest = t.latest;
    const sess = t.session || {};
    const grid = document.createElement('div');
    grid.className = 'telemetry-grid';

    // 指标 1：上下文占用（全方位对齐官方 512K 有效上限、整数百分比与十进制 K 格式化）
    const ctxFrac = latest.contextUsageFraction;
    const cTone = contextTone(ctxFrac);
    const ctxPctText =
      typeof ctxFrac === 'number' && Number.isFinite(ctxFrac)
        ? formatPctInt(ctxFrac)
        : '--';
    const ctxPreciseText = formatPctPrecise(ctxFrac);
    const ctxBarPct =
      typeof ctxFrac === 'number' && Number.isFinite(ctxFrac)
        ? Math.max(0, Math.min(100, ctxFrac * 100))
        : 0;
    const ctxSub = `${formatTokensShort(latest.contextTokens)} / ${formatWindowCap(latest.contextWindowTokens)}`;
    const bd = latest.contextBreakdown;
    const ctxSrcText = contextSourceLabel(latest.contextWindowSource, latest.contextUsedSource);
    const ctxTipLines = [
      `最新上下文占用：${latest.contextTokens.toLocaleString()} / ${latest.contextWindowTokens.toLocaleString()} tokens（${ctxPreciseText}）`,
      `统计口径：${ctxSrcText}`,
    ];
    if (bd) {
      ctxTipLines.push(
        `指令与工具：${formatTokensShort(bd.instructionsTokens)} · 对话历史：${formatTokensShort(bd.conversationTokens)} · 可用：${formatTokensShort(bd.freeTokens)}`
      );
    }
    if (
      latest.contextWindowNativeTokens &&
      latest.contextWindowNativeTokens > latest.contextWindowTokens
    ) {
      ctxTipLines.push(
        `模型底层原生窗口 ${formatWindowCap(latest.contextWindowNativeTokens)}，Antigravity 生效上限 ${formatWindowCap(latest.contextWindowTokens)}`
      );
    }

    let ctxBarHtml = `<div class="telemetry-bar-track"><div class="telemetry-bar-fill fill-${cTone}" style="width:${ctxBarPct.toFixed(1)}%"></div></div>`;
    if (bd && latest.contextWindowTokens > 0) {
      const iPct = Math.max(0, Math.min(100, (bd.instructionsTokens / latest.contextWindowTokens) * 100));
      const cPct = Math.max(
        0,
        Math.min(100 - iPct, (bd.conversationTokens / latest.contextWindowTokens) * 100)
      );
      ctxBarHtml = `<div class="telemetry-bar-track is-stacked"><div class="telemetry-bar-seg seg-instr" style="width:${iPct.toFixed(2)}%"></div><div class="telemetry-bar-seg fill-${cTone}" style="width:${cPct.toFixed(2)}%"></div></div>`;
    }

    const ctxTile = document.createElement('div');
    ctxTile.className = 'telemetry-tile';
    ctxTile.title = ctxTipLines.join('\n');
    ctxTile.innerHTML = `
      <div class="telemetry-tile-top">
        <span class="telemetry-tile-label">上下文占用</span>
        <span class="telemetry-tile-tag">${formatWindowCap(latest.contextWindowTokens)}</span>
      </div>
      <div class="telemetry-val tone-${cTone}">${esc(ctxPctText)}</div>
      ${ctxBarHtml}
      <div class="telemetry-sub">${esc(ctxSub)}</div>
    `;
    grid.appendChild(ctxTile);

    // 指标 2：缓存命中
    const cacheFrac = latest.cacheHitFraction;
    const isCold = Boolean(latest.isColdStart) || (cacheFrac === 0 && latest.cacheRead === 0 && (sess.stepCount || 0) <= 1);
    const kTone = cacheTone(cacheFrac, isCold);
    const cacheMainText = isCold
      ? '首轮冷启'
      : typeof cacheFrac === 'number' && Number.isFinite(cacheFrac)
        ? `${(cacheFrac * 100).toFixed(1)}%`
        : '--';
    const cacheBarPct =
      !isCold && typeof cacheFrac === 'number' && Number.isFinite(cacheFrac)
        ? Math.max(0, Math.min(100, cacheFrac * 100))
        : 0;
    const sessCachePct =
      typeof sess.cacheHitFraction === 'number' && Number.isFinite(sess.cacheHitFraction)
        ? `${Math.round(sess.cacheHitFraction * 100)}%`
        : '--';
    const cacheSub = isCold
      ? `0 命中 · 新增 ${formatTokensShort(latest.uncachedIn)}`
      : `命中 ${formatTokensShort(latest.cacheRead)} · 累计 ${sessCachePct}`;

    const cacheTile = document.createElement('div');
    cacheTile.className = 'telemetry-tile';
    cacheTile.title = `单步命中：${latest.cacheRead.toLocaleString()} / ${latest.totalIn.toLocaleString()} tokens（会话累计命中 ${Number(sess.totalCacheRead || 0).toLocaleString()} tokens）`;
    cacheTile.innerHTML = `
      <div class="telemetry-tile-top">
        <span class="telemetry-tile-label">缓存命中</span>
        <span class="telemetry-tile-tag">累计 ${esc(sessCachePct)}</span>
      </div>
      <div class="telemetry-val ${isCold ? 'is-compact ' : ''}tone-${kTone}">${esc(cacheMainText)}</div>
      <div class="telemetry-bar-track"><div class="telemetry-bar-fill fill-${kTone}" style="width:${cacheBarPct.toFixed(1)}%"></div></div>
      <div class="telemetry-sub">${esc(cacheSub)}</div>
    `;
    grid.appendChild(cacheTile);

    // 指标 3：Token 速度（优先展示最新一步；若最新一步因过短被过滤且已有会话加权均速，平滑回退至会话均速）
    const hasStepTps = typeof latest.tokensPerSec === 'number' && Number.isFinite(latest.tokensPerSec);
    const hasAvgTps = typeof sess.avgTokensPerSec === 'number' && Number.isFinite(sess.avgTokensPerSec);
    const activeTps = hasStepTps ? latest.tokensPerSec : hasAvgTps ? sess.avgTokensPerSec : null;
    const hasTps = activeTps !== null;

    const speedMain = hasTps
      ? formatSpeed(activeTps)
      : isGenerating
        ? '生成中…'
        : '--';
    const speedTone = hasTps ? 'ok' : isGenerating ? 'muted' : 'muted';
    const speedBarPct = hasTps
      ? Math.max(8, Math.min(100, (activeTps / 120) * 100))
      : 0;
    const avgPart = hasAvgTps ? `均 ${sess.avgTokensPerSec.toFixed(1)}` : '';
    const durPart = hasStepTps && latest.elapsedMs ? formatDuration(latest.elapsedMs) : '';
    let speedSub = '';
    if (hasStepTps) {
      speedSub = [avgPart, durPart].filter(Boolean).join(' · ');
    } else if (hasAvgTps) {
      speedSub = '本步时长过短 · 加权均速';
    } else {
      speedSub = t.hasHookTiming ? '本步输出或耗时过短' : '待下次回复 Hook 测速';
    }

    const speedTile = document.createElement('div');
    speedTile.className = 'telemetry-tile';
    speedTile.title = hasStepTps
      ? `最新步输出 ${latest.output} tokens，端到端耗时 ${formatDuration(latest.elapsedMs)}（来源：${timingSourceLabel(latest.timingSource)}）`
      : hasAvgTps
        ? `最新步耗时过短或秒级截断已过滤，展示会话加权均速 ${sess.avgTokensPerSec.toFixed(1)} t/s`
        : '开启计时 Hook 后的新轮次将自动测出毫秒级端到端输出速度';
    const speedTag = hasStepTps
      ? timingSourceLabel(latest.timingSource)
      : hasAvgTps
        ? '会话均速'
        : '端到端';
    speedTile.innerHTML = `
      <div class="telemetry-tile-top">
        <span class="telemetry-tile-label">Token 速度</span>
        <span class="telemetry-tile-tag">${esc(speedTag)}</span>
      </div>
      <div class="telemetry-val ${!hasTps ? 'is-compact ' : ''}tone-${speedTone}">${esc(speedMain)}</div>
      <div class="telemetry-bar-track"><div class="telemetry-bar-fill ${hasTps ? 'fill-accent' : 'fill-muted'}" style="width:${speedBarPct.toFixed(1)}%"></div></div>
      <div class="telemetry-sub">${esc(speedSub)}</div>
    `;
    grid.appendChild(speedTile);

    card.appendChild(grid);

    // 4. 高上下文占用预警条
    if (t.contextAlert === 'danger' && typeof ctxFrac === 'number') {
      const alertBar = document.createElement('div');
      alertBar.className = 'telemetry-alert-bar';
      alertBar.innerHTML = `<span>上下文占用已达 <strong>${esc(formatPctInt(ctxFrac))}</strong>（${esc(formatTokensShort(latest.contextTokens))} / ${esc(formatWindowCap(latest.contextWindowTokens))}），接近自动压缩阈值，建议运行 <code>/compact</code>。</span>`;
      card.appendChild(alertBar);
    }

    // 5. 可折叠详细面板（3 格汇总卡 + 3:1 近15天/本月活动面板 + 最近步骤表）
    if (STATE.telemetryExpanded) {
      const detail = document.createElement('div');
      detail.className = 'telemetry-detail';

      // 累计摘要 3 格（输入/输出+入出比、缓存节省、步数/轮数）
      const sumGrid = document.createElement('div');
      sumGrid.className = 'telemetry-summary-grid';
      const turnCnt = Number(sess.turnCount || 0);
      const stepCnt = Number(sess.stepCount || 0);
      const stepsPerTurn = turnCnt > 0 ? (stepCnt / turnCnt).toFixed(1) : '--';
      const summaryStats = [
        {
          k: '输入 / 输出',
          v: `${formatTokensShort(sess.totalIn || 0)} / ${formatTokensShort(sess.totalOutput || 0)}`,
          sub: `入:出 ${formatIoRatio(sess.inputOutputRatio)}`,
          tip: `总输入 ${Number(sess.totalIn || 0).toLocaleString()} tokens · 总输出 ${Number(sess.totalOutput || 0).toLocaleString()} tokens`,
        },
        {
          k: '缓存节省',
          v: formatTokensShort(sess.totalCacheRead || 0),
          sub: `命中占比 ${sessCachePct}`,
          tip: `累计命中 ${Number(sess.totalCacheRead || 0).toLocaleString()} tokens（占比 ${sessCachePct}）`,
        },
        {
          k: '步数 / 轮数',
          v: `${stepCnt} 步 · ${turnCnt} 轮`,
          sub: `均 ${stepsPerTurn} 步/轮`,
          tip: `共 ${turnCnt} 轮用户输入，执行 ${stepCnt} 次模型响应`,
        },
      ];
      for (const st of summaryStats) {
        const box = document.createElement('div');
        box.className = 'telemetry-stat-box';
        box.title = st.tip;
        box.innerHTML = `<span class="telemetry-stat-k">${esc(st.k)}</span><span class="telemetry-stat-v">${esc(st.v)}</span><span class="telemetry-stat-sub">${esc(st.sub)}</span>`;
        sumGrid.appendChild(box);
      }
      detail.appendChild(sumGrid);

      const breakdownCard = renderContextBreakdownCard(latest, ctxFrac);
      if (breakdownCard) {
        detail.appendChild(breakdownCard);
      }

      // 左 3/4 近 15 天 Token 消耗 + 右 1/4 月度开发热力图
      const activityRow = document.createElement('div');
      activityRow.className = 'telemetry-activity-row';
      if (STATE.activity?.ok) {
        activityRow.innerHTML = `${renderDailyTokenChart(STATE.activity)}${renderMonthHeatmap(STATE.activity)}`;
        activityRow.addEventListener('click', (e) => {
          const btn = e.target instanceof Element ? e.target.closest('button[data-hm-month]') : null;
          if (!btn || btn.disabled) return;
          const target = btn.getAttribute('data-hm-month') || '';
          if (!target) return;
          selectHeatmapMonth(target);
        });
      } else if (STATE.activityError) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'telemetry-activity-empty';
        emptyBox.innerHTML = `<span>读取近期活动失败：${esc(STATE.activityError)}</span>`;
        const retryActBtn = document.createElement('button');
        retryActBtn.type = 'button';
        retryActBtn.className = 'telemetry-toggle-btn';
        retryActBtn.textContent = '重试';
        retryActBtn.addEventListener('click', () => refreshActivity(true));
        emptyBox.appendChild(retryActBtn);
        activityRow.appendChild(emptyBox);
      } else {
        activityRow.innerHTML = '<div class="telemetry-activity-empty"><span>正在汇总近 15 天 Token 消耗与本月开发记录…</span></div>';
      }
      detail.appendChild(activityRow);

      // 最近 100 步可滚动表格（最新置顶；混合模型时自动多展示一列精简「模型」列）
      const steps = Array.isArray(t.recentSteps) ? t.recentSteps : [];
      if (steps.length > 0) {
        const showModelCol = Boolean(mi?.isHybrid);
        const tableRows = [...steps].slice(-100).reverse();
        const wrap = document.createElement('div');
        wrap.className = 'telemetry-table-wrap';
        const rowsHtml = tableRows
          .map((s) => {
            const cPct =
              typeof s.cacheHitFraction === 'number'
                ? `${(s.cacheHitFraction * 100).toFixed(0)}%`
                : '--';
            const uPct =
              typeof s.contextUsageFraction === 'number'
                ? `${(s.contextUsageFraction * 100).toFixed(1)}%`
                : '--';
            const spd = s.tokensPerSec
              ? `${s.tokensPerSec.toFixed(1)} (${formatDuration(s.elapsedMs)})`
              : '--';
            const modelTd = showModelCol
              ? `<td title="${esc(s.modelLabel || '')}">${esc(shortModelTag(s.modelLabel))}</td>`
              : '';
            return `<tr>
              <td class="telemetry-mono">#${s.stepIndex}</td>
              ${modelTd}
              <td class="telemetry-mono">${esc(uPct)}</td>
              <td class="telemetry-mono">${esc(cPct)}</td>
              <td class="telemetry-mono">${esc(formatTokensShort(s.uncachedIn))}/${esc(formatTokensShort(s.cacheRead))}</td>
              <td class="telemetry-mono">${esc(formatTokensShort(s.output))}</td>
              <td class="telemetry-mono">${esc(spd)}</td>
            </tr>`;
          })
          .join('');
        wrap.innerHTML = `
          <table class="telemetry-table">
            <thead>
              <tr>
                <th>步号</th>
                ${showModelCol ? '<th>模型</th>' : ''}
                <th>上下文</th>
                <th>命中率</th>
                <th>新增/命中</th>
                <th>输出</th>
                <th>速度 (耗时)</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        `;
        detail.appendChild(wrap);
      }

      const foot = document.createElement('div');
      foot.className = 'telemetry-footnote';
      foot.textContent =
        '说明：上下文占用按 Antigravity 官方有效窗口（如 512K）与实测 usage（不含思考过程，1K=1000）统计；输出速度含首字延迟与思考过程，多工具并行按末个工具派发时刻计。';
      detail.appendChild(foot);

      card.appendChild(detail);
    }

    sec.appendChild(card);

    if (sameConv && (savedTop > 0 || savedLeft > 0)) {
      const nextWrap = sec.querySelector('.telemetry-table-wrap');
      if (nextWrap) {
        nextWrap.scrollTop = savedTop;
        nextWrap.scrollLeft = savedLeft;
      }
    }
  }

  // ---------- 视图切换 & 主渲染 ----------
  function syncViewVisibility() {
    const isSummary = STATE.view === 'summary';
    $('btn-view-summary').classList.toggle('active', isSummary);
    $('btn-view-models').classList.toggle('active', !isSummary);
    $('summary-view').classList.toggle('hidden', !isSummary);
    $('colab-section')?.classList.toggle('hidden', !isSummary);
    $('flow-section')?.classList.toggle('hidden', !isSummary);
    $('models-view').classList.toggle('hidden', isSummary);
    return isSummary;
  }

  function render() {
    const isSummary = syncViewVisibility();
    const data = STATE.data;
    renderColabCard();
    renderFlowCard();
    if (!data) return;

    const acc = data.account || {};
    const badgeEl = $('plan-badge');
    const badgeText = acc.planName || acc.tierName || 'Plan';
    const inferredKind =
      acc.tierKind ||
      (`${acc.tierId || ''} ${acc.tierName || ''} ${badgeText}`.toLowerCase().includes('ultra')
        ? 'ultra'
        : `${acc.tierId || ''} ${acc.tierName || ''} ${badgeText}`.toLowerCase().includes('pro')
          ? 'pro'
          : `${acc.tierId || ''} ${acc.tierName || ''} ${badgeText}`.toLowerCase().includes('free')
            ? 'free'
            : 'other');
    badgeEl.textContent = badgeText;
    badgeEl.className = `plan-badge tier-${inferredKind}`;
    badgeEl.title = acc.tierName
      ? acc.tierId
        ? `${acc.tierName} (${acc.tierId})`
        : acc.tierName
      : badgeText;
    $('user-name').textContent = acc.name || 'Antigravity 账户';
    $('user-email-btn').textContent = maskEmailAddr(acc.email);

    $('help-text').textContent = translateOfficialSummaryDesc(data.summary?.description);
    $('help-card').classList.toggle('hidden', !STATE.showHelp);
    $('btn-help').setAttribute('aria-expanded', String(STATE.showHelp));

    const syncTime = new Date(data.fetchedAt || Date.now()).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    $('live-dot').classList.remove('error');
    $('sync-text').textContent = `已同步 · ${syncTime}`;

    if (isSummary) {
      renderSummaryView(data);
    } else {
      renderModelsView(data);
    }
  }

  function tickCountdowns() {
    document.querySelectorAll('[data-reset-iso]').forEach((el) => {
      const iso = el.dataset.resetIso;
      if (!iso) return;
      const { countdown } = formatReset(iso);
      el.textContent = countdown;
    });
    document.querySelectorAll('[data-live-elapsed]').forEach((el) => {
      const startedAt = Number(el.dataset.liveElapsed);
      if (!Number.isFinite(startedAt)) return;
      el.textContent = formatDuration(Math.max(0, Date.now() - startedAt));
    });
  }

  // ---------- 数据请求 ----------
  /** 安全请求并解析 JSON，避免异常纯文本/HTML 响应引发裸 SyntaxError */
  async function fetchJsonSafe(url, options = { method: 'GET' }) {
    const res = await apiFetch(url, options);
    const rawText = await res.text();
    let json = null;
    if (rawText) {
      try {
        json = JSON.parse(rawText);
      } catch {
        const snippet = rawText.replace(/\s+/g, ' ').trim().slice(0, 120);
        const hint = snippet ? `：${snippet}` : '';
        throw new Error(
          res.ok ? `服务端返回了非 JSON 响应${hint}` : `HTTP ${res.status}（非 JSON 响应${hint}）`
        );
      }
    }
    return { res, json: json && typeof json === 'object' ? json : {} };
  }

  function syncRefreshSpinner() {
    $('btn-refresh').classList.toggle('spinning', STATE.loading || STATE.colabLoading);
  }

  async function refreshQuota(manual = false) {
    if (STATE.loading) return;
    STATE.loading = true;
    if (manual) syncRefreshSpinner();

    try {
      const { res, json } = await fetchJsonSafe('/api/quota', { method: 'GET' });
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      STATE.data = json;
      $('error-box').classList.add('hidden');
      render();
    } catch (err) {
      $('live-dot').classList.add('error');
      $('sync-text').textContent = '同步失败';
      $('error-box').textContent = `无法读取额度信息：${err.message}`;
      $('error-box').classList.remove('hidden');
    } finally {
      STATE.loading = false;
      syncRefreshSpinner();
    }
  }

  async function refreshColab(force = false) {
    if (STATE.colabLoading) return;
    STATE.colabLoading = true;
    if (force) syncRefreshSpinner();
    if (force || (!STATE.colab && !STATE.colabError)) {
      renderColabCard();
    }

    try {
      const url = force ? '/api/colab?force=1' : '/api/colab';
      const { res, json } = await fetchJsonSafe(url, { method: 'GET' });
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      STATE.colab = json;
      STATE.colabError = json.ok ? null : json.error || 'Colab 同步失败';
    } catch (err) {
      STATE.colabError = err.message;
      if (STATE.colab && !STATE.colab.ok) {
        STATE.colab = null;
      }
    } finally {
      STATE.colabLoading = false;
      syncRefreshSpinner();
      renderColabCard();
    }
  }

  async function refreshFlow() {
    if (STATE.flowLoading) return;
    STATE.flowLoading = true;
    try {
      const { res, json } = await fetchJsonSafe('/api/flow', { method: 'GET' });
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      STATE.flow = json;
      STATE.flowError = json.ok ? null : json.error || '读取 Flow 快照失败';
    } catch (err) {
      STATE.flowError = err.message;
    } finally {
      STATE.flowLoading = false;
      renderFlowCard();
    }
  }

  async function refreshTelemetry(manual = false) {
    const convId = getCurrentConvId();
    const convChanged = convId !== STATE.telemetryConvId;
    if (STATE.telemetryLoading && !convChanged) return;

    STATE.telemetryLoading = true;
    STATE.telemetryConvId = convId;
    if (convChanged) {
      STATE.telemetryError = null;
      if (!STATE.telemetry || manual) renderTelemetryCard();
    }

    try {
      const qs = convId ? `?conversationId=${encodeURIComponent(convId)}` : '';
      const { res, json } = await fetchJsonSafe(`/api/telemetry${qs}`, { method: 'GET' });
      if (!res.ok || json.ok === false) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      // 若请求期间用户再次切换了对话，丢弃过期响应，由后续轮询/监听接管
      if (getCurrentConvId() !== convId) return;
      STATE.telemetry = json;
      STATE.telemetryError = null;
      renderTelemetryCard();
    } catch (err) {
      if (getCurrentConvId() !== convId) return;
      STATE.telemetryError = err.message || '请求失败';
      renderTelemetryCard();
    } finally {
      STATE.telemetryLoading = false;
    }
  }

  function selectHeatmapMonth(target) {
    const curKey = STATE.activity?.currentMonth?.currentMonthKey || '';
    const nextMonth = !target || target === '__current__' || target === curKey ? '' : target;
    if (nextMonth === STATE.selectedHeatmapMonth) return;
    STATE.selectedHeatmapMonth = nextMonth;
    refreshActivity(false, { supersede: true });
  }

  async function refreshActivity(force = false, { supersede = false } = {}) {
    if (!STATE.telemetryExpanded && !force && !supersede) return;
    if (!supersede && STATE.activityLoading) return;
    const reqSeq = ++STATE.activityReqSeq;
    STATE.activityLoading = true;
    try {
      const params = new URLSearchParams();
      if (force) params.set('force', '1');
      if (STATE.selectedHeatmapMonth) params.set('month', STATE.selectedHeatmapMonth);
      const qs = params.toString();
      const url = qs ? `/api/telemetry/activity?${qs}` : '/api/telemetry/activity';
      const { res, json } = await fetchJsonSafe(url, { method: 'GET' });
      if (reqSeq !== STATE.activityReqSeq) return;
      if (!res.ok || json.ok === false) {
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      STATE.activity = json;
      STATE.activityError = null;
      if (STATE.telemetryExpanded) renderTelemetryCard();
    } catch (err) {
      if (reqSeq !== STATE.activityReqSeq) return;
      STATE.activityError = err.message || '请求失败';
      if (STATE.telemetryExpanded) renderTelemetryCard();
    } finally {
      if (reqSeq === STATE.activityReqSeq) {
        STATE.activityLoading = false;
      }
    }
  }

  function refreshAll(manual = false) {
    refreshTelemetry(manual);
    if (STATE.telemetryExpanded) refreshActivity(manual);
    refreshQuota(manual);
    refreshColab(manual);
    refreshFlow();
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    $('btn-refresh').addEventListener('click', () => refreshAll(true));

    $('btn-view-summary').addEventListener('click', () => {
      STATE.view = 'summary';
      localStorage.setItem('qm_view', 'summary');
      render();
    });

    $('btn-view-models').addEventListener('click', () => {
      STATE.view = 'models';
      localStorage.setItem('qm_view', 'models');
      render();
    });

    $('btn-help').addEventListener('click', () => {
      STATE.showHelp = !STATE.showHelp;
      render();
    });

    $('btn-group-mode').addEventListener('click', () => {
      STATE.groupVariants = !STATE.groupVariants;
      localStorage.setItem('qm_group_variants', STATE.groupVariants ? '1' : '0');
      render();
    });

    $('user-email-btn').addEventListener('click', () => {
      STATE.maskEmail = !STATE.maskEmail;
      localStorage.setItem('qm_mask_email', STATE.maskEmail ? '1' : '0');
      render();
    });

    $('btn-toggle-disabled').addEventListener('click', () => {
      STATE.showDisabled = !STATE.showDisabled;
      render();
    });
  }

  // ---------- 启动 ----------
  bindEvents();
  renderTelemetryCard();
  refreshAll(false);

  // 每 2 秒静默刷新当前对话遥测（后端基于 mtime+size 缓存）；若检测到对话切换立即触发
  setInterval(() => {
    if (!document.hidden) refreshTelemetry(false);
  }, 2000);

  // 展开明细时每 30 秒静默刷新跨对话 15 天与本月开发活跃图
  setInterval(() => {
    if (!document.hidden && STATE.telemetryExpanded) refreshActivity(false);
  }, 30000);

  // 每 15 秒同步本地 Language Server 额度与 Colab 状态（后端带智能缓存）；每秒刷新倒计时与生成读秒
  setInterval(() => {
    if (!document.hidden) refreshAll(false);
  }, 15000);
  setInterval(() => {
    if (!document.hidden) {
      if (getCurrentConvId() !== STATE.telemetryConvId) {
        refreshTelemetry(false);
      }
      tickCountdowns();
    }
  }, 1000);
})();
