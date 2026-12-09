import { InputError, requireText } from '../common.js';
import { memoryModelSettings } from '../memory-config.js';

export interface ChatParams {
  system: string;
  prompt: string;
  label?: string;
}

export interface LlmClient {
  chat(params: ChatParams): Promise<string>;
}

interface ChatCompletionChoice {
  finish_reason?: unknown;
  message?: {
    content?: unknown;
    reasoning_content?: unknown;
    reasoning?: unknown;
  };
}

function extractMessageText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!Array.isArray(value)) return undefined;
  const text = value
    .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string')
      ? (part as { text: string }).text
      : '')
    .join('\n')
    .trim();
  return text || undefined;
}

export interface ModelClientOverrides {
  timeoutMs?: number;
}

const DEFAULT_LLM_TIMEOUT_MS = 240_000;
const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 504]);
const TRANSIENT_RETRY_DELAY_MS = 1_500;

function isTransientTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || error.name === 'AbortError';
}

/** 根据项目与全局配置构建 OpenAI 兼容聊天客户端。 */
export function createModelClient(root: string, overrides?: ModelClientOverrides): LlmClient {
  const settings = memoryModelSettings(root);
  const url = new URL(requireText(settings.baseUrl, 'LLM base URL (kb config, config.json, or AGENT_MEMORY_LLM_BASE_URL)'));
  if (!['http:', 'https:'].includes(url.protocol)) throw new InputError('LLM endpoint must use HTTP or HTTPS');
  if (!url.pathname.endsWith('/chat/completions')) {
    url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions';
  }
  const model = requireText(settings.model, 'LLM model (kb config, config.json, or AGENT_MEMORY_LLM_MODEL)');
  const key = settings.apiKey;
  const timeoutMs = overrides?.timeoutMs ?? settings.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const payloadBase: Record<string, unknown> = {
    ...(settings.extraBody ?? {}),
    model,
    ...(settings.reasoningEffort !== undefined ? { reasoning_effort: settings.reasoningEffort } : {}),
    ...(settings.temperature !== undefined ? { temperature: settings.temperature } : {}),
    ...(settings.maxTokens !== undefined ? { max_tokens: settings.maxTokens } : {}),
    ...(settings.topP !== undefined ? { top_p: settings.topP } : {}),
  };
  const sendOnce = async (system: string, prompt: string) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key && { Authorization: `Bearer ${key}` }) },
      body: JSON.stringify({
        ...payloadBase,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok && !TRANSIENT_HTTP_STATUSES.has(response.status)) {
      let rawBody = '';
      try {
        rawBody = await response.text();
      } catch {
        throw new Error(`LLM request failed (HTTP ${response.status})`);
      }
      return { response, rawBody };
    }
    const rawBody = await response.text();
    return { response, rawBody };
  };
  return {
    async chat({ system, prompt }) {
      let result: { response: Response; rawBody: string } | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const next = await sendOnce(system, prompt);
          if (attempt === 0 && !next.response.ok && TRANSIENT_HTTP_STATUSES.has(next.response.status)) {
            await new Promise(resolve => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
            continue;
          }
          result = next;
          break;
        } catch (error) {
          if (attempt === 0 && isTransientTimeoutError(error)) {
            await new Promise(resolve => setTimeout(resolve, TRANSIENT_RETRY_DELAY_MS));
            continue;
          }
          throw error;
        }
      }
      const { response, rawBody } = result!;
      if (!response.ok) {
        const detail = rawBody.trim().slice(0, 200);
        throw new Error(`LLM request failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
      }
      let data: { choices?: ChatCompletionChoice[]; error?: unknown };
      try {
        data = JSON.parse(rawBody) as { choices?: ChatCompletionChoice[]; error?: unknown };
      } catch {
        throw new Error(`LLM endpoint returned non-JSON response (HTTP ${response.status}): ${rawBody.trim().slice(0, 160)}`);
      }
      if (!data.choices?.length && data.error !== undefined) {
        const message = data.error && typeof data.error === 'object' && typeof (data.error as { message?: unknown }).message === 'string'
          ? (data.error as { message: string }).message
          : typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
        throw new Error(`LLM request failed: ${message.trim().slice(0, 200)}`);
      }
      const choice = data.choices?.[0];
      const content = extractMessageText(choice?.message?.content);
      if (choice?.finish_reason === 'length') {
        throw new InputError(
          content
            ? 'LLM response truncated (finish_reason=length)'
            : 'LLM response truncated (finish_reason=length) before emitting content',
        );
      }
      if (content) return content;
      if (extractMessageText(choice?.message?.reasoning_content) || extractMessageText(choice?.message?.reasoning)) {
        throw new InputError('LLM response content was empty (only reasoning output was returned)');
      }
      return requireText(choice?.message?.content, 'LLM response content');
    },
  };
}

/** 剥离推理模型输出的思维链标签块，兼容缺失开标签仅保留闭合标签的模板。 */
export function stripThinkingBlocks(raw: string): string {
  const closed = raw.replace(/<(think|thought)>[\s\S]*?<\/\1>\s*/gi, '').trim();
  if (!closed || /^[\[{`]/.test(closed)) return closed;
  const leadingClose = closed.match(/^[\s\S]*?<\/(?:think|thought)>\s*/i);
  if (leadingClose && !/<(?:think|thought)>/i.test(leadingClose[0])) {
    return closed.slice(leadingClose[0].length).trim();
  }
  return closed.replace(/<(?:think|thought)>[\s\S]*$/i, '').trim();
}

function skipWhitespace(text: string, index: number): number {
  while (index < text.length && /\s/.test(text[index]!)) index++;
  return index;
}

function looksLikeClosingFollow(text: string, afterBracketIndex: number, allowNewlineStop = false): boolean {
  let i = afterBracketIndex;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  if (i >= text.length) return true;
  if (allowNewlineStop && (text[i] === '\n' || text[i] === '\r')) return true;
  const nextIdx = skipWhitespace(text, i);
  if (nextIdx >= text.length) return true;
  const ch = text[nextIdx];
  return ch === ',' || ch === '}' || ch === ']';
}

function looksLikeValueStart(text: string, index: number): boolean {
  if (index >= text.length) return false;
  const ch = text[index]!;
  if (ch === '"' || ch === '{' || ch === '[' || ch === '-' || (ch >= '0' && ch <= '9')) return true;
  const rest = text.slice(index);
  return /^(?:true|false|null)(?=$|[\s,\]}])/.test(rest);
}

function looksLikeJsonKeyAfterComma(text: string, quoteIndex: number): boolean {
  if (text[quoteIndex] !== '"') return false;
  let escaped = false;
  for (let i = quoteIndex + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '\n' || ch === '\r') return false;
    if (ch === '"') {
      const nextIdx = skipWhitespace(text, i + 1);
      return text[nextIdx] === ':';
    }
  }
  return false;
}

function isValidJsonEscape(text: string, slashIndex: number): boolean {
  const next = text[slashIndex + 1];
  if (!next) return false;
  if ('"\\/bfnrt'.includes(next)) return true;
  if (next === 'u') {
    return /^[0-9a-fA-F]{4}$/.test(text.slice(slashIndex + 2, slashIndex + 6));
  }
  return false;
}

function repairJsonInternal(text: string, start: number, stopAtRootClose: boolean): string {
  const stack: Array<'{' | '['> = [];
  let inString = false;
  let stringIsKey = false;
  let escaped = false;
  let expectingKey = false;
  let startedRoot = false;
  let out = '';

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        if (isValidJsonEscape(text, i)) {
          out += '\\';
          escaped = true;
        } else {
          out += '\\\\';
        }
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        if (text[i + 1] !== '\n') out += '\\r';
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      if (ch === '"') {
        const nextIdx = skipWhitespace(text, i + 1);
        const nextChar = text[nextIdx];
        const top = stack[stack.length - 1];
        let isClosing = false;
        if (stringIsKey) {
          isClosing = nextChar === ':';
        } else if (top === undefined) {
          isClosing = nextChar === undefined;
        } else if (top === '{') {
          if (nextChar === '}') {
            isClosing = looksLikeClosingFollow(text, nextIdx + 1, stopAtRootClose && stack.length === 1);
          } else if (nextChar === ',') {
            const afterIdx = skipWhitespace(text, nextIdx + 1);
            const afterChar = text[afterIdx];
            isClosing = afterChar === '}' || (afterChar === '"' && looksLikeJsonKeyAfterComma(text, afterIdx));
          }
        } else if (top === '[') {
          if (nextChar === ']') {
            isClosing = looksLikeClosingFollow(text, nextIdx + 1, stopAtRootClose && stack.length === 1);
          } else if (nextChar === ',') {
            const afterIdx = skipWhitespace(text, nextIdx + 1);
            const afterChar = text[afterIdx];
            isClosing = afterChar === ']' || looksLikeValueStart(text, afterIdx);
          }
        }
        if (isClosing) {
          out += '"';
          inString = false;
          if (stringIsKey) expectingKey = false;
        } else {
          out += '\\"';
        }
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      stringIsKey = stack[stack.length - 1] === '{' && expectingKey;
      out += '"';
    } else if (ch === '{') {
      stack.push('{');
      startedRoot = true;
      expectingKey = true;
      out += '{';
    } else if (ch === '[') {
      stack.push('[');
      startedRoot = true;
      expectingKey = false;
      out += '[';
    } else if (ch === '}' || ch === ']') {
      const expected = stack[stack.length - 1];
      if ((ch === '}' && expected === '{') || (ch === ']' && expected === '[')) {
        stack.pop();
      }
      expectingKey = false;
      out += ch;
      if (stopAtRootClose && startedRoot && stack.length === 0) {
        return out;
      }
    } else if (ch === ':') {
      if (stack[stack.length - 1] === '{') expectingKey = false;
      out += ':';
    } else if (ch === ',') {
      const nextIdx = skipWhitespace(text, i + 1);
      const nextChar = text[nextIdx];
      if (nextChar === '}' || nextChar === ']') {
        // 丢弃尾逗号
        continue;
      }
      if (stack[stack.length - 1] === '{') expectingKey = true;
      out += ',';
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 对模型输出中常见的轻量 JSON 语法缺陷做上下文感知容错修复：
 * - 字符串值或键内部的未转义英文双引号（如中文句子中的 "术语"）自动转义为 \"
 * - 字符串内部的裸换行/制表符以及非法单反斜杠（如 Windows 路径）自动转义
 * - 对象/数组末尾多余尾逗号自动剔除
 */
export function repairJsonText(text: string): string {
  return repairJsonInternal(text, 0, false);
}

function findBalancedJsonEnd(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') stack.push(']');
    else if (ch === '{') stack.push('}');
    else if (ch === ']' || ch === '}') {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

interface JsonParseAttempt {
  ok: boolean;
  value?: unknown;
  error?: string;
}

function tryParseJsonDetailed(text: string): JsonParseAttempt {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function looksLikeJsonContainerStart(text: string, index: number): boolean {
  const ch = text[index];
  const nextIdx = skipWhitespace(text, index + 1);
  const next = text[nextIdx];
  if (ch === '[') return next === '{' || next === ']' || next === '[';
  if (ch === '{') return next === '"' || next === '}';
  return false;
}

interface RepairCandidate {
  raw: string;
  repaired: string;
}

function collectRepairCandidates(text: string): RepairCandidate[] {
  const candidates: RepairCandidate[] = [];
  const seen = new Set<string>();
  const push = (raw: string, repaired: string) => {
    const trimmedRepaired = repaired.trim();
    if (!trimmedRepaired || seen.has(trimmedRepaired)) return;
    seen.add(trimmedRepaired);
    candidates.push({ raw: raw.trim(), repaired: trimmedRepaired });
  };

  push(text, repairJsonText(text));
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const block = (match[1] ?? '').trim();
    if (block) push(block, repairJsonText(block));
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ((ch !== '[' && ch !== '{') || !looksLikeJsonContainerStart(text, i)) continue;
    push(text.slice(i), repairJsonInternal(text, i, true));
  }
  return candidates;
}

function unwrapObjectArray(value: unknown, wrapperKeys: readonly string[]): unknown[] | undefined {
  if (Array.isArray(value)) {
    return value.every(item => item !== null && typeof item === 'object' && !Array.isArray(item)) ? value : undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of wrapperKeys) {
    if (Array.isArray(record[key])) return unwrapObjectArray(record[key], wrapperKeys);
  }
  return undefined;
}

function pickPreferredArray(candidates: unknown[][]): unknown[] | undefined {
  return candidates.find(items => items.length > 0) ?? candidates[0];
}

export interface JsonArrayExtractionResult {
  items?: unknown[];
  errorKind?: 'empty' | 'syntax' | 'not_array';
  syntaxError?: string;
  repaired?: boolean;
}

export interface JsonObjectExtractionResult {
  object?: Record<string, unknown>;
  errorKind?: 'empty' | 'syntax' | 'not_object';
  syntaxError?: string;
  repaired?: boolean;
}

/**
 * 从模型响应文本中稳健提取 JSON 对象数组，并区分「非数组」与「JSON 语法错误」：
 * 1. 先执行严格 JSON 解析（整体、Markdown 代码块、括号平衡扫描）；
 * 2. 若严格解析失败，再对候选 JSON 片段做未转义引号/裸换行/尾逗号容错修复；
 * 3. 若仍失败，返回明确的 errorKind（empty / syntax / not_array）与 syntaxError 供纠偏重试。
 */
export function extractJsonArrayDetailed(
  raw: string,
  wrapperKeys: readonly string[] = ['items', 'results', 'data'],
): JsonArrayExtractionResult {
  const text = stripThinkingBlocks(raw);
  if (!text) return { errorKind: 'empty' };

  let firstSyntaxError: string | undefined;
  const recordSyntax = (candidate: string, attempt: JsonParseAttempt) => {
    if (attempt.ok || !attempt.error || firstSyntaxError) return;
    const trimmed = candidate.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      firstSyntaxError = attempt.error;
    }
  };

  const directAttempt = tryParseJsonDetailed(text);
  const direct = directAttempt.ok ? unwrapObjectArray(directAttempt.value, wrapperKeys) : undefined;
  if (direct) return { items: direct, repaired: false };
  recordSyntax(text, directAttempt);

  const fenced: unknown[][] = [];
  const fencedBlocks: string[] = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const block = (match[1] ?? '').trim();
    if (!block) continue;
    fencedBlocks.push(block);
    const attempt = tryParseJsonDetailed(block);
    const parsed = attempt.ok ? unwrapObjectArray(attempt.value, wrapperKeys) : undefined;
    if (parsed) fenced.push(parsed);
    else recordSyntax(block, attempt);
  }
  if (fenced.length) return { items: pickPreferredArray(fenced), repaired: false };

  const scanned: unknown[][] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '[' && ch !== '{') continue;
    const end = findBalancedJsonEnd(text, i);
    if (end === -1) continue;
    const slice = text.slice(i, end + 1);
    const attempt = tryParseJsonDetailed(slice);
    const parsed = attempt.ok ? unwrapObjectArray(attempt.value, wrapperKeys) : undefined;
    if (parsed) {
      scanned.push(parsed);
      i = end;
    } else if (looksLikeJsonContainerStart(text, i)) {
      recordSyntax(slice, attempt);
    }
  }
  if (scanned.length) return { items: pickPreferredArray(scanned), repaired: false };

  // 严格解析失败后尝试容错修复（例如中文记忆内容中未转义的英文双引号）。
  const repairedCandidates: unknown[][] = [];
  const repairQueue: RepairCandidate[] = [
    ...fencedBlocks.map(block => ({ raw: block, repaired: repairJsonText(block).trim() })),
    ...collectRepairCandidates(text),
  ];
  const tried = new Set<string>();
  for (const candidate of repairQueue) {
    if (tried.has(candidate.repaired)) continue;
    tried.add(candidate.repaired);
    if (!candidate.repaired.startsWith('[') && !candidate.repaired.startsWith('{')) continue;
    if (!firstSyntaxError) {
      recordSyntax(candidate.raw, tryParseJsonDetailed(candidate.raw));
    }
    const repairedAttempt = tryParseJsonDetailed(candidate.repaired);
    if (!repairedAttempt.ok) continue;
    const parsed = unwrapObjectArray(repairedAttempt.value, wrapperKeys);
    if (parsed) repairedCandidates.push(parsed);
  }
  if (repairedCandidates.length) {
    return { items: pickPreferredArray(repairedCandidates), repaired: true };
  }

  if (firstSyntaxError) {
    return { errorKind: 'syntax', syntaxError: firstSyntaxError };
  }
  return { errorKind: 'not_array' };
}

/**
 * 从模型响应文本中稳健提取 JSON 对象数组：跳过思维链与非 JSON 括号文本，
 * 优先解析 Markdown 代码块，再通过括号平衡扫描与轻量语法容错提取，并兼容常见外层对象包装。
 */
export function extractJsonArray(raw: string, wrapperKeys: readonly string[] = ['items', 'results', 'data']): unknown[] | undefined {
  return extractJsonArrayDetailed(raw, wrapperKeys).items;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** 从模型响应文本中稳健提取 JSON 对象，支持未转义引号容错修复并区分语法错误。 */
export function extractJsonObjectDetailed(raw: string): JsonObjectExtractionResult {
  const text = stripThinkingBlocks(raw);
  if (!text) return { errorKind: 'empty' };

  let firstSyntaxError: string | undefined;
  const recordSyntax = (candidate: string, attempt: JsonParseAttempt) => {
    if (attempt.ok || !attempt.error || firstSyntaxError) return;
    if (candidate.trim().startsWith('{')) firstSyntaxError = attempt.error;
  };

  const directAttempt = tryParseJsonDetailed(text);
  const direct = directAttempt.ok ? asPlainObject(directAttempt.value) : undefined;
  if (direct) return { object: direct, repaired: false };
  recordSyntax(text, directAttempt);

  const fencedBlocks: string[] = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const block = (match[1] ?? '').trim();
    if (!block) continue;
    fencedBlocks.push(block);
    const attempt = tryParseJsonDetailed(block);
    const parsed = attempt.ok ? asPlainObject(attempt.value) : undefined;
    if (parsed) return { object: parsed, repaired: false };
    recordSyntax(block, attempt);
  }

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    const end = findBalancedJsonEnd(text, i);
    if (end === -1) continue;
    const slice = text.slice(i, end + 1);
    const attempt = tryParseJsonDetailed(slice);
    const parsed = attempt.ok ? asPlainObject(attempt.value) : undefined;
    if (parsed) return { object: parsed, repaired: false };
    if (looksLikeJsonContainerStart(text, i)) recordSyntax(slice, attempt);
  }

  const repairQueue: RepairCandidate[] = [
    ...fencedBlocks.map(block => ({ raw: block, repaired: repairJsonText(block).trim() })),
    ...collectRepairCandidates(text),
  ];
  const tried = new Set<string>();
  for (const candidate of repairQueue) {
    if (tried.has(candidate.repaired) || !candidate.repaired.startsWith('{')) continue;
    tried.add(candidate.repaired);
    if (!firstSyntaxError) recordSyntax(candidate.raw, tryParseJsonDetailed(candidate.raw));
    const repairedAttempt = tryParseJsonDetailed(candidate.repaired);
    if (!repairedAttempt.ok) continue;
    const parsed = asPlainObject(repairedAttempt.value);
    if (parsed) return { object: parsed, repaired: true };
  }

  if (firstSyntaxError) {
    return { errorKind: 'syntax', syntaxError: firstSyntaxError };
  }
  return { errorKind: 'not_object' };
}

export function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  return extractJsonObjectDetailed(raw).object;
}

const JSON_SYNTAX_CORRECTION_HINT = 'JSON syntax error (escape inner double quotes as \\" or use Chinese quotes).';

function isJsonSyntaxError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  if (!(error instanceof Error)) return false;
  return /JSON syntax/i.test(error.message);
}

/** 在解析失败时附带格式纠偏提示重试一次，不吞掉模型通信错误。 */
export async function chatWithFormatRetry<T>(
  llm: LlmClient,
  params: ChatParams,
  parse: (raw: string) => T,
  formatHint: string,
): Promise<T> {
  const first = await llm.chat(params);
  try {
    return parse(first);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const syntaxHint = isJsonSyntaxError(error) ? ` ${JSON_SYNTAX_CORRECTION_HINT}` : '';
    const prompt = `${params.prompt}\n\n[Format correction] Your previous response could not be parsed (${reason}).${syntaxHint} ${formatHint}`;
    return parse(await llm.chat({ ...params, prompt }));
  }
}
