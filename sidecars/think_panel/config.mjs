/**
 * 配置管理、路径定位、术语表与原子磁盘存储模块
 * 供 Sidecar 服务与 PostInvocation Hook 共用，确保两边读写同一份设置与共享缓存。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/** 默认技术术语表（仅在 LLM 翻译模式且当前段落命中时按需注入） */
export const DEFAULT_GLOSSARY = {
  'Sidecar': 'Sidecar 辅助进程',
  'Hook': 'Hook 钩子',
  'PostInvocation': 'PostInvocation（调用后钩子）',
  'PreInvocation': 'PreInvocation（调用前钩子）',
  'Transcript': '会话日志（transcript）',
  'Subagent': '子代理（Subagent）',
  'Workspace': '工作区',
  'Artifact': '产物（Artifact）',
  'Fallback': '回退方案',
  'Token': 'Token',
  'Payload': '载荷（Payload）',
  'Prompt': '提示词',
  'Cache': '缓存',
  'Streaming': '流式输出',
  'Truncated': '已截断',
  'Placeholder': '占位符',
  'Endpoint': '端点',
  'Schema': '数据结构（Schema）',
};

/** 允许的枚举值白名单 */
export const VALID_PROVIDERS = new Set(['bing', 'google', 'gemini', 'openai']);
export const VALID_VIEW_MODES = new Set(['zh', 'bilingual', 'en']);
export const VALID_INLINE_STYLES = new Set(['details', 'blockquote']);

/** 默认配置（1A 默认 Bing 免 Key + 2B 默认开启内联 Hook + 带首句预览的折叠块） */
export const DEFAULT_SETTINGS = {
  provider: 'bing',
  autoTranslate: true,
  viewMode: 'zh',
  inlineHook: true,
  inlineStyle: 'details',
  inlinePreviewLen: 36,
  inlineTimeoutMs: 3500,
  persistCache: false,
  geminiModel: 'gemini-flash-lite-latest',
  openaiBaseUrl: '',
  openaiModel: '',
  openaiApiKey: '',
  glossary: { ...DEFAULT_GLOSSARY },
};

/**
 * 定位 Antigravity 主数据目录（例如 ~/.gemini/antigravity）
 * @param {string} [hintPath] 可选提示路径（如 Hook 传入的 transcriptPath）
 * @returns {string}
 */
export function resolveAntigravityDir(hintPath = '') {
  if (process.env.ANTIGRAVITY_DATA_DIR && fs.existsSync(process.env.ANTIGRAVITY_DATA_DIR)) {
    return path.resolve(process.env.ANTIGRAVITY_DATA_DIR);
  }
  if (hintPath) {
    const normalized = path.resolve(hintPath);
    const marker = `${path.sep}brain${path.sep}`;
    const idx = normalized.toLowerCase().lastIndexOf(marker.toLowerCase());
    if (idx > 0) {
      return normalized.slice(0, idx);
    }
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

/**
 * 定位本插件持久化数据目录（Sidecar 与 Hook 共用同一目录）
 * 测试环境可通过 THINK_TRANSLATE_DATA_DIR 环境变量隔离，避免污染正式数据。
 * @param {string} [hintPath]
 * @returns {string}
 */
export function resolveDataDir(hintPath = '') {
  if (process.env.THINK_TRANSLATE_DATA_DIR) {
    return path.resolve(process.env.THINK_TRANSLATE_DATA_DIR);
  }
  return path.join(resolveAntigravityDir(hintPath), 'sidecar_data', 'think-translate');
}

/** 确保目录存在 */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/** 安全读取 JSON 文件，不存在或损坏时返回兜底值 */
export function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** 原子写入 JSON 文件，防止 Sidecar 与 Hook 并发写入导致半截文件 */
export function writeJsonAtomic(filePath, value) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Windows 下目标文件瞬时占用时回退为覆盖写并清理临时文件
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
  }
}

/** 规范化术语表对象，清理空键值与过长内容 */
export function sanitizeGlossary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_GLOSSARY };
  }
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 200) break;
    const key = String(k ?? '').trim().slice(0, 80);
    const val = String(v ?? '').trim().slice(0, 120);
    if (key && val) {
      out[key] = val;
      count++;
    }
  }
  return out;
}

/** 校验并合并设置，绝不持久化任何 geminiApiKey 字段 */
export function normalizeSettings(raw, base = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const merged = {
    provider: VALID_PROVIDERS.has(src.provider) ? src.provider : base.provider,
    autoTranslate: typeof src.autoTranslate === 'boolean' ? src.autoTranslate : base.autoTranslate,
    viewMode: VALID_VIEW_MODES.has(src.viewMode) ? src.viewMode : base.viewMode,
    inlineHook: typeof src.inlineHook === 'boolean' ? src.inlineHook : base.inlineHook,
    inlineStyle: VALID_INLINE_STYLES.has(src.inlineStyle) ? src.inlineStyle : base.inlineStyle,
    inlinePreviewLen: clampInt(src.inlinePreviewLen, 16, 80, base.inlinePreviewLen),
    inlineTimeoutMs: clampInt(src.inlineTimeoutMs, 1500, 5500, base.inlineTimeoutMs),
    persistCache: typeof src.persistCache === 'boolean' ? src.persistCache : base.persistCache,
    geminiModel: sanitizeModelName(src.geminiModel, base.geminiModel),
    openaiBaseUrl: sanitizeBaseUrl(src.openaiBaseUrl, base.openaiBaseUrl),
    openaiModel: sanitizeModelName(src.openaiModel, base.openaiModel, true),
    openaiApiKey: typeof src.openaiApiKey === 'string'
      ? src.openaiApiKey.trim().slice(0, 256)
      : base.openaiApiKey,
    glossary: src.glossary !== undefined ? sanitizeGlossary(src.glossary) : { ...base.glossary },
  };
  return merged;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeModelName(val, fallback, allowEmpty = false) {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  if (!trimmed) return allowEmpty ? '' : fallback;
  // 限制为常见模型名字符，避免路径注入或异常控制字符
  if (!/^[a-zA-Z0-9._:/-]{1,120}$/.test(trimmed)) return fallback;
  return trimmed;
}

function sanitizeBaseUrl(val, fallback) {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return fallback;
  }
}

/** 读取持久化设置 */
export function loadSettings(hintPath = '') {
  const filePath = path.join(resolveDataDir(hintPath), 'settings.json');
  const saved = readJsonSafe(filePath, null);
  return normalizeSettings(saved, DEFAULT_SETTINGS);
}

/** 保存设置（保留未修改的 openaiApiKey，永不写入 GEMINI_API_KEY） */
export function saveSettings(patch, hintPath = '') {
  const current = loadSettings(hintPath);
  const nextPatch = { ...(patch || {}) };
  // 前端未主动重新输入 openaiApiKey 时保留旧值；传入 "__CLEAR__" 时清空
  if (nextPatch.openaiApiKey === undefined) {
    nextPatch.openaiApiKey = current.openaiApiKey;
  } else if (nextPatch.openaiApiKey === '__CLEAR__') {
    nextPatch.openaiApiKey = '';
  }
  // 彻底忽略任何企图写入 geminiApiKey 的字段
  delete nextPatch.geminiApiKey;

  const merged = normalizeSettings(nextPatch, current);
  const filePath = path.join(resolveDataDir(hintPath), 'settings.json');
  writeJsonAtomic(filePath, merged);
  return merged;
}

/** 返回可安全暴露给前端的脱敏设置对象 */
export function toPublicSettings(settings) {
  const geminiEnvReady = Boolean(getGeminiApiKey());
  const openaiEnvReady = Boolean(String(process.env.OPENAI_API_KEY || '').trim());
  return {
    provider: settings.provider,
    autoTranslate: settings.autoTranslate,
    viewMode: settings.viewMode,
    inlineHook: settings.inlineHook,
    inlineStyle: settings.inlineStyle,
    inlinePreviewLen: settings.inlinePreviewLen,
    inlineTimeoutMs: settings.inlineTimeoutMs,
    persistCache: settings.persistCache,
    geminiModel: settings.geminiModel,
    openaiBaseUrl: settings.openaiBaseUrl,
    openaiModel: settings.openaiModel,
    hasOpenaiApiKey: Boolean(settings.openaiApiKey),
    openaiEnvReady,
    geminiEnvReady,
    glossary: settings.glossary,
  };
}

/** 实时从环境变量读取 GEMINI_API_KEY（绝不落盘、绝不记录日志） */
export function getGeminiApiKey() {
  return String(process.env.GEMINI_API_KEY || '').trim();
}

/** 实时获取 OpenAI 兼容接口密钥（优先设置项，其次环境变量 OPENAI_API_KEY） */
export function getOpenaiApiKey(settings) {
  return String(settings?.openaiApiKey || process.env.OPENAI_API_KEY || '').trim();
}

/** 获取缓存文件路径 */
export function getCacheFilePath(kind = 'shared', hintPath = '') {
  const name = kind === 'persist' ? 'cache.json' : 'shared_cache.json';
  return path.join(resolveDataDir(hintPath), name);
}

/** 获取 Hook 游标文件路径 */
export function getHookCursorFilePath(hintPath = '') {
  return path.join(resolveDataDir(hintPath), 'hook_cursors.json');
}

/**
 * 清除磁盘缓存文件（包含持久化缓存与 Hook 共享缓存）
 */
export function clearDiskCaches(hintPath = '') {
  for (const kind of ['shared', 'persist']) {
    const filePath = getCacheFilePath(kind, hintPath);
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // 忽略删除异常
    }
  }
}
