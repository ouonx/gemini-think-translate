/**
 * 「思考翻译」侧边栏前端脚本
 * - 差量渲染步骤卡片（不打断文本选区，不触发整页闪烁）
 * - 锚点防跳顶自动滚动
 * - 全量 HTML 转义后再做安全 Markdown 渲染，杜绝 XSS
 */

(function () {
  const PROVIDER_LABELS = {
    bing: 'Bing',
    google: 'Google',
    gemini: 'Gemini Flash',
    openai: 'OpenAI 兼容',
    'native-zh': '原生中文',
  };

  const savedSortOrder = (() => {
    try {
      return localStorage.getItem('thinkTranslate.latestFirst') === '0' ? false : true;
    } catch {
      return true;
    }
  })();

  const state = {
    hostConvId: window.sidecar?.conversationId || '',
    selectedConvId: window.sidecar?.conversationId || '',
    channelId: 'main',
    etag: '',
    channels: [],
    steps: [],
    conversations: [],
    settings: null,
    cacheSize: 0,
    activeCount: 0,
    queueCount: 0,
    searchQuery: '',
    /** 默认「最新在上」，打开侧边栏第一眼即见最新思考，也可一键切回时间线「最新在下」 */
    latestFirst: savedSortOrder,
    pinnedToLatest: true,
    programmaticScrollUntil: 0,
    pollTimer: null,
    pollInFlight: false,
    toastTimer: null,
  };

  /** DOM 索引缓存（stepUid -> { el, sig }） */
  const cardDomMap = new Map();

  const $ = (id) => document.getElementById(id);
  const els = {
    statusDot: $('statusDot'),
    engineBadge: $('engineBadge'),
    viewModeGroup: $('viewModeGroup'),
    settingsBtn: $('settingsBtn'),
    convSelect: $('convSelect'),
    searchInput: $('searchInput'),
    sortOrderBtn: $('sortOrderBtn'),
    translateAllBtn: $('translateAllBtn'),
    cancelBtn: $('cancelBtn'),
    channelTabs: $('channelTabs'),
    timeline: $('timeline'),
    emptyState: $('emptyState'),
    cardsList: $('cardsList'),
    jumpBottomBtn: $('jumpBottomBtn'),
    footerStats: $('footerStats'),
    footerHookBadge: $('footerHookBadge'),
    settingsModal: $('settingsModal'),
    closeModalBtn: $('closeModalBtn'),
    cancelModalBtn: $('cancelModalBtn'),
    saveSettingsBtn: $('saveSettingsBtn'),
    providerGrid: $('providerGrid'),
    geminiFields: $('geminiFields'),
    geminiModelInput: $('geminiModelInput'),
    geminiEnvStatus: $('geminiEnvStatus'),
    geminiEnvHint: $('geminiEnvHint'),
    openaiFields: $('openaiFields'),
    openaiBaseUrlInput: $('openaiBaseUrlInput'),
    openaiModelInput: $('openaiModelInput'),
    openaiApiKeyInput: $('openaiApiKeyInput'),
    testProviderBtn: $('testProviderBtn'),
    testResult: $('testResult'),
    inlineHookToggle: $('inlineHookToggle'),
    inlineStyleSelect: $('inlineStyleSelect'),
    inlinePreviewLenInput: $('inlinePreviewLenInput'),
    inlineTimeoutInput: $('inlineTimeoutInput'),
    autoTranslateToggle: $('autoTranslateToggle'),
    persistCacheToggle: $('persistCacheToggle'),
    cacheInfoText: $('cacheInfoText'),
    clearCacheBtn: $('clearCacheBtn'),
    glossaryInput: $('glossaryInput'),
    resetGlossaryBtn: $('resetGlossaryBtn'),
    toast: $('toast'),
  };

  /** 统一封装安全请求（自动使用 window.sidecar.fetch 附带 token） */
  async function apiFetch(url, options = {}) {
    const fetcher = window.sidecar?.fetch || fetch;
    const res = await fetcher(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
    }
    return data;
  }

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      els.toast.classList.add('hidden');
    }, 2200);
  }

  /** HTML 转义 */
  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** 安全轻量 Markdown 渲染（先完全转义再渲染代码块、行内代码、加粗与无序列表） */
  function renderSafeMarkdown(rawText) {
    const escaped = escapeHtml(rawText || '');
    const codeBlocks = [];
    let work = escaped.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre><code>${code}</code></pre>`);
      return `\u0000CB${idx}\u0000`;
    });

    work = work.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    work = work.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

    const blocks = work.split(/\n{2,}/);
    const htmlParts = [];
    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      if (/^\u0000CB\d+\u0000$/.test(trimmed)) {
        htmlParts.push(trimmed);
        continue;
      }
      const lines = trimmed.split('\n');
      const isList = lines.every((l) => /^\s*[-*•]\s+/.test(l));
      if (isList) {
        const items = lines
          .map((l) => `<li>${l.replace(/^\s*[-*•]\s+/, '')}</li>`)
          .join('');
        htmlParts.push(`<ul>${items}</ul>`);
      } else {
        htmlParts.push(`<p>${lines.join('<br>')}</p>`);
      }
    }

    let html = htmlParts.join('');
    html = html.replace(/\u0000CB(\d+)\u0000/g, (_, i) => codeBlocks[Number(i)] || '');
    return html;
  }

  /** 格式化时间为 HH:MM:SS */
  function formatTime(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    return d.toTimeString().slice(0, 8);
  }

  /** 刷新会话下拉框 */
  async function loadConversations() {
    try {
      const data = await apiFetch('/api/conversations?limit=40', { method: 'GET' });
      state.conversations = Array.isArray(data.conversations) ? data.conversations : [];
      if (!state.hostConvId && data.currentConvId) {
        state.hostConvId = data.currentConvId;
      }
      renderConversationSelect();
    } catch {
      // 忽略拉取会话列表失败
    }
  }

  function renderConversationSelect() {
    const activeId = state.selectedConvId || state.hostConvId;
    const prevValue = els.convSelect.value;
    const opts = [];

    for (const c of state.conversations) {
      const isHost = state.hostConvId && c.convId === state.hostConvId;
      const prefix = isHost ? '● 当前 · ' : '';
      const label = `${prefix}${c.title || c.convId.slice(0, 8)}`;
      opts.push(`<option value="${escapeHtml(c.convId)}">${escapeHtml(label)}</option>`);
    }
    if (activeId && !state.conversations.some((c) => c.convId === activeId)) {
      opts.unshift(
        `<option value="${escapeHtml(activeId)}">● 当前 · ${escapeHtml(activeId.slice(0, 8))}</option>`
      );
    }
    if (opts.length === 0) {
      opts.push('<option value="">暂无会话日志</option>');
    }
    els.convSelect.innerHTML = opts.join('');
    els.convSelect.value = activeId || prevValue || '';
  }

  /** 渲染附属通道标签（仅当存在 Subagent 或支线提问时展示） */
  function renderChannels() {
    if (!state.channels || state.channels.length <= 1) {
      els.channelTabs.classList.add('hidden');
      els.channelTabs.innerHTML = '';
      return;
    }
    els.channelTabs.classList.remove('hidden');
    els.channelTabs.innerHTML = state.channels
      .map((ch) => {
        const activeClass = ch.id === state.channelId ? ' active' : '';
        const prefix = ch.kind === 'subagent' ? '🤖 ' : ch.kind === 'btw' ? '🌿 ' : '';
        return `<button type="button" class="channel-tab${activeClass}" data-channel="${escapeHtml(ch.id)}" title="${escapeHtml(ch.label)}">${escapeHtml(prefix + ch.label)}</button>`;
      })
      .join('');
  }

  /** 同步顶栏与底栏状态 */
  function renderChrome() {
    const s = state.settings;
    if (!s) return;

    els.engineBadge.textContent = PROVIDER_LABELS[s.provider] || s.provider;
    for (const btn of els.viewModeGroup.querySelectorAll('.seg-btn')) {
      btn.classList.toggle('active', btn.dataset.mode === s.viewMode);
    }

    const busy = state.activeCount > 0 || state.queueCount > 0;
    els.statusDot.classList.toggle('busy', busy);
    els.statusDot.title = busy
      ? `正在翻译（进行中 ${state.activeCount} / 排队 ${state.queueCount}）`
      : '已同步';
    els.cancelBtn.classList.toggle('hidden', !busy);

    const total = state.steps.length;
    const done = state.steps.filter((x) => x.state === 'done').length;
    els.footerStats.textContent = busy
      ? `${done}/${total} 步已译 · 翻译中…`
      : `${total} 步思考 · ${done} 步已译`;

    if (!s.inlineHook) {
      els.footerHookBadge.textContent = '内联 Hook · 关';
    } else if (s.inlineStyle === 'blockquote') {
      els.footerHookBadge.textContent = '内联引用块 · 开';
    } else {
      els.footerHookBadge.textContent = '内联折叠块 · 开';
    }
  }

  /** 按搜索词过滤步骤 */
  function getFilteredSteps() {
    const q = state.searchQuery.trim().toLowerCase();
    if (!q) return state.steps;
    return state.steps.filter((step) => {
      return (
        String(step.stepIndex).includes(q) ||
        step.thinking.toLowerCase().includes(q) ||
        (step.zh || '').toLowerCase().includes(q) ||
        (step.toolCalls || []).some((t) => t.toLowerCase().includes(q))
      );
    });
  }

  /** 构建单张卡片内容 HTML */
  function buildCardInnerHtml(step) {
    const viewMode = state.settings?.viewMode || 'zh';
    const tools = (step.toolCalls || []).slice(0, 2);
    const extraTools = Math.max(0, (step.toolCalls || []).length - 2);
    const timeLabel = formatTime(step.createdAt);
    const showRefine =
      Boolean(state.settings?.geminiEnvReady) &&
      step.provider !== 'gemini' &&
      step.provider !== 'native-zh' &&
      viewMode !== 'en';

    const metaTags = [
      `<span class="step-badge">#${step.stepIndex}</span>`,
      ...tools.map((t) => `<span class="tag tool" title="${escapeHtml(t)}">${escapeHtml(t)}</span>`),
      extraTools > 0 ? `<span class="tag">+${extraTools}</span>` : '',
      step.recoveredFromFull ? '<span class="tag recovered" title="已自动从完整日志补全被截断的思考内容">完整回源</span>' : '',
      step.state === 'translating' ? '<span class="tag streaming">流式翻译中</span>' : '',
      step.state === 'done'
        ? `<span class="tag">${escapeHtml(PROVIDER_LABELS[step.provider] || step.provider)}${step.fromCache ? ' · 缓存' : ''}</span>`
        : '',
      timeLabel ? `<span class="tag">${escapeHtml(timeLabel)}</span>` : '',
    ].filter(Boolean).join('');

    const isUntranslated = step.state === 'idle' || step.state === 'error';
    const actionsHtml = [
      `<button type="button" class="mini-btn" data-action="copy" data-step="${step.stepIndex}" title="复制当前展示文本">复制</button>`,
      viewMode !== 'en'
        ? `<button type="button" class="mini-btn" data-action="retranslate" data-step="${step.stepIndex}" title="${isUntranslated ? '使用当前引擎翻译本条' : '使用当前引擎重新翻译'}">${isUntranslated ? '译' : '重译'}</button>`
        : '',
      showRefine
        ? `<button type="button" class="mini-btn refine" data-action="refine-gemini" data-step="${step.stepIndex}" title="单独使用 Gemini Flash 精译本条">精译</button>`
        : '',
    ].filter(Boolean).join('');

    let bodyHtml = '';
    if (viewMode === 'en') {
      bodyHtml = `<div class="prose">${renderSafeMarkdown(step.thinking)}</div>`;
    } else if (step.state === 'error') {
      bodyHtml = `
        <div class="error-box">翻译失败：${escapeHtml(step.error || '请稍后重试')}</div>
        ${viewMode === 'bilingual' ? `<div class="bilingual-orig"><div class="bilingual-label">原文</div><div class="prose">${renderSafeMarkdown(step.thinking)}</div></div>` : ''}
      `;
    } else if (step.state === 'translating') {
      const partial = step.zh
        ? `${renderSafeMarkdown(step.zh)}<span class="stream-cursor"></span>`
        : '<div class="placeholder-hint">正在请求译文<span class="stream-cursor"></span></div>';
      bodyHtml = `
        <div class="prose">${partial}</div>
        ${viewMode === 'bilingual' ? `<div class="bilingual-orig"><div class="bilingual-label">原文</div><div class="prose">${renderSafeMarkdown(step.thinking)}</div></div>` : ''}
      `;
    } else if (step.state === 'done' && step.zh) {
      bodyHtml = `
        <div class="prose">${renderSafeMarkdown(step.zh)}</div>
        ${viewMode === 'bilingual' ? `<div class="bilingual-orig"><div class="bilingual-label">原文</div><div class="prose">${renderSafeMarkdown(step.thinking)}</div></div>` : ''}
      `;
    } else {
      const hint = step.state === 'queued'
        ? '排队翻译中…'
        : '较早历史未自动翻译，点击右上角「译」或顶部「全译」';
      bodyHtml = `
        <div class="placeholder-hint">${escapeHtml(hint)}</div>
        ${viewMode === 'bilingual' ? `<div class="bilingual-orig"><div class="bilingual-label">原文</div><div class="prose">${renderSafeMarkdown(step.thinking)}</div></div>` : ''}
      `;
    }

    return `
      <div class="card-head">
        <div class="card-meta">${metaTags}</div>
        <div class="card-actions">${actionsHtml}</div>
      </div>
      <div class="card-body">${bodyHtml}</div>
    `;
  }

  /** 将时间线滚动至最新位置（带防误判保护窗） */
  function scrollToLatest({ smooth = false } = {}) {
    state.programmaticScrollUntil = Date.now() + (smooth ? 420 : 140);
    const targetTop = state.latestFirst ? 0 : els.timeline.scrollHeight;
    if (smooth && typeof els.timeline.scrollTo === 'function') {
      els.timeline.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      els.timeline.scrollTop = targetTop;
    }
    els.jumpBottomBtn.classList.add('hidden');
  }

  /** 同步排序按钮与悬浮跳转按钮文案 */
  function syncSortUi() {
    els.sortOrderBtn.textContent = state.latestFirst ? '最新↑' : '最新↓';
    els.sortOrderBtn.title = state.latestFirst
      ? '当前：最新思考在顶部（点击切为时间线正序）'
      : '当前：最新思考在底部（点击切为最新置顶）';
    els.jumpBottomBtn.textContent = state.latestFirst ? '↑ 查看最新思考' : '↓ 查看最新思考';
  }

  /** 差量渲染卡片列表并保持锚点防跳动 */
  function renderSteps({ hadNewStep = false } = {}) {
    const viewMode = state.settings?.viewMode || 'zh';
    const filtered = getFilteredSteps();
    const visibleSteps = state.latestFirst ? [...filtered].reverse() : filtered;
    const keepLatest = state.pinnedToLatest;
    const prevScrollTop = els.timeline.scrollTop;

    els.emptyState.classList.toggle('hidden', visibleSteps.length > 0);
    if (visibleSteps.length === 0) {
      els.emptyState.querySelector('.empty-title').textContent = state.searchQuery
        ? '没有匹配的思考步骤'
        : '等待思考过程出现';
      els.cardsList.innerHTML = '';
      cardDomMap.clear();
      return;
    }

    const activeUids = new Set(visibleSteps.map((s) => s.stepUid));
    for (const [uid, entry] of cardDomMap.entries()) {
      if (!activeUids.has(uid)) {
        entry.el.remove();
        cardDomMap.delete(uid);
      }
    }

    let prevEl = null;
    for (const step of visibleSteps) {
      const sig = [
        viewMode,
        step.state,
        step.provider,
        step.fromCache ? 1 : 0,
        step.recoveredFromFull ? 1 : 0,
        step.zh.length,
        step.zh.slice(-24),
        step.error,
        state.settings?.geminiEnvReady ? 1 : 0,
      ].join('|');

      let entry = cardDomMap.get(step.stepUid);
      if (!entry) {
        const el = document.createElement('article');
        el.className = 'step-card';
        el.dataset.uid = step.stepUid;
        entry = { el, sig: '' };
        cardDomMap.set(step.stepUid, entry);
      }

      if (entry.sig !== sig) {
        entry.el.className = `step-card${step.state === 'translating' ? ' is-translating' : ''}${step.state === 'error' ? ' is-error' : ''}`;
        entry.el.innerHTML = buildCardInnerHtml(step);
        entry.sig = sig;
      }

      // 保证 DOM 顺序与当前排序一致
      const expectedNext = prevEl ? prevEl.nextElementSibling : els.cardsList.firstElementChild;
      if (entry.el !== expectedNext) {
        if (prevEl) {
          prevEl.after(entry.el);
        } else {
          els.cardsList.prepend(entry.el);
        }
      }
      prevEl = entry.el;
    }

    if (keepLatest) {
      scrollToLatest({ smooth: false });
    } else {
      state.programmaticScrollUntil = Date.now() + 80;
      els.timeline.scrollTop = prevScrollTop;
      if (hadNewStep) {
        els.jumpBottomBtn.classList.remove('hidden');
      }
    }
  }

  /** 单次拉取后端状态 */
  async function pollState({ force = false } = {}) {
    if (state.pollInFlight) return;
    state.pollInFlight = true;
    try {
      const params = new URLSearchParams();
      if (state.selectedConvId) params.set('convId', state.selectedConvId);
      if (state.channelId) params.set('channelId', state.channelId);
      if (!force && state.etag) params.set('etag', state.etag);

      const data = await apiFetch(`/api/state?${params.toString()}`, { method: 'GET' });
      els.statusDot.classList.remove('error');

      if (data.unchanged) {
        state.activeCount = data.activeCount || 0;
        state.queueCount = data.queueCount || 0;
        renderChrome();
      } else {
        const prevCount = state.steps.length;
        state.etag = data.etag || '';
        if (!state.selectedConvId && data.convId) {
          state.selectedConvId = data.convId;
          renderConversationSelect();
        }
        state.channelId = data.channelId || 'main';
        state.channels = Array.isArray(data.channels) ? data.channels : [];
        state.steps = Array.isArray(data.steps) ? data.steps : [];
        state.settings = data.settings || state.settings;
        state.cacheSize = Number(data.cacheSize || 0);
        state.activeCount = Number(data.activeCount || 0);
        state.queueCount = Number(data.queueCount || 0);

        renderChrome();
        renderChannels();
        renderSteps({ hadNewStep: state.steps.length > prevCount });
      }
    } catch {
      els.statusDot.classList.add('error');
      els.statusDot.title = '后端连接异常，正在重试…';
    } finally {
      state.pollInFlight = false;
      scheduleNextPoll();
    }
  }

  function scheduleNextPoll() {
    clearTimeout(state.pollTimer);
    // 有流式翻译进行时加速到 260ms，空闲时 1000ms 省资源
    const interval = state.activeCount > 0 ? 260 : 1000;
    state.pollTimer = setTimeout(() => pollState(), interval);
  }

  /** 将术语表对象序列化为多行文本 */
  function glossaryToText(glossary) {
    if (!glossary || typeof glossary !== 'object') return '';
    return Object.entries(glossary)
      .map(([k, v]) => `${k} = ${v}`)
      .join('\n');
  }

  /** 解析多行文本为术语表对象 */
  function textToGlossary(text) {
    const out = {};
    for (const line of String(text || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const m = trimmed.match(/^(.+?)\s*(?:=>|=|:)\s*(.+)$/);
      if (m) {
        const k = m[1].trim();
        const v = m[2].trim();
        if (k && v) out[k] = v;
      }
    }
    return out;
  }

  /** 根据所选引擎切换设置弹窗的子面板 */
  function syncProviderSubFields(provider) {
    els.geminiFields.classList.toggle('hidden', provider !== 'gemini');
    els.openaiFields.classList.toggle('hidden', provider !== 'openai');
  }

  /** 打开设置弹窗并回填当前配置 */
  function openSettingsModal() {
    const s = state.settings;
    if (!s) return;
    for (const input of els.providerGrid.querySelectorAll('input[name="provider"]')) {
      input.checked = input.value === s.provider;
    }
    syncProviderSubFields(s.provider);

    els.geminiModelInput.value = s.geminiModel || 'gemini-flash-lite-latest';
    if (s.geminiEnvReady) {
      els.geminiEnvStatus.textContent = '✓ 已检测到本机环境变量 GEMINI_API_KEY（全程不写入任何配置文件）';
      els.geminiEnvStatus.className = 'env-notice ok';
      els.geminiEnvHint.textContent = '环境变量已就绪 · 零落盘';
    } else {
      els.geminiEnvStatus.textContent = '⚠ 未检测到环境变量 GEMINI_API_KEY，请先在系统环境变量中配置';
      els.geminiEnvStatus.className = 'env-notice warn';
      els.geminiEnvHint.textContent = '未检测到环境变量';
    }

    els.openaiBaseUrlInput.value = s.openaiBaseUrl || '';
    els.openaiModelInput.value = s.openaiModel || '';
    els.openaiApiKeyInput.value = '';
    els.openaiApiKeyInput.placeholder = s.hasOpenaiApiKey
      ? '已保存密钥（留空保持不变，填 __CLEAR__ 清空）'
      : s.openaiEnvReady
        ? '已检测到 OPENAI_API_KEY 环境变量（可留空）'
        : '本地模型可留空，或填写 API Key';

    els.inlineHookToggle.checked = Boolean(s.inlineHook);
    els.inlineStyleSelect.value = s.inlineStyle || 'details';
    els.inlinePreviewLenInput.value = String(s.inlinePreviewLen || 36);
    els.inlineTimeoutInput.value = String(s.inlineTimeoutMs || 3500);
    els.autoTranslateToggle.checked = Boolean(s.autoTranslate);
    els.persistCacheToggle.checked = Boolean(s.persistCache);
    els.cacheInfoText.textContent = `当前内存缓存：${state.cacheSize} 条`;
    els.glossaryInput.value = glossaryToText(s.glossary);
    els.testResult.textContent = '';
    els.testResult.className = 'test-result';

    els.settingsModal.classList.remove('hidden');
  }

  function closeSettingsModal() {
    els.settingsModal.classList.add('hidden');
  }

  function getSelectedProviderInModal() {
    const checked = els.providerGrid.querySelector('input[name="provider"]:checked');
    return checked ? checked.value : 'bing';
  }

  /** 绑定全部交互事件 */
  function bindEvents() {
    // 顶栏视图模式切换（直接保存偏好并即时重绘）
    els.viewModeGroup.addEventListener('click', async (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn || !state.settings) return;
      const mode = btn.dataset.mode;
      if (mode === state.settings.viewMode) return;
      try {
        const res = await apiFetch('/api/settings', {
          method: 'POST',
          body: JSON.stringify({ viewMode: mode }),
        });
        state.settings = res.settings;
        renderChrome();
        renderSteps();
        pollState({ force: true });
      } catch (err) {
        showToast(err.message);
      }
    });

    // 会话切换
    els.convSelect.addEventListener('change', () => {
      state.selectedConvId = els.convSelect.value;
      state.channelId = 'main';
      state.etag = '';
      state.pinnedToLatest = true;
      cardDomMap.clear();
      els.cardsList.innerHTML = '';
      pollState({ force: true });
    });

    // 搜索过滤
    els.searchInput.addEventListener('input', () => {
      state.searchQuery = els.searchInput.value;
      renderSteps();
    });

    // 排序方向切换（最新在上 / 最新在下）
    els.sortOrderBtn.addEventListener('click', () => {
      state.latestFirst = !state.latestFirst;
      state.pinnedToLatest = true;
      try {
        localStorage.setItem('thinkTranslate.latestFirst', state.latestFirst ? '1' : '0');
      } catch {
        // 忽略存储受限
      }
      syncSortUi();
      renderSteps();
      showToast(state.latestFirst ? '已切换：最新思考置顶' : '已切换：最新思考在底部');
    });

    // 附属通道切换
    els.channelTabs.addEventListener('click', (e) => {
      const tab = e.target.closest('.channel-tab');
      if (!tab) return;
      const nextId = tab.dataset.channel;
      if (!nextId || nextId === state.channelId) return;
      state.channelId = nextId;
      state.etag = '';
      state.pinnedToLatest = true;
      cardDomMap.clear();
      els.cardsList.innerHTML = '';
      pollState({ force: true });
    });

    // 全部翻译 / 取消翻译
    els.translateAllBtn.addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/translate', {
          method: 'POST',
          body: JSON.stringify({
            convId: state.selectedConvId,
            channelId: state.channelId,
            all: true,
          }),
        });
        showToast(res.queued > 0 ? `已加入 ${res.queued} 条翻译队列` : '全部步骤均已译完');
        pollState({ force: true });
      } catch (err) {
        showToast(err.message);
      }
    });

    els.cancelBtn.addEventListener('click', async () => {
      try {
        await apiFetch('/api/translate/cancel', { method: 'POST', body: '{}' });
        showToast('已停止进行中的翻译');
        pollState({ force: true });
      } catch (err) {
        showToast(err.message);
      }
    });

    // 卡片动作代理（复制、重译、Gemini 精译）
    els.cardsList.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const stepIndex = Number(btn.dataset.step);
      const step = state.steps.find((s) => s.stepIndex === stepIndex);
      if (!step) return;

      if (action === 'copy') {
        const mode = state.settings?.viewMode || 'zh';
        const textToCopy =
          mode === 'en'
            ? step.thinking
            : mode === 'bilingual'
              ? `${step.zh || ''}\n\n---\n${step.thinking}`.trim()
              : step.zh || step.thinking;
        try {
          await navigator.clipboard.writeText(textToCopy);
          showToast(`已复制 #${stepIndex}`);
        } catch {
          showToast('剪贴板写入受限，请手动划选复制');
        }
        return;
      }

      if (action === 'retranslate' || action === 'refine-gemini') {
        try {
          await apiFetch('/api/translate', {
            method: 'POST',
            body: JSON.stringify({
              convId: state.selectedConvId,
              channelId: state.channelId,
              stepIndex,
              force: true,
              provider: action === 'refine-gemini' ? 'gemini' : undefined,
            }),
          });
          showToast(action === 'refine-gemini' ? `正在用 Gemini 精译 #${stepIndex}…` : `正在重译 #${stepIndex}…`);
          pollState({ force: true });
        } catch (err) {
          showToast(err.message);
        }
      }
    });

    // 锚点防跳动滚动监听（忽略程序化滚屏保护窗内的事件）
    els.timeline.addEventListener('scroll', () => {
      if (Date.now() < state.programmaticScrollUntil) return;
      if (state.latestFirst) {
        state.pinnedToLatest = els.timeline.scrollTop < 48;
      } else {
        const gap = els.timeline.scrollHeight - els.timeline.scrollTop - els.timeline.clientHeight;
        state.pinnedToLatest = gap < 48;
      }
      if (state.pinnedToLatest) {
        els.jumpBottomBtn.classList.add('hidden');
      }
    });

    els.jumpBottomBtn.addEventListener('click', () => {
      state.pinnedToLatest = true;
      scrollToLatest({ smooth: true });
    });

    // 设置弹窗交互
    els.settingsBtn.addEventListener('click', openSettingsModal);
    els.engineBadge.addEventListener('click', openSettingsModal);
    els.closeModalBtn.addEventListener('click', closeSettingsModal);
    els.cancelModalBtn.addEventListener('click', closeSettingsModal);
    els.settingsModal.addEventListener('click', (e) => {
      if (e.target === els.settingsModal) closeSettingsModal();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.settingsModal.classList.contains('hidden')) {
        closeSettingsModal();
      }
    });

    els.providerGrid.addEventListener('change', () => {
      syncProviderSubFields(getSelectedProviderInModal());
    });

    // 测试连通性
    els.testProviderBtn.addEventListener('click', async () => {
      const provider = getSelectedProviderInModal();
      els.testProviderBtn.disabled = true;
      els.testResult.className = 'test-result';
      els.testResult.textContent = '正在测试连通性…';
      try {
        const keyVal = els.openaiApiKeyInput.value.trim();
        const res = await apiFetch('/api/test-provider', {
          method: 'POST',
          body: JSON.stringify({
            provider,
            geminiModel: els.geminiModelInput.value.trim(),
            openaiBaseUrl: els.openaiBaseUrlInput.value.trim(),
            openaiModel: els.openaiModelInput.value.trim(),
            openaiApiKey: keyVal ? keyVal : '__KEEP__',
          }),
        });
        if (res.ok) {
          els.testResult.className = 'test-result ok';
          els.testResult.textContent = `✓ 成功（${res.latencyMs}ms）：${res.sampleZh}`;
          els.testResult.title = res.sampleZh;
        } else {
          els.testResult.className = 'test-result err';
          els.testResult.textContent = `✕ ${res.error}`;
          els.testResult.title = res.error;
        }
      } catch (err) {
        els.testResult.className = 'test-result err';
        els.testResult.textContent = `✕ ${err.message}`;
      } finally {
        els.testProviderBtn.disabled = false;
      }
    });

    // 保存设置
    els.saveSettingsBtn.addEventListener('click', async () => {
      const provider = getSelectedProviderInModal();
      const patch = {
        provider,
        geminiModel: els.geminiModelInput.value.trim() || 'gemini-flash-lite-latest',
        openaiBaseUrl: els.openaiBaseUrlInput.value.trim(),
        openaiModel: els.openaiModelInput.value.trim(),
        inlineHook: els.inlineHookToggle.checked,
        inlineStyle: els.inlineStyleSelect.value,
        inlinePreviewLen: Number(els.inlinePreviewLenInput.value) || 36,
        inlineTimeoutMs: Number(els.inlineTimeoutInput.value) || 3500,
        autoTranslate: els.autoTranslateToggle.checked,
        persistCache: els.persistCacheToggle.checked,
        glossary: textToGlossary(els.glossaryInput.value),
      };
      const rawKey = els.openaiApiKeyInput.value.trim();
      if (rawKey) {
        patch.openaiApiKey = rawKey;
      }
      try {
        const res = await apiFetch('/api/settings', {
          method: 'POST',
          body: JSON.stringify(patch),
        });
        state.settings = res.settings;
        state.etag = '';
        closeSettingsModal();
        showToast('设置已保存');
        pollState({ force: true });
      } catch (err) {
        showToast(`保存失败：${err.message}`);
      }
    });

    // 恢复默认术语表
    els.resetGlossaryBtn.addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/settings', {
          method: 'POST',
          body: JSON.stringify({ resetGlossary: true }),
        });
        state.settings = res.settings;
        els.glossaryInput.value = glossaryToText(res.settings.glossary);
        showToast('已恢复默认术语表');
      } catch (err) {
        showToast(err.message);
      }
    });

    // 清空全部缓存
    els.clearCacheBtn.addEventListener('click', async () => {
      try {
        await apiFetch('/api/cache/clear', { method: 'POST', body: '{}' });
        state.cacheSize = 0;
        state.etag = '';
        els.cacheInfoText.textContent = '当前内存缓存：0 条';
        showToast('已清空内存与磁盘缓存');
        pollState({ force: true });
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  /** 启动初始化 */
  async function init() {
    syncSortUi();
    bindEvents();
    await loadConversations();
    await pollState({ force: true });
    // 每 15 秒温和刷新一次会话列表，方便发现新对话
    setInterval(loadConversations, 15_000);
  }

  init();
})();
