/**
 * PostInvocation 生命周期钩子：
 * 在工具调用间隙将本轮新产生的英文思考摘要同步翻译为简体中文，
 * 并通过 metadata.user_markdown 注入主聊天流（systemMessage 为空，绝不污染模型上下文）。
 * - 默认排版：带译文首句预览的 <details> 折叠块（可在设置中切回展开引用块或一键关闭）
 * - 超时/异常一律静默放行并输出 {}，绝不阻塞代理循环
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getHookCursorFilePath,
  loadSettings,
  readJsonSafe,
  writeJsonAtomic,
} from '../sidecars/think_panel/config.mjs';
import {
  isValidConvId,
  readThinkingStepsSince,
} from '../sidecars/think_panel/transcript.mjs';
import { translateText } from '../sidecars/think_panel/translator.mjs';

const MAX_CURSOR_CONVS = 200;
const MAX_STEPS_PER_HOOK = 3;
const HARD_DEADLINE_MS = 4800;

/** 安全输出严格 protojson 到 stdout（绝不调用 process.exit，让事件循环自然优雅退出以避开 Windows Node v24 libuv 断言） */
function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** 读取 stdin JSON（带防卡死超时，读完主动释放 stdin 句柄） */
function readStdinJson(timeoutMs = 1200) {
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const finish = (obj) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        process.stdin.pause();
        process.stdin.destroy();
      } catch {
        // 忽略关闭异常
      }
      resolve(obj);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { raw += chunk; });
    process.stdin.on('end', () => {
      try {
        finish(raw.trim() ? JSON.parse(raw) : null);
      } catch {
        finish(null);
      }
    });
    process.stdin.on('error', () => finish(null));
  });
}

/** 转义放进 HTML <summary> 的纯文本，防止破坏折叠标签 */
function escapeSummaryText(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 从中文译文中提取精炼首句预览 */
export function buildPreviewSnippet(zhText, maxLen = 36) {
  const plain = String(zhText || '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\d.\s]+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!plain) return '点击展开查看中文思考过程';
  // 优先截取到首个句号/换行，若仍偏长再按字数截断
  const firstSent = plain.split(/[。！？!?]/)[0]?.trim() || plain;
  const candidate = firstSent.length >= 10 && firstSent.length <= maxLen + 8 ? firstSent : plain;
  if (candidate.length <= maxLen) return candidate;
  return `${candidate.slice(0, maxLen).trim()}…`;
}

/** 格式化工具名称提示 */
function formatToolsBadge(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
  const unique = [...new Set(toolCalls)];
  const head = unique.slice(0, 2).join(', ');
  const tail = unique.length > 2 ? ` +${unique.length - 2}` : '';
  return `（${head}${tail}）`;
}

/** 根据用户偏好将单步译文排版为折叠块或引用块 */
export function formatInlineMarkdown(step, zhText, settings) {
  const toolsPart = formatToolsBadge(step.toolCalls);
  const cleanZh = String(zhText || '').trim();

  if (settings.inlineStyle === 'blockquote') {
    const quoted = cleanZh
      .split(/\r?\n/)
      .map((line) => (line.trim() ? `> ${line}` : '>'))
      .join('\n');
    return `> **💭 思考 #${step.stepIndex}${toolsPart}**\n>\n${quoted}`;
  }

  // 默认：带首句预览的 <details> 折叠块（<summary> 后留空行以确保内部 Markdown 正常渲染）
  const preview = escapeSummaryText(buildPreviewSnippet(cleanZh, settings.inlinePreviewLen || 36));
  const title = escapeSummaryText(`💭 思考 #${step.stepIndex}${toolsPart}：`);
  return `<details>\n<summary>${title}${preview}</summary>\n\n${cleanZh}\n\n</details>`;
}

/** 读取并裁剪会话游标表 */
function loadCursors(hintPath) {
  const data = readJsonSafe(getHookCursorFilePath(hintPath), {});
  return data && typeof data === 'object' ? data : {};
}

function saveCursors(cursors, hintPath) {
  const entries = Object.entries(cursors);
  if (entries.length > MAX_CURSOR_CONVS) {
    entries.sort((a, b) => (a[1]?.ts || 0) - (b[1]?.ts || 0));
    for (const [dropId] of entries.slice(0, entries.length - MAX_CURSOR_CONVS)) {
      delete cursors[dropId];
    }
  }
  writeJsonAtomic(getHookCursorFilePath(hintPath), cursors);
}

async function main() {
  const startedAt = Date.now();
  const payload = await readStdinJson();
  if (!payload || typeof payload !== 'object') {
    emit({});
    return;
  }

  const convId = String(payload.conversationId || '').trim();
  const transcriptPath = String(payload.transcriptPath || '').trim();
  const initialNumSteps = Number.isInteger(payload.initialNumSteps) ? payload.initialNumSteps : -1;

  if (!isValidConvId(convId) && !transcriptPath) {
    emit({});
    return;
  }

  const settings = loadSettings(transcriptPath);
  if (!settings.inlineHook) {
    emit({});
    return;
  }

  const cursorKey = convId || transcriptPath;
  const cursors = loadCursors(transcriptPath);
  const prevCursor = Number.isInteger(cursors[cursorKey]?.lastStep)
    ? cursors[cursorKey].lastStep
    : -1;

  // 只抓取游标之后且属于当前调用的新思考步骤
  const floorByInvocation = initialNumSteps >= 0 ? initialNumSteps - 1 : -1;
  const afterStepIndex = Math.max(prevCursor, floorByInvocation);

  let newSteps = readThinkingStepsSince(transcriptPath, convId, afterStepIndex);
  if (newSteps.length === 0) {
    emit({});
    return;
  }
  if (newSteps.length > MAX_STEPS_PER_HOOK) {
    newSteps = newSteps.slice(-MAX_STEPS_PER_HOOK);
  }

  const blocks = [];
  let maxInjectedStep = prevCursor;

  for (const step of newSteps) {
    const remainingBudget = HARD_DEADLINE_MS - (Date.now() - startedAt);
    if (remainingBudget < 600) break;

    const timeoutMs = Math.min(settings.inlineTimeoutMs || 3500, remainingBudget);
    try {
      const res = await translateText(step.thinking, settings, {
        stream: false,
        timeoutMs,
        writeSharedDisk: true,
        hintPath: transcriptPath,
      });

      // 已是中文原文则无需额外重复注入，只推进游标
      if (res.skipped && res.provider === 'native-zh') {
        maxInjectedStep = Math.max(maxInjectedStep, step.stepIndex);
        continue;
      }
      if (res.zh && res.zh.trim()) {
        blocks.push(formatInlineMarkdown(step, res.zh, settings));
        maxInjectedStep = Math.max(maxInjectedStep, step.stepIndex);
      }
    } catch {
      // 单步超时或失败时静默放行，不推进游标以便后续右侧栏照常翻译
    }
  }

  if (maxInjectedStep > prevCursor) {
    cursors[cursorKey] = { lastStep: maxInjectedStep, ts: Date.now() };
    try {
      saveCursors(cursors, transcriptPath);
    } catch {
      // 忽略游标写入失败
    }
  }

  if (blocks.length === 0) {
    emit({});
    return;
  }

  emit({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: blocks.join('\n\n'),
          },
        },
      },
    ],
  });
}

// 仅作为主脚本直接执行时运行（使用 pathToFileURL 兼容 Windows 相对路径与盘符大小写）
const isDirectRun = Boolean(
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase()
);
if (isDirectRun) {
  main().catch(() => emit({}));
}
