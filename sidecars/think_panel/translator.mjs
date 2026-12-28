/**
 * 翻译引擎与共享缓存模块
 * - 支持四引擎：bing（默认免 Key）、google（免 Key）、gemini（直读环境变量流式）、openai（兼容接口流式）
 * - 机翻模式：保护围栏代码块、行内代码、URL、本地路径、@mention 与 CLI 参数占位符
 * - LLM 模式：支持命中式技术术语表注入与 SSE 逐字流式输出
 * - 缓存机制：内存 LRU + 可选持久化缓存 + Hook 共享磁盘缓存
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {
  getCacheFilePath,
  getGeminiApiKey,
  getOpenaiApiKey,
  readJsonSafe,
  writeJsonAtomic,
} from './config.mjs';

const MAX_MEMORY_CACHE = 600;
const MAX_SHARED_DISK_CACHE = 300;
const MAX_PERSIST_DISK_CACHE = 1000;
const DISK_STAT_THROTTLE_MS = 400;

/** 内存 LRU 缓存（key -> { zh, provider, ts }） */
const memoryCache = new Map();

/** 磁盘缓存内存快照（filePath -> { checkedAt, mtimeMs, size, data }），彻底避免轮询读盘风暴 */
const diskCacheSnap = new Map();

/**
 * 判断文本是否已经主要为简体中文，避免无谓重译
 */
export function isAlreadyChinese(text) {
  const cleaned = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .trim();
  if (!cleaned) return true;
  const zhCount = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
  const enWords = (cleaned.match(/[A-Za-z]{2,}/g) || []).length;
  return zhCount >= 12 && zhCount / Math.max(1, zhCount + enWords * 2) > 0.55;
}

/**
 * 为机翻引擎（Bing / Google）保护代码块、路径、URL 等技术片段
 * 采用伪专有名词占位符（如 QTX0Q），实测在 Bing 与 Google 神经机翻下保真度与语序显著优于中括号标记。
 */
export function protectTechnicalTokens(text) {
  let out = String(text || '');
  // 选择不会与原文意外碰撞的前缀
  const candidates = ['QTX', 'ZQX', 'KVT', 'VJX'];
  let prefix = candidates.find((p) => !out.includes(p)) || 'QTXK';

  const tokens = [];
  const stash = (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `${prefix}${idx}Q`;
  };

  // 1. 围栏代码块
  out = out.replace(/```[\s\S]*?```/g, stash);
  // 2. 行内代码
  out = out.replace(/`[^`\n]+`/g, stash);
  // 3. URL（http/https/file/sidecar）
  out = out.replace(/\b(?:https?|file|sidecar):\/\/[^\s)\]>'"]+/gi, stash);
  // 4. Windows 绝对路径（例如 C:\Users\Alice\project\file.ts）
  out = out.replace(/\b[A-Za-z]:\\(?:[^\s`'"<>|()[\]{},;]+\\)*[^\s`'"<>|()[\]{},;.]*(?:\.[A-Za-z0-9_-]+)?/g, stash);
  // 5. 相对/Unix 多段路径（如 ./hooks/post_invocation.mjs 或 /usr/local/bin/node）
  out = out.replace(/(?<![A-Za-z0-9_])(?:\.{1,2}\/|\/)[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g, stash);
  // 6. @mention 或 CLI 长参数（如 --high-mem）
  out = out.replace(/(?<![A-Za-z0-9_])@[A-Za-z0-9_.-]+/g, stash);
  out = out.replace(/(?<=\s)--[a-zA-Z][a-zA-Z0-9-]*/g, stash);

  return { masked: out, tokens, prefix };
}

/**
 * 还原机翻占位符（兼容大小写与机翻偶发空格）
 */
export function restoreTechnicalTokens(translated, tokens, prefix = 'QTX') {
  if (!tokens || tokens.length === 0) return translated;
  const re = new RegExp(`${prefix}\\s*(\\d+)\\s*Q`, 'gi');
  return String(translated || '').replace(re, (full, idxStr) => {
    const idx = Number(idxStr);
    return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx] : full;
  });
}

/**
 * 按段落将长文本切分为不超过 maxLen 的批次，避免机翻单次请求长度超限
 */
function splitIntoChunks(text, maxLen) {
  if (text.length <= maxLen) return [text];
  const paragraphs = text.split(/(\n\n+)/);
  const chunks = [];
  let current = '';

  for (const part of paragraphs) {
    if (current.length + part.length <= maxLen) {
      current += part;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = '';
    }
    if (part.length <= maxLen) {
      current = part;
    } else {
      // 单段超长时按行或句子切分
      const subParts = part.split(/(?<=[.!?\n])\s+/);
      let subBuf = '';
      for (const s of subParts) {
        if (subBuf.length + s.length + 1 <= maxLen) {
          subBuf = subBuf ? `${subBuf} ${s}` : s;
        } else {
          if (subBuf) chunks.push(subBuf);
          if (s.length <= maxLen) {
            subBuf = s;
          } else {
            for (let i = 0; i < s.length; i += maxLen) {
              chunks.push(s.slice(i, i + maxLen));
            }
            subBuf = '';
          }
        }
      }
      if (subBuf) current = subBuf;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * 提取当前段落命中的技术术语子集（节省 LLM prompt token）
 */
export function matchGlossaryEntries(text, glossary) {
  if (!glossary || typeof glossary !== 'object') return [];
  const lower = String(text || '').toLowerCase();
  const matched = [];
  for (const [term, zh] of Object.entries(glossary)) {
    if (!term || !zh) continue;
    if (lower.includes(term.toLowerCase())) {
      matched.push([term, zh]);
      if (matched.length >= 25) break;
    }
  }
  return matched;
}

/**
 * 构造 LLM 系统翻译提示词
 */
function buildLlmSystemPrompt(matchedGlossary) {
  let prompt = [
    '你是专业的技术文档与 AI 推理过程翻译助手。请将输入的英文 AI 思考摘要准确、自然地翻译为简体中文。',
    '要求：',
    '1. 只输出译文正文，不要添加任何开场白、解释、注释或多余包裹符号；',
    '2. 完整保留原有 Markdown 格式、列表层级、围栏代码块、行内代码（反引号内容）、文件路径、命令、变量名和 API 名称；',
    '3. 行文简洁地道、逻辑清晰，消除生硬机翻腔。',
  ].join('\n');

  if (matchedGlossary.length > 0) {
    const lines = matchedGlossary.map(([k, v]) => `- ${k} => ${v}`).join('\n');
    prompt += `\n\n本段命中术语对照（请优先采用）：\n${lines}`;
  }
  return prompt;
}

/**
 * 计算翻译缓存键（随引擎、模型和命中术语变化）
 */
export function computeCacheKey(text, provider, settings) {
  const modelTag =
    provider === 'gemini'
      ? settings.geminiModel
      : provider === 'openai'
        ? `${settings.openaiBaseUrl}|${settings.openaiModel}`
        : '';
  const matched = provider === 'gemini' || provider === 'openai'
    ? matchGlossaryEntries(text, settings.glossary)
    : [];
  const glossarySig = matched.map(([k, v]) => `${k}=${v}`).join(';');
  return crypto
    .createHash('sha256')
    .update(`${provider}|${modelTag}|${glossarySig}|${text}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/** 从内存缓存读取并刷新 LRU 位置 */
function getFromMemory(key) {
  if (!memoryCache.has(key)) return null;
  const val = memoryCache.get(key);
  memoryCache.delete(key);
  memoryCache.set(key, val);
  return val;
}

/** 写入内存 LRU 缓存 */
function setInMemory(key, entry) {
  if (memoryCache.has(key)) memoryCache.delete(key);
  memoryCache.set(key, entry);
  while (memoryCache.size > MAX_MEMORY_CACHE) {
    const oldest = memoryCache.keys().next().value;
    memoryCache.delete(oldest);
  }
}

/** 读取带 mtime + 节流快照的磁盘缓存，零变化时不触发 readFileSync / JSON.parse */
function readDiskCacheSnapshot(kind, hintPath = '') {
  const filePath = getCacheFilePath(kind, hintPath);
  const now = Date.now();
  const prev = diskCacheSnap.get(filePath);
  if (prev && now - prev.checkedAt < DISK_STAT_THROTTLE_MS) {
    return prev.data;
  }
  let st = null;
  try {
    st = fs.statSync(filePath);
  } catch {
    diskCacheSnap.set(filePath, { checkedAt: now, mtimeMs: -1, size: -1, data: null });
    return null;
  }
  if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
    prev.checkedAt = now;
    return prev.data;
  }
  const data = readJsonSafe(filePath, null);
  const normalized = data && typeof data === 'object' ? data : null;
  diskCacheSnap.set(filePath, {
    checkedAt: now,
    mtimeMs: st.mtimeMs,
    size: st.size,
    data: normalized,
  });
  return normalized;
}

/** 从磁盘缓存加载到内存（供 Sidecar 启动或同步 Hook 译文时使用） */
export function hydrateDiskCache(settings, hintPath = '') {
  const kinds = settings.persistCache ? ['persist', 'shared'] : ['shared'];
  for (const kind of kinds) {
    const data = readDiskCacheSnapshot(kind, hintPath);
    if (!data) continue;
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v.zh === 'string') {
        setInMemory(k, v);
      }
    }
  }
}

/** 写入指定磁盘缓存并裁剪上限，同时失效本地快照 */
function persistEntryToDisk(kind, key, entry, hintPath = '') {
  const filePath = getCacheFilePath(kind, hintPath);
  const maxEntries = kind === 'persist' ? MAX_PERSIST_DISK_CACHE : MAX_SHARED_DISK_CACHE;
  const current = readJsonSafe(filePath, {});
  const next = current && typeof current === 'object' ? { ...current } : {};
  next[key] = entry;
  const keys = Object.keys(next);
  if (keys.length > maxEntries) {
    keys.sort((a, b) => (next[a]?.ts || 0) - (next[b]?.ts || 0));
    for (const dropKey of keys.slice(0, keys.length - maxEntries)) {
      delete next[dropKey];
    }
  }
  writeJsonAtomic(filePath, next);
  diskCacheSnap.delete(filePath);
}

/** 查找缓存（先查内存，再按快照查磁盘共享/持久化缓存，零同步读盘风暴） */
export function lookupTranslationCache(key, settings, hintPath = '') {
  const mem = getFromMemory(key);
  if (mem) return mem;

  // Hook 共享缓存或持久化缓存回源检查（基于 mtime 快照，O(1) 命中）
  const kinds = settings.persistCache ? ['persist', 'shared'] : ['shared'];
  for (const kind of kinds) {
    const disk = readDiskCacheSnapshot(kind, hintPath);
    if (disk && disk[key] && typeof disk[key].zh === 'string') {
      setInMemory(key, disk[key]);
      return disk[key];
    }
  }
  return null;
}

/** 写入缓存（Sidecar 仅在勾选持久化时落盘；Hook 可通过 writeSharedDisk=true 与侧边栏共享） */
export function saveTranslationCache(key, zh, provider, settings, { writeSharedDisk = false, hintPath = '' } = {}) {
  const entry = { zh, provider, ts: Date.now() };
  setInMemory(key, entry);
  if (settings.persistCache) {
    persistEntryToDisk('persist', key, entry, hintPath);
  }
  if (writeSharedDisk) {
    persistEntryToDisk('shared', key, entry, hintPath);
  }
  return entry;
}

/** 获取当前内存缓存数量 */
export function getMemoryCacheSize() {
  return memoryCache.size;
}

/** 清空内存缓存与磁盘快照 */
export function clearMemoryCache() {
  memoryCache.clear();
  diskCacheSnap.clear();
}

/** 合并外部 AbortSignal 与超时信号 */
function createLinkedSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timer = null;
  const onAbort = () => controller.abort(externalSignal?.reason || new Error('已取消翻译'));
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || new Error('已取消翻译'));
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new Error(`翻译请求超时（>${timeoutMs}ms）`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * 基于 Node 原生 node:http / node:https 的零连接池请求封装（agent: false）
 * - 严格拒绝 3xx 重定向（等价于 redirect: 'error'）
 * - 请求结束立即释放底层 socket，彻底避开 Windows Node v24 undici 退出时的 UV_HANDLE_CLOSING 崩溃
 * - 支持普通响应体与 SSE 流式分片回调
 */
function nativeHttpRequest(urlStr, { method = 'GET', headers = {}, body = null, signal, onSseJson = null } = {}) {
  return new Promise((resolve, reject) => {
    let urlObj;
    try {
      urlObj = new URL(urlStr);
    } catch {
      reject(new Error(`非法请求地址: ${urlStr}`));
      return;
    }
    if (urlObj.protocol !== 'https:' && urlObj.protocol !== 'http:') {
      reject(new Error(`不支持的协议: ${urlObj.protocol}`));
      return;
    }
    if (signal?.aborted) {
      reject(signal.reason || new Error('请求已取消'));
      return;
    }

    const transport = urlObj.protocol === 'https:' ? https : http;
    const payloadBuf = body !== null && body !== undefined
      ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
      : null;

    const reqHeaders = {
      Connection: 'close',
      ...headers,
    };
    if (payloadBuf) {
      reqHeaders['Content-Length'] = String(payloadBuf.length);
    }

    let settled = false;
    let req;

    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('请求已取消');
      if (req) req.destroy(reason);
      finishErr(reason);
    };

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishOk = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req = transport.request(
      urlObj,
      {
        method,
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        const status = res.statusCode || 0;
        // 严格禁止重定向，防止代理/劫持跳往非预期域名
        if (status >= 300 && status < 400) {
          res.resume();
          res.destroy();
          finishErr(new Error(`拒绝非预期重定向（HTTP ${status}）`));
          return;
        }

        const isSse = typeof onSseJson === 'function' && status >= 200 && status < 300;
        let textBuf = '';
        let sseLineBuf = '';
        res.setEncoding('utf8');

        res.on('data', (chunk) => {
          if (!isSse) {
            textBuf += chunk;
            return;
          }
          sseLineBuf += chunk;
          const lines = sseLineBuf.split(/\r?\n/);
          sseLineBuf = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              onSseJson(JSON.parse(payload));
            } catch {
              // 忽略偶发非 JSON SSE 事件行
            }
          }
        });

        res.on('end', () => {
          if (isSse && sseLineBuf.trim().startsWith('data:')) {
            const payload = sseLineBuf.trim().slice(5).trim();
            if (payload && payload !== '[DONE]') {
              try {
                onSseJson(JSON.parse(payload));
              } catch {
                // 忽略
              }
            }
          }
          finishOk({ status, ok: status >= 200 && status < 300, text: textBuf });
        });

        res.on('error', (err) => finishErr(err));
      }
    );

    req.on('error', (err) => finishErr(err));
    if (payloadBuf) {
      req.write(payloadBuf);
    }
    req.end();
  });
}

/**
 * 引擎 1：Bing 免 Key 翻译（直连 edge.microsoft.com/translate/translatetext，多段自动批量合并）
 */
async function translateWithBing(text, { signal }) {
  const { masked, tokens, prefix } = protectTechnicalTokens(text);
  const chunks = splitIntoChunks(masked, 3200);

  const postBing = (fromParam) =>
    nativeHttpRequest(
      `https://edge.microsoft.com/translate/translatetext?from=${fromParam}&to=zh-Hans`,
      {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        body: chunks,
      }
    );

  let res = await postBing('');
  if (!res.ok) {
    res = await postBing('en');
  }
  if (!res.ok) {
    throw new Error(`Bing 翻译失败（HTTP ${res.status}）`);
  }

  let json;
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new Error('Bing 翻译返回了无效 JSON');
  }
  if (!Array.isArray(json) || json.length === 0) {
    throw new Error('Bing 翻译未返回有效文本');
  }

  const translatedChunks = json.map((item) => {
    const txt = typeof item === 'string' ? item : item?.translations?.[0]?.text;
    if (typeof txt !== 'string') throw new Error('Bing 翻译响应片段缺失');
    return txt;
  });

  return restoreTechnicalTokens(translatedChunks.join('\n\n'), tokens, prefix).trim();
}

/**
 * 引擎 2：Google 免 Key 翻译（遇到公共接口 429/503 限流时自动回退 Bing 免 Key 保障不断流）
 */
async function translateWithGoogle(text, { signal }) {
  const { masked, tokens, prefix } = protectTechnicalTokens(text);
  const chunks = splitIntoChunks(masked, 1800);
  const translatedChunks = [];

  for (const chunk of chunks) {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(chunk)}`;
    const res = await nativeHttpRequest(url, {
      method: 'GET',
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });
    if (res.status === 429 || res.status === 503) {
      return { zh: await translateWithBing(text, { signal }), fallbackProvider: 'bing' };
    }
    if (!res.ok) {
      throw new Error(`Google 翻译失败（HTTP ${res.status}）`);
    }
    let data;
    try {
      data = JSON.parse(res.text);
    } catch {
      throw new Error('Google 翻译返回了无效 JSON');
    }
    if (!Array.isArray(data?.[0])) {
      throw new Error('Google 翻译响应结构异常');
    }
    const piece = data[0].map((seg) => (Array.isArray(seg) ? String(seg[0] ?? '') : '')).join('');
    translatedChunks.push(piece);
  }

  return { zh: restoreTechnicalTokens(translatedChunks.join('\n\n'), tokens, prefix).trim(), fallbackProvider: '' };
}

/**
 * 引擎 3：Gemini API（直读环境变量 GEMINI_API_KEY，零明文落盘，支持 SSE 流式与命中术语表）
 */
async function translateWithGemini(text, settings, { signal, stream = true, onDelta }) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('未检测到环境变量 GEMINI_API_KEY，无法调用 Gemini 翻译');
  }
  const primaryModel = settings.geminiModel || 'gemini-flash-lite-latest';
  const matched = matchGlossaryEntries(text, settings.glossary);
  const systemPrompt = buildLlmSystemPrompt(matched);

  const extractVisibleText = (parts) => {
    if (!Array.isArray(parts)) return '';
    let out = '';
    for (const p of parts) {
      // 过滤模型内部思考片段，仅保留可见译文
      if (p && !p.thought && typeof p.text === 'string') {
        out += p.text;
      }
    }
    return out;
  };

  const callModel = async (model, useMinimalThinking) => {
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:${action}`;
    const generationConfig = { temperature: 0.2 };
    if (useMinimalThinking) {
      generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
    }
    const body = {
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig,
    };

    let acc = '';
    const res = await nativeHttpRequest(endpoint, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body,
      onSseJson: stream
        ? (chunk) => {
            const delta = extractVisibleText(chunk?.candidates?.[0]?.content?.parts);
            if (delta) {
              acc += delta;
              if (typeof onDelta === 'function') onDelta(acc);
            }
          }
        : null,
    });
    return { res, acc };
  };

  let attempt = await callModel(primaryModel, true);
  // 若所选模型不支持 thinkingLevel 字段（HTTP 400），自动降级为不带 thinkingConfig 重试
  if (attempt.res.status === 400) {
    attempt = await callModel(primaryModel, false);
  }
  // 若所选模型临时高负载 503 且非默认轻量模型，自动回退一次 gemini-flash-lite-latest
  if (attempt.res.status === 503 && primaryModel !== 'gemini-flash-lite-latest') {
    attempt = await callModel('gemini-flash-lite-latest', true);
  }

  if (!attempt.res.ok) {
    const errText = attempt.res.text || '';
    throw new Error(`Gemini 翻译失败（HTTP ${attempt.res.status}）${errText ? `: ${errText.slice(0, 160)}` : ''}`);
  }

  if (!stream) {
    const data = JSON.parse(attempt.res.text);
    const joined = extractVisibleText(data?.candidates?.[0]?.content?.parts).trim();
    if (!joined) throw new Error('Gemini 未返回有效译文');
    return joined;
  }

  const finalText = attempt.acc.trim();
  if (!finalText) throw new Error('Gemini 流式响应未返回有效译文');
  return finalText;
}

/**
 * 引擎 4：OpenAI 兼容接口（可用于 DeepSeek / 本地 Ollama / llama-server / 自定义网关）
 */
async function translateWithOpenAI(text, settings, { signal, stream = true, onDelta }) {
  const baseUrl = String(settings.openaiBaseUrl || '').trim().replace(/\/+$/, '');
  const model = String(settings.openaiModel || '').trim();
  if (!baseUrl) throw new Error('请先在设置中填写 OpenAI 兼容接口地址（Base URL）');
  if (!model) throw new Error('请先在设置中填写 OpenAI 兼容模型名称');

  const endpoint = baseUrl.endsWith('/chat/completions')
    ? baseUrl
    : `${baseUrl}/chat/completions`;
  const apiKey = getOpenaiApiKey(settings);
  const matched = matchGlossaryEntries(text, settings.glossary);
  const systemPrompt = buildLlmSystemPrompt(matched);

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let acc = '';
  const res = await nativeHttpRequest(endpoint, {
    method: 'POST',
    signal,
    headers,
    body: {
      model,
      temperature: 0.2,
      stream: Boolean(stream),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text },
      ],
    },
    onSseJson: stream
      ? (chunk) => {
          const delta = chunk?.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) {
            acc += delta;
            if (typeof onDelta === 'function') onDelta(acc);
          }
        }
      : null,
  });

  if (!res.ok) {
    const errText = res.text || '';
    throw new Error(`OpenAI 兼容接口失败（HTTP ${res.status}）${errText ? `: ${errText.slice(0, 160)}` : ''}`);
  }

  if (!stream) {
    const data = JSON.parse(res.text);
    const out = String(data?.choices?.[0]?.message?.content || '').trim();
    if (!out) throw new Error('OpenAI 兼容接口未返回有效译文');
    return out;
  }

  const finalText = acc.trim();
  if (!finalText) throw new Error('OpenAI 流式响应未返回有效译文');
  return finalText;
}

/**
 * 统一翻译入口
 * @param {string} text 待翻译的英文思考摘要
 * @param {object} settings 当前设置对象
 * @param {object} [options]
 * @param {string} [options.providerOverride] 覆盖本次使用的翻译引擎（例如单条使用 Gemini 精译）
 * @param {boolean} [options.force] 忽略缓存强制重译
 * @param {boolean} [options.stream] LLM 模式是否开启 SSE 流式回调
 * @param {number} [options.timeoutMs] 超时时间（毫秒）
 * @param {AbortSignal} [options.signal] 外部取消信号
 * @param {function} [options.onDelta] 流式增量回调 (fullPartialText) => void
 * @param {boolean} [options.writeSharedDisk] 是否写入 Hook 共享缓存
 * @param {string} [options.hintPath] 数据目录定位提示路径
 */
export async function translateText(text, settings, options = {}) {
  const cleaned = String(text || '').trim();
  const provider = options.providerOverride || settings.provider || 'bing';
  if (!cleaned) {
    return { zh: '', provider, cached: true, skipped: true };
  }
  if (isAlreadyChinese(cleaned)) {
    return { zh: cleaned, provider: 'native-zh', cached: true, skipped: true };
  }

  const cacheKey = computeCacheKey(cleaned, provider, settings);
  if (!options.force) {
    const hit = lookupTranslationCache(cacheKey, settings, options.hintPath);
    if (hit) {
      return { zh: hit.zh, provider: hit.provider || provider, cached: true, skipped: false };
    }
  }

  const defaultTimeout = provider === 'gemini' || provider === 'openai' ? 25_000 : 12_000;
  const { signal, cleanup } = createLinkedSignal(
    options.timeoutMs ?? defaultTimeout,
    options.signal
  );

  try {
    let zh = '';
    let usedProvider = provider;
    if (provider === 'bing') {
      zh = await translateWithBing(cleaned, { signal });
    } else if (provider === 'google') {
      const gRes = await translateWithGoogle(cleaned, { signal });
      zh = gRes.zh;
      if (gRes.fallbackProvider) usedProvider = gRes.fallbackProvider;
    } else if (provider === 'gemini') {
      zh = await translateWithGemini(cleaned, settings, {
        signal,
        stream: options.stream !== false,
        onDelta: options.onDelta,
      });
    } else if (provider === 'openai') {
      zh = await translateWithOpenAI(cleaned, settings, {
        signal,
        stream: options.stream !== false,
        onDelta: options.onDelta,
      });
    } else {
      throw new Error(`未知翻译引擎: ${provider}`);
    }

    saveTranslationCache(cacheKey, zh, usedProvider, settings, {
      writeSharedDisk: Boolean(options.writeSharedDisk),
      hintPath: options.hintPath,
    });
    return { zh, provider: usedProvider, cached: false, skipped: false };
  } finally {
    cleanup();
  }
}
