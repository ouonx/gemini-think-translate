/**
 * 会话日志只读解析模块
 * - 增量只读 brain/<convId>/.system_generated/logs/transcript.jsonl
 * - 仅当 truncated_fields 含 thinking 时懒回源 transcript_full.jsonl
 * - 自动解析 annotations/<convId>.pbtxt 标题与潜在支线提问（/btw）
 * - 自动发现 .system_generated/subagents/*.json 子代理通道
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveAntigravityDir } from './config.mjs';

const CONV_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

/** 校验会话 ID 合法性，防止路径穿越 */
export function isValidConvId(convId) {
  return typeof convId === 'string' && CONV_ID_RE.test(convId);
}

/**
 * 安全拼接 brain/<convId> 目录并验证仍在 brainRoot 内
 */
export function resolveConvDir(convId, antigravityDir = resolveAntigravityDir()) {
  if (!isValidConvId(convId)) return null;
  const brainRoot = path.resolve(antigravityDir, 'brain');
  const target = path.resolve(brainRoot, convId);
  const rel = path.relative(brainRoot, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return target;
}

/** 获取会话的紧凑日志与完整日志路径 */
export function getTranscriptPaths(convId, antigravityDir = resolveAntigravityDir()) {
  const dir = resolveConvDir(convId, antigravityDir);
  if (!dir) return null;
  const logsDir = path.join(dir, '.system_generated', 'logs');
  return {
    compactPath: path.join(logsDir, 'transcript.jsonl'),
    fullPath: path.join(logsDir, 'transcript_full.jsonl'),
  };
}

/**
 * 解码 protobuf text format 字符串字面量（兼容直接 UTF-8 中文及 \345\274\200 八进制字节序列）
 */
export function decodePbtxtString(raw) {
  if (typeof raw !== 'string') return '';
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= '0' && next <= '7') {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
      if (next === 'n') { bytes.push(0x0a); i++; continue; }
      if (next === 'r') { bytes.push(0x0d); i++; continue; }
      if (next === 't') { bytes.push(0x09); i++; continue; }
      if (next === '"' || next === '\\' || next === "'") {
        bytes.push(next.charCodeAt(0));
        i++;
        continue;
      }
    }
    const buf = Buffer.from(ch, 'utf8');
    for (const b of buf) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * 解析单份 annotations/<convId>.pbtxt
 */
export function readAnnotation(convId, antigravityDir = resolveAntigravityDir()) {
  if (!isValidConvId(convId)) return null;
  const filePath = path.join(antigravityDir, 'annotations', `${convId}.pbtxt`);
  try {
    if (!fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, 'utf8');
    const titleMatch = text.match(/\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/);
    const timeMatch = text.match(/last_user_view_time\s*:\s*\{[^}]*seconds\s*:\s*(\d+)/);
    const parentMatch = text.match(/\bparent_conversation_id\s*:\s*"((?:[^"\\]|\\.)*)"/);
    const archivedMatch = text.match(/\barchived\s*:\s*true\b/);
    return {
      convId,
      title: titleMatch ? decodePbtxtString(titleMatch[1]).trim() : '',
      lastViewSec: timeMatch ? Number(timeMatch[1]) : 0,
      parentConvId: parentMatch ? decodePbtxtString(parentMatch[1]).trim() : '',
      archived: Boolean(archivedMatch),
    };
  } catch {
    return null;
  }
}

/**
 * 列出本机近期会话（优先按最近查看时间与日志修改时间排序）
 */
export function listConversations(limit = 40, antigravityDir = resolveAntigravityDir()) {
  const brainDir = path.join(antigravityDir, 'brain');
  if (!fs.existsSync(brainDir)) return [];

  let entries = [];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !isValidConvId(ent.name)) continue;
    const convId = ent.name;
    const compactPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    let mtimeMs = 0;
    try {
      const st = fs.statSync(compactPath);
      if (!st.isFile() || st.size === 0) continue;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    const ann = readAnnotation(convId, antigravityDir);
    // 跳过标注为支线子会话的条目（它们会归属到父会话的支线通道里）
    if (ann?.parentConvId) continue;

    items.push({
      convId,
      title: ann?.title || convId.slice(0, 8),
      mtimeMs,
      lastViewMs: ann?.lastViewSec ? ann.lastViewSec * 1000 : 0,
      archived: Boolean(ann?.archived),
    });
  }

  items.sort((a, b) => Math.max(b.mtimeMs, b.lastViewMs) - Math.max(a.mtimeMs, a.lastViewMs));
  return items.slice(0, limit);
}

/**
 * 发现指定会话下的全部可用通道：主对话 + 子代理（Subagents）+ 支线提问（/btw）
 */
export function discoverChannels(convId, antigravityDir = resolveAntigravityDir()) {
  if (!isValidConvId(convId)) return [];
  const mainAnn = readAnnotation(convId, antigravityDir);
  const channels = [
    {
      id: 'main',
      kind: 'main',
      convId,
      label: '主对话',
      subtitle: mainAnn?.title || convId.slice(0, 8),
      state: 'active',
    },
  ];

  // 1. 发现 Subagents（.system_generated/subagents/*.json）
  const convDir = resolveConvDir(convId, antigravityDir);
  if (convDir) {
    const subDir = path.join(convDir, '.system_generated', 'subagents');
    try {
      if (fs.existsSync(subDir)) {
        const files = fs.readdirSync(subDir).filter((f) => f.endsWith('.json'));
        const subs = [];
        for (const f of files) {
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(subDir, f), 'utf8'));
            const subId = meta?.conversationId;
            if (!isValidConvId(subId)) continue;
            const paths = getTranscriptPaths(subId, antigravityDir);
            if (!paths || !fs.existsSync(paths.compactPath)) continue;
            const role = String(meta?.subagentDescriptor?.role || meta?.subagentDescriptor?.typeName || '子代理').trim();
            subs.push({
              id: `sub:${subId}`,
              kind: 'subagent',
              convId: subId,
              label: role,
              typeName: String(meta?.subagentDescriptor?.typeName || ''),
              spawnStepIndex: Number(meta?.spawnStepIndex || 0),
              state: String(meta?.state || ''),
            });
          } catch {
            // 忽略单个损坏的子代理元数据
          }
        }
        subs.sort((a, b) => a.spawnStepIndex - b.spawnStepIndex);
        channels.push(...subs);
      }
    } catch {
      // 忽略目录读取错误
    }
  }

  // 2. 发现支线提问（annotations 中声明 parent_conversation_id 指向当前会话的条目）
  const annDir = path.join(antigravityDir, 'annotations');
  try {
    if (fs.existsSync(annDir)) {
      const files = fs.readdirSync(annDir).filter((f) => f.endsWith('.pbtxt'));
      for (const f of files) {
        const childId = f.slice(0, -6);
        if (!isValidConvId(childId) || childId === convId) continue;
        // 快速文本预筛，避免对无关文件做完整解析
        const raw = fs.readFileSync(path.join(annDir, f), 'utf8');
        if (!raw.includes(convId)) continue;
        const ann = readAnnotation(childId, antigravityDir);
        if (ann?.parentConvId !== convId) continue;
        const paths = getTranscriptPaths(childId, antigravityDir);
        if (!paths || !fs.existsSync(paths.compactPath)) continue;
        channels.push({
          id: `btw:${childId}`,
          kind: 'btw',
          convId: childId,
          label: ann.title ? `支线: ${ann.title}` : `支线 ${childId.slice(0, 6)}`,
          state: 'btw',
        });
      }
    }
  } catch {
    // 忽略支线扫描错误
  }

  return channels;
}

/** 规范化单步中的 tool_calls 为简短工具名称数组 */
function extractToolNames(rawToolCalls) {
  if (!Array.isArray(rawToolCalls)) return [];
  const names = [];
  for (const item of rawToolCalls) {
    if (typeof item === 'string' && item.trim()) {
      names.push(item.trim());
    } else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
      names.push(item.name.trim());
    }
  }
  return names;
}

/** 提取用户请求简短摘要，用于界面上下文提示 */
function summarizeUserRequest(content) {
  if (typeof content !== 'string') return '';
  const cleaned = content
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 48 ? `${cleaned.slice(0, 48)}…` : cleaned;
}

/** 计算文本指纹 */
export function hashThinking(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 按需从 transcript_full.jsonl 精准回源某一步的完整 thinking 字段
 */
export function lookupFullThinking(fullPath, targetStepIndex, lineHint = -1) {
  if (!fullPath || !fs.existsSync(fullPath)) return null;
  try {
    const content = fs.readFileSync(fullPath, 'utf8');
    const lines = content.split(/\r?\n/);
    // 优先命中相同行号
    if (lineHint >= 0 && lineHint < lines.length && lines[lineHint]) {
      try {
        const obj = JSON.parse(lines[lineHint]);
        if (obj && obj.step_index === targetStepIndex && typeof obj.thinking === 'string' && obj.thinking.trim()) {
          return obj.thinking;
        }
      } catch {
        // 回退顺序扫描
      }
    }
    // 行号偏移时按 step_index 精确匹配
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.step_index === targetStepIndex && typeof obj.thinking === 'string' && obj.thinking.trim()) {
          return obj.thinking;
        }
      } catch {
        // 跳过不完整行
      }
    }
  } catch {
    // 忽略回源失败，沿用紧凑版本
  }
  return null;
}

/**
 * 增量只读解析器（供 Sidecar 面板长驻进程使用）
 */
export class TranscriptReader {
  constructor(convId, antigravityDir = resolveAntigravityDir()) {
    this.convId = convId;
    this.antigravityDir = antigravityDir;
    const paths = getTranscriptPaths(convId, antigravityDir);
    this.compactPath = paths?.compactPath || '';
    this.fullPath = paths?.fullPath || '';
    this.reset();
  }

  reset() {
    this.offset = 0;
    this.remainder = '';
    this.lineCount = 0;
    this.lastMtimeMs = 0;
    this.lastSize = 0;
    this.lastUserTurn = '';
    /** @type {Map<number, object>} 按 stepIndex 去重保序 */
    this.stepsByIndex = new Map();
  }

  /**
   * 增量拉取新增日志行，返回是否有新变化与全部思考步骤数组
   */
  sync() {
    if (!this.compactPath || !fs.existsSync(this.compactPath)) {
      return { changed: false, steps: this.getSteps() };
    }

    let st;
    try {
      st = fs.statSync(this.compactPath);
    } catch {
      return { changed: false, steps: this.getSteps() };
    }

    // 文件未变化时零 IO 快速返回
    if (st.size === this.lastSize && st.mtimeMs === this.lastMtimeMs) {
      return { changed: false, steps: this.getSteps() };
    }

    // 文件被截断或轮转时重置重读
    if (st.size < this.offset) {
      this.reset();
    }

    let changed = false;
    const bytesToRead = st.size - this.offset;
    if (bytesToRead > 0) {
      const fd = fs.openSync(this.compactPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(bytesToRead);
        const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, this.offset);
        this.offset += bytesRead;
        const chunk = this.remainder + buf.subarray(0, bytesRead).toString('utf8');
        const lines = chunk.split(/\r?\n/);
        this.remainder = lines.pop() ?? '';

        for (const rawLine of lines) {
          const lineIdx = this.lineCount++;
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          let obj;
          try {
            obj = JSON.parse(trimmed);
          } catch {
            continue;
          }
          if (this.#ingestRecord(obj, lineIdx)) {
            changed = true;
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    }

    this.lastSize = st.size;
    this.lastMtimeMs = st.mtimeMs;
    return { changed, steps: this.getSteps() };
  }

  #ingestRecord(obj, lineIdx) {
    if (!obj || typeof obj !== 'object') return false;
    if (obj.type === 'USER_INPUT' && obj.content) {
      this.lastUserTurn = summarizeUserRequest(obj.content);
      return false;
    }
    if (obj.type !== 'PLANNER_RESPONSE') return false;
    if (typeof obj.thinking !== 'string' || !obj.thinking.trim()) return false;

    const stepIndex = Number.isInteger(obj.step_index) ? obj.step_index : lineIdx;
    let thinking = obj.thinking.trim();
    const truncated = Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('thinking');
    let recoveredFromFull = false;

    if (truncated) {
      const fullText = lookupFullThinking(this.fullPath, stepIndex, lineIdx);
      if (fullText && fullText.trim().length > thinking.length) {
        thinking = fullText.trim();
        recoveredFromFull = true;
      }
    }

    const hash = hashThinking(thinking);
    const prev = this.stepsByIndex.get(stepIndex);
    if (prev && prev.hash === hash && prev.status === String(obj.status || '')) {
      return false;
    }

    this.stepsByIndex.set(stepIndex, {
      stepIndex,
      thinking,
      hash,
      createdAt: String(obj.created_at || ''),
      model: String(obj.model || ''),
      status: String(obj.status || 'DONE'),
      toolCalls: extractToolNames(obj.tool_calls),
      truncated,
      recoveredFromFull,
      userTurn: this.lastUserTurn,
    });
    return true;
  }

  getSteps() {
    return [...this.stepsByIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  }
}

/**
 * 轻量一次性读取函数（供 PostInvocation Hook 快速读取新增思考步骤）
 * @param {string} transcriptPath Hook 传入的 transcriptPath（若缺失则按 convId 回推）
 * @param {string} convId 会话 ID
 * @param {number} afterStepIndex 仅返回 stepIndex > afterStepIndex 的思考步骤
 */
export function readThinkingStepsSince(transcriptPath, convId, afterStepIndex = -1) {
  let compactPath = transcriptPath ? path.resolve(transcriptPath) : '';
  if (!compactPath || !fs.existsSync(compactPath)) {
    const paths = getTranscriptPaths(convId);
    compactPath = paths?.compactPath || '';
  }
  if (!compactPath || !fs.existsSync(compactPath)) return [];

  const fullPath = path.join(path.dirname(compactPath), 'transcript_full.jsonl');
  let raw;
  try {
    raw = fs.readFileSync(compactPath, 'utf8');
  } catch {
    return [];
  }

  const lines = raw.split(/\r?\n/);
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type !== 'PLANNER_RESPONSE') continue;
    if (typeof obj.thinking !== 'string' || !obj.thinking.trim()) continue;

    const stepIndex = Number.isInteger(obj.step_index) ? obj.step_index : i;
    if (stepIndex <= afterStepIndex) continue;

    let thinking = obj.thinking.trim();
    const truncated = Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('thinking');
    if (truncated) {
      const fullText = lookupFullThinking(fullPath, stepIndex, i);
      if (fullText && fullText.trim().length > thinking.length) {
        thinking = fullText.trim();
      }
    }

    result.push({
      stepIndex,
      thinking,
      hash: hashThinking(thinking),
      createdAt: String(obj.created_at || ''),
      model: String(obj.model || ''),
      status: String(obj.status || 'DONE'),
      toolCalls: extractToolNames(obj.tool_calls),
    });
  }

  result.sort((a, b) => a.stepIndex - b.stepIndex);
  return result;
}
