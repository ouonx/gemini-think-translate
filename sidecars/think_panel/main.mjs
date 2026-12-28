/**
 * 「思考翻译」Sidecar 后端服务
 * - 基于官方 sidecar_sdk，仅绑定 127.0.0.1
 * - 提供静态页面、会话与通道发现、增量翻译队列、SSE 流式状态同步与设置管理 API
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import {
  clearDiskCaches,
  DEFAULT_GLOSSARY,
  loadSettings,
  saveSettings,
  toPublicSettings,
  VALID_PROVIDERS,
} from './config.mjs';
import {
  discoverChannels,
  isValidConvId,
  listConversations,
  TranscriptReader,
} from './transcript.mjs';
import {
  clearMemoryCache,
  computeCacheKey,
  getMemoryCacheSize,
  hydrateDiskCache,
  lookupTranslationCache,
  translateText,
} from './translator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 自动翻译默认仅覆盖最新 N 步，避免打开长历史对话时从 #1 开始拖慢最新思考 */
const AUTO_TRANSLATE_WINDOW = 12;

let settings = loadSettings();
let settingsVersion = 1;
/** 当前前端正在查看的目标会话/子代理 ID，切换时自动释放旧通道排队任务 */
let activeTargetConvId = '';
hydrateDiskCache(settings);

/** 按翻译引擎动态决定并发度（Bing 耐并发设 5；Google/LLM 控 3 防触发 429 限流） */
function getMaxConcurrency(provider) {
  return provider === 'bing' ? 5 : 3;
}

/** 按目标会话 ID 维护的增量日志读取器（主会话、子代理、支线统一复用） */
const readers = new Map();
/** 单条手动覆盖引擎记录：stepUid -> provider（例如单条点击 Gemini 精译后优先保留展示） */
const stepProviderOverride = new Map();
/** 进行中的翻译任务：stepUid -> { controller, provider, partialZh, startedAt } */
const activeTasks = new Map();
/** 最近一次失败的错误提示：stepUid -> errorMessage */
const stepErrors = new Map();
/** 待执行的翻译队列项 */
const pendingQueue = [];
/** 队列去重集合（存储 stepUid） */
const queuedSet = new Set();

/** 读取静态资源内容（禁止 webview 缓存旧脚本） */
function makeStaticResponse(filename, contentType) {
  const fullPath = path.join(__dirname, filename);
  const body = fs.readFileSync(fullPath, 'utf8');
  return new Response(body, {
    contentType,
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  });
}

/** 获取或创建对应会话的增量日志读取器 */
function getReader(convId) {
  if (!isValidConvId(convId)) return null;
  let reader = readers.get(convId);
  if (!reader) {
    reader = new TranscriptReader(convId);
    readers.set(convId, reader);
    // 控制内存占用，最多保留 20 个近期读取器
    if (readers.size > 20) {
      const oldestKey = readers.keys().next().value;
      readers.delete(oldestKey);
    }
  }
  return reader;
}

/** 构造步骤全局唯一键 */
function makeStepUid(targetConvId, stepIndex, hash) {
  return `${targetConvId}:${stepIndex}:${hash}`;
}

/** 取消所有进行中与排队中的翻译任务 */
function cancelAllTranslations() {
  pendingQueue.length = 0;
  queuedSet.clear();
  for (const [, task] of activeTasks.entries()) {
    try {
      task.controller.abort(new Error('已手动取消翻译'));
    } catch {
      // 忽略取消异常
    }
  }
  activeTasks.clear();
}

/** 取消非当前目标通道的排队与进行中任务，释放全部并发给当前看到的对话 */
function cancelOtherChannelTranslations(keepTargetConvId) {
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    const job = pendingQueue[i];
    if (job.targetConvId && job.targetConvId !== keepTargetConvId) {
      pendingQueue.splice(i, 1);
      queuedSet.delete(job.stepUid);
    }
  }
  for (const [stepUid, task] of activeTasks.entries()) {
    if (task.targetConvId && task.targetConvId !== keepTargetConvId) {
      try {
        task.controller.abort(new Error('已切换会话，释放旧会话翻译并发'));
      } catch {
        // 忽略
      }
      activeTasks.delete(stepUid);
    }
  }
}

/** 推入翻译队列（始终保持高优先级在前、同优先级按 stepIndex 从最新往最旧严格倒序） */
function enqueueTranslation(job, { priority = false } = {}) {
  const { stepUid } = job;
  if (activeTasks.has(stepUid) || queuedSet.has(stepUid)) return false;
  queuedSet.add(stepUid);
  pendingQueue.push({
    ...job,
    priority: priority ? 1 : 0,
    stepIndex: Number(job.stepIndex ?? 0),
  });
  pendingQueue.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.stepIndex - a.stepIndex;
  });
  pumpQueue();
  return true;
}

/** 驱动并发翻译队列 */
function pumpQueue() {
  const maxConc = getMaxConcurrency(settings.provider);
  while (activeTasks.size < maxConc && pendingQueue.length > 0) {
    const job = pendingQueue.shift();
    if (!job) break;
    queuedSet.delete(job.stepUid);
    runTranslationJob(job);
  }
}

/** 执行单个翻译任务（支持 LLM 流式增量更新） */
function runTranslationJob(job) {
  const { stepUid, targetConvId, thinking, provider, force } = job;
  const controller = new AbortController();
  const taskRecord = {
    controller,
    targetConvId: targetConvId || '',
    provider,
    partialZh: '',
    startedAt: Date.now(),
  };
  activeTasks.set(stepUid, taskRecord);
  stepErrors.delete(stepUid);

  const currentSettingsSnapshot = settings;
  translateText(thinking, currentSettingsSnapshot, {
    providerOverride: provider,
    force: Boolean(force),
    stream: provider === 'gemini' || provider === 'openai',
    signal: controller.signal,
    onDelta(partial) {
      if (activeTasks.get(stepUid) === taskRecord) {
        taskRecord.partialZh = partial;
      }
    },
  })
    .then(() => {
      if (job.rememberOverride) {
        stepProviderOverride.set(stepUid, provider);
      }
      stepErrors.delete(stepUid);
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err || '翻译失败');
      if (!controller.signal.aborted) {
        stepErrors.set(stepUid, msg);
      }
    })
    .finally(() => {
      if (activeTasks.get(stepUid) === taskRecord) {
        activeTasks.delete(stepUid);
      }
      pumpQueue();
    });
}

/** 解析当前有效会话 ID（优先前端传入 -> 环境变量 -> 本机最近会话） */
function resolveEffectiveConvId(requestedConvId, defaultConvId) {
  if (isValidConvId(requestedConvId)) return requestedConvId;
  if (isValidConvId(defaultConvId)) return defaultConvId;
  const recent = listConversations(1);
  return recent[0]?.convId || '';
}

/** 构建单个通道的完整状态快照 */
function buildStatePayload(requestedConvId, requestedChannelId, defaultConvId) {
  const convId = resolveEffectiveConvId(requestedConvId, defaultConvId);
  if (!convId) {
    return {
      convId: '',
      channelId: 'main',
      channels: [],
      steps: [],
      settings: toPublicSettings(settings),
      cacheSize: getMemoryCacheSize(),
      activeCount: activeTasks.size,
      queueCount: pendingQueue.length,
      etag: `empty:${settingsVersion}`,
    };
  }

  const channels = discoverChannels(convId);
  const activeChannel =
    channels.find((ch) => ch.id === requestedChannelId) ||
    channels[0] || { id: 'main', kind: 'main', convId, label: '主对话' };

  // 切换到新会话/子代理时，立即取消旧通道排队，避免抢占并发槽位
  if (activeTargetConvId && activeTargetConvId !== activeChannel.convId) {
    cancelOtherChannelTranslations(activeChannel.convId);
  }
  activeTargetConvId = activeChannel.convId;

  const reader = getReader(activeChannel.convId);
  const { steps: rawSteps } = reader ? reader.sync() : { steps: [] };

  const enrichedSteps = [];
  const toAutoEnqueue = [];
  const autoStartPos = Math.max(0, rawSteps.length - AUTO_TRANSLATE_WINDOW);
  const etagParts = [
    convId,
    activeChannel.id,
    String(channels.length),
    String(settingsVersion),
    String(getMemoryCacheSize()),
    String(activeTasks.size),
    String(pendingQueue.length),
  ];

  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i];
    const stepUid = makeStepUid(activeChannel.convId, s.stepIndex, s.hash);
    const effectiveProvider = stepProviderOverride.get(stepUid) || settings.provider;
    const cacheKey = computeCacheKey(s.thinking, effectiveProvider, settings);
    const cached = lookupTranslationCache(cacheKey, settings);
    const running = activeTasks.get(stepUid);
    const errMsg = stepErrors.get(stepUid) || '';

    let state = 'idle';
    let zh = '';
    let usedProvider = effectiveProvider;
    let fromCache = false;

    if (running) {
      state = 'translating';
      zh = running.partialZh || cached?.zh || '';
      usedProvider = running.provider;
    } else if (cached) {
      state = 'done';
      zh = cached.zh;
      usedProvider = cached.provider || effectiveProvider;
      fromCache = true;
    } else if (queuedSet.has(stepUid)) {
      state = 'queued';
    } else if (errMsg) {
      state = 'error';
    } else if (settings.autoTranslate && settings.viewMode !== 'en' && i >= autoStartPos) {
      toAutoEnqueue.push({
        stepUid,
        targetConvId: activeChannel.convId,
        stepIndex: s.stepIndex,
        thinking: s.thinking,
        provider: effectiveProvider,
        force: false,
      });
      state = 'queued';
    }

    enrichedSteps.push({
      stepIndex: s.stepIndex,
      stepUid,
      hash: s.hash,
      createdAt: s.createdAt,
      model: s.model,
      status: s.status,
      toolCalls: s.toolCalls,
      truncated: s.truncated,
      recoveredFromFull: s.recoveredFromFull,
      userTurn: s.userTurn,
      thinking: s.thinking,
      zh,
      state,
      provider: usedProvider,
      fromCache,
      error: errMsg,
    });

    etagParts.push(
      `${s.stepIndex}:${s.hash}:${state}:${zh.length}:${usedProvider}:${errMsg.length}`
    );
  }

  // 自动翻译严格从最新往旧倒序入队，最新步骤永远排在最前
  if (toAutoEnqueue.length > 0) {
    for (const job of toAutoEnqueue.reverse()) {
      enqueueTranslation(job, { priority: false });
    }
  }

  return {
    convId,
    channelId: activeChannel.id,
    channels,
    steps: enrichedSteps,
    settings: toPublicSettings(settings),
    cacheSize: getMemoryCacheSize(),
    activeCount: activeTasks.size,
    queueCount: pendingQueue.length,
    etag: etagParts.join('|'),
  };
}

/** 创建并启动 Sidecar 服务 */
const app = new SidecarApp();

app.page('/', () => makeStaticResponse('index.html', 'text/html; charset=utf-8'));
app.page('/styles.css', () => makeStaticResponse('styles.css', 'text/css; charset=utf-8'));
app.page('/app.js', () => makeStaticResponse('app.js', 'application/javascript; charset=utf-8'));

// 1. 拉取当前状态（支持 etag 差量跳过）
app.api('/api/state', (data) => {
  const state = buildStatePayload(
    data.convId,
    data.channelId,
    app.config.conversationId
  );
  if (data.etag && data.etag === state.etag) {
    return {
      unchanged: true,
      etag: state.etag,
      activeCount: state.activeCount,
      queueCount: state.queueCount,
    };
  }
  return state;
}, 'GET');

// 2. 获取近期会话列表
app.api('/api/conversations', (data) => {
  const limit = Math.min(80, Math.max(5, Number(data.limit) || 40));
  return {
    currentConvId: app.config.conversationId || '',
    conversations: listConversations(limit),
  };
}, 'GET');

// 3. 手动翻译单条或全部步骤（支持指定单条使用 Gemini 精译）
app.api('/api/translate', (data) => {
  const convId = resolveEffectiveConvId(data.convId, app.config.conversationId);
  if (!convId) return { ok: false, error: '当前未找到有效会话' };

  const channels = discoverChannels(convId);
  const activeChannel =
    channels.find((ch) => ch.id === data.channelId) || channels[0];
  if (!activeChannel) return { ok: false, error: '未找到目标会话通道' };

  const reader = getReader(activeChannel.convId);
  const { steps } = reader ? reader.sync() : { steps: [] };
  const overrideProvider = VALID_PROVIDERS.has(data.provider) ? data.provider : '';
  const targetProvider = overrideProvider || settings.provider;

  if (data.all) {
    let queued = 0;
    for (const s of [...steps].reverse()) {
      const stepUid = makeStepUid(activeChannel.convId, s.stepIndex, s.hash);
      const cacheKey = computeCacheKey(s.thinking, targetProvider, settings);
      if (!data.force && lookupTranslationCache(cacheKey, settings)) continue;
      if (enqueueTranslation({
        stepUid,
        targetConvId: activeChannel.convId,
        stepIndex: s.stepIndex,
        thinking: s.thinking,
        provider: targetProvider,
        force: Boolean(data.force),
        rememberOverride: Boolean(overrideProvider),
      })) {
        queued++;
      }
    }
    return { ok: true, queued };
  }

  const targetStepIdx = Number(data.stepIndex);
  const step = steps.find((s) => s.stepIndex === targetStepIdx);
  if (!step) return { ok: false, error: `未找到步骤 #${data.stepIndex}` };

  const stepUid = makeStepUid(activeChannel.convId, step.stepIndex, step.hash);
  // 若该步骤正在翻译中，先中止旧请求再重译
  const existing = activeTasks.get(stepUid);
  if (existing) {
    try {
      existing.controller.abort(new Error('重新发起翻译'));
    } catch {
      // 忽略
    }
    activeTasks.delete(stepUid);
  }
  stepErrors.delete(stepUid);
  if (overrideProvider) {
    stepProviderOverride.set(stepUid, overrideProvider);
  } else {
    stepProviderOverride.delete(stepUid);
  }

  enqueueTranslation(
    {
      stepUid,
      targetConvId: activeChannel.convId,
      stepIndex: step.stepIndex,
      thinking: step.thinking,
      provider: targetProvider,
      force: data.force !== false,
      rememberOverride: Boolean(overrideProvider),
    },
    { priority: true }
  );
  return { ok: true, queued: 1 };
}, 'POST');

// 4. 取消进行中的全部翻译任务
app.api('/api/translate/cancel', () => {
  cancelAllTranslations();
  return { ok: true };
}, 'POST');

// 5. 更新插件设置
app.api('/api/settings', (data) => {
  const prevProvider = settings.provider;
  if (data.resetGlossary) {
    data = { ...data, glossary: { ...DEFAULT_GLOSSARY } };
  }
  settings = saveSettings(data);
  settingsVersion++;
  if (settings.provider !== prevProvider) {
    cancelAllTranslations();
    stepErrors.clear();
    stepProviderOverride.clear();
  }
  if (settings.persistCache) {
    hydrateDiskCache(settings);
  }
  return {
    ok: true,
    settings: toPublicSettings(settings),
  };
}, 'POST');

// 6. 测试指定翻译引擎连通性与延迟
app.api('/api/test-provider', async (data) => {
  const testSettings = {
    ...settings,
    provider: VALID_PROVIDERS.has(data.provider) ? data.provider : settings.provider,
    geminiModel: typeof data.geminiModel === 'string' && data.geminiModel.trim()
      ? data.geminiModel.trim()
      : settings.geminiModel,
    openaiBaseUrl: typeof data.openaiBaseUrl === 'string'
      ? data.openaiBaseUrl.trim()
      : settings.openaiBaseUrl,
    openaiModel: typeof data.openaiModel === 'string'
      ? data.openaiModel.trim()
      : settings.openaiModel,
    openaiApiKey: typeof data.openaiApiKey === 'string' && data.openaiApiKey !== '__KEEP__'
      ? data.openaiApiKey.trim()
      : settings.openaiApiKey,
  };

  const sample = 'Checking `transcript.jsonl` schema before activating the Sidecar translation panel.';
  const start = Date.now();
  try {
    const res = await translateText(sample, testSettings, {
      providerOverride: testSettings.provider,
      force: true,
      stream: false,
      timeoutMs: 15_000,
    });
    return {
      ok: true,
      provider: testSettings.provider,
      latencyMs: Date.now() - start,
      sampleZh: res.zh,
    };
  } catch (err) {
    return {
      ok: false,
      provider: testSettings.provider,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}, 'POST');

// 7. 清空内存与磁盘缓存
app.api('/api/cache/clear', () => {
  cancelAllTranslations();
  clearMemoryCache();
  clearDiskCaches();
  stepErrors.clear();
  stepProviderOverride.clear();
  settingsVersion++;
  return { ok: true, cacheSize: 0 };
}, 'POST');

app.run().catch((err) => {
  console.error('[think-translate] Sidecar 启动失败:', err);
  process.exit(1);
});
