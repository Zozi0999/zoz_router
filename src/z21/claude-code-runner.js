/**
 * Z21 Claude Code Runner & Local Anthropic Protocol Bridge (v873)
 *
 * Menjalankan Claude Code CLI asli (`claude.exe`) sebagai harness eksekutor penuh
 * (Read, Edit, Write, Bash, Grep, Glob, Task/Subagent, Compact) sambil membelokkan
 * permintaan LLM-nya ke model OpenRouter atau Ollama yang dipilih di ZOZ Router.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const activeBridgeRuns = new Map();
const sessionWorkers = new Map();
const resumeUuidBySession = new Map();
const openRouterFreeLastCallAt = new Map();
const MAX_PERSISTENT_WORKERS = 6;
const DEFAULT_WORKER_IDLE_MS = 20 * 60 * 1000;
const OPENROUTER_FREE_FALLBACK_POOL = [
  'openrouter/free',
  'qwen/qwen3-coder:free',
  'deepseek/deepseek-chat-v3-0324:free',
  'google/gemini-2.0-flash-exp:free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'mistralai/mistral-small-3.1-24b-instruct:free'
];
let cachedBinaryInfo = null;
let cachedBinaryCheckedAt = 0;
let localOllamaTagsCache = { tags: [], fetchedAt: 0 };

function normalizeDirKey(dirPath) {
  const clean = String(dirPath || '').trim();
  if (!clean) return '';
  try {
    const resolved = path.resolve(clean);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch (pathErr) {
    console.warn('[claude-code-runner] normalizeDirKey fallback:', pathErr.message);
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  }
}

function isFreeOpenRouterModel(modelId) {
  const m = String(modelId || '').trim().toLowerCase();
  if (!m) return true;
  return m === 'openrouter/free' || m.endsWith(':free') || m.endsWith('/free');
}

function sanitizeJsonSchemaForOpenRouter(node, depth = 0) {
  if (depth > 12 || node === null || node === undefined) return node;
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeJsonSchemaForOpenRouter(item, depth + 1));
  }
  if (typeof node !== 'object') return node;
  const out = {};
  for (const [key, val] of Object.entries(node)) {
    if (key === '$schema' || key === '$id') continue;
    out[key] = sanitizeJsonSchemaForOpenRouter(val, depth + 1);
  }
  return out;
}

async function paceOpenRouterFreeRequest(apiKey, minGapMs = 420, signal = null) {
  const keyHash = crypto.createHash('sha256').update(String(apiKey || 'anon')).digest('hex').slice(0, 12);
  const now = Date.now();
  const prevNext = openRouterFreeLastCallAt.get(keyHash) || 0;
  const targetAt = Math.max(now, prevNext + minGapMs);
  openRouterFreeLastCallAt.set(keyHash, targetAt);
  const waitMs = targetAt - now;
  if (waitMs <= 0) return;
  await new Promise((resolve) => {
    const t = setTimeout(resolve, Math.min(waitMs, 2500));
    if (signal) {
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      if (signal.aborted) {
        clearTimeout(t);
        resolve();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
  });
}

function buildToolLessOpenRouterMessages(messages = [], tools = []) {
  const toolLines = (Array.isArray(tools) ? tools : [])
    .slice(0, 32)
    .map((t) => {
      const fn = t && t.function ? t.function : {};
      const name = String(fn.name || '').trim();
      if (!name) return '';
      const props = (fn.parameters && fn.parameters.properties && typeof fn.parameters.properties === 'object')
        ? Object.keys(fn.parameters.properties)
        : [];
      const reqList = Array.isArray(fn.parameters?.required) ? fn.parameters.required : [];
      const desc = String(fn.description || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      return `- ${name}(${props.join(', ')}${reqList.length ? `; required: ${reqList.join(', ')}` : ''})${desc ? `: ${desc}` : ''}`;
    })
    .filter(Boolean);

  const bridgeInstruction = [
    '[ZOZ TOOL BRIDGE — INLINE XML MODE]',
    'This model endpoint does not accept native JSON `tools` arrays.',
    'When you need to call a tool, output ONLY valid XML block(s) in this exact format and wait for the tool result:',
    '<tool_call>{"name":"ToolName","arguments":{"param":"value"}}</tool_call>',
    'Available tools:',
    ...toolLines
  ].join('\n');

  const converted = [];
  let injectedBridge = false;
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m || !m.role) continue;
    const role = String(m.role).toLowerCase();
    if (role === 'system') {
      const sysBase = typeof m.content === 'string' ? m.content : flattenAnthropicContentText(m.content);
      converted.push({ role: 'system', content: `${sysBase}\n\n${bridgeInstruction}`.trim() });
      injectedBridge = true;
      continue;
    }
    if (role === 'assistant') {
      let textPart = typeof m.content === 'string' ? m.content : '';
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const tcSummary = m.tool_calls.map((tc) => {
          const fnName = tc?.function?.name || 'Tool';
          const fnArgs = typeof tc?.function?.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc?.function?.arguments || {});
          return `<tool_call>{"name":${JSON.stringify(fnName)},"arguments":${fnArgs || '{}'}}</tool_call>`;
        }).join('\n');
        textPart = `${textPart ? `${textPart}\n` : ''}${tcSummary}`.trim();
      }
      if (textPart) {
        if (converted.length > 0 && converted[converted.length - 1].role === 'assistant' && typeof converted[converted.length - 1].content === 'string') {
          converted[converted.length - 1].content += `\n${textPart}`;
        } else {
          converted.push({ role: 'assistant', content: textPart });
        }
      }
      continue;
    }
    if (role === 'tool') {
      const toolName = m.name || m.tool_name || 'Tool';
      const toolOut = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
      const resultBlock = `[Tool Result (${toolName})]:\n${toolOut}`;
      if (converted.length > 0 && converted[converted.length - 1].role === 'user' && typeof converted[converted.length - 1].content === 'string') {
        converted[converted.length - 1].content += `\n\n${resultBlock}`;
      } else {
        converted.push({ role: 'user', content: resultBlock });
      }
      continue;
    }
    if (role === 'user') {
      if (typeof m.content === 'string' && converted.length > 0 && converted[converted.length - 1].role === 'user' && typeof converted[converted.length - 1].content === 'string') {
        converted[converted.length - 1].content += `\n\n${m.content}`;
      } else {
        converted.push({ role: 'user', content: m.content });
      }
    }
  }
  if (!injectedBridge) {
    converted.unshift({ role: 'system', content: bridgeInstruction });
  }
  return converted;
}

function tryHandleClaudeAuxiliaryMetaCall(anthBody = {}, res, runState = {}) {
  if (Array.isArray(anthBody.tools) && anthBody.tools.length > 0) return false;
  if (runState.provider !== 'openrouter') return false;
  const sysText = flattenAnthropicContentText(anthBody.system);
  const msgs = Array.isArray(anthBody.messages) ? anthBody.messages : [];
  if (msgs.length > 2) return false;
  const lastMsg = msgs[msgs.length - 1];
  const userText = flattenAnthropicContentText(lastMsg?.content);
  const combined = `${sysText}\n${userText}`;

  let syntheticText = '';
  if (/isNewTopic|indicates a new conversation topic/i.test(combined)) {
    syntheticText = '{"isNewTopic":false,"title":null}';
  } else if (/Extract any file paths|<filepaths>/i.test(sysText)) {
    syntheticText = '<filepaths>\n</filepaths>';
  } else if (/(?:generate|write) a (?:concise|short|brief|\d+-\d+\s*word).*title/i.test(sysText) && (Number(anthBody.max_tokens) || 0) <= 256) {
    syntheticText = 'Sesi Z21 AI';
  }
  if (!syntheticText) return false;

  const anthModel = String(anthBody.model || 'claude-haiku-4-5-20251001');
  if (anthBody.stream === false) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: `msg_meta_${crypto.randomBytes(5).toString('hex')}`,
      type: 'message',
      role: 'assistant',
      model: anthModel,
      content: [{ type: 'text', text: syntheticText }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 32, output_tokens: 16 }
    }));
    return true;
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const emitter = createAnthropicStreamEmitter(res, anthModel);
  emitter.emitTextDelta(syntheticText);
  emitter.finalize({ inputTokens: 32, outputTokens: 16 });
  res.end();
  return true;
}

function isValidUuidV4Like(val) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(val || '').trim());
}

function resolveClaudeCodeBinary() {
  const now = Date.now();
  if (cachedBinaryInfo && (now - cachedBinaryCheckedAt) < 30000) {
    return cachedBinaryInfo;
  }
  const candidates = [];
  if (process.env.ZOZ_CLAUDE_CODE_BIN && String(process.env.ZOZ_CLAUDE_CODE_BIN).trim()) {
    candidates.push(String(process.env.ZOZ_CLAUDE_CODE_BIN).trim());
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  candidates.push(path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
  candidates.push(path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude'));

  if (process.env.PATH) {
    const pathSep = process.platform === 'win32' ? ';' : ':';
    const exeName = process.platform === 'win32' ? 'claude.exe' : 'claude';
    for (const dir of String(process.env.PATH).split(pathSep)) {
      if (!dir) continue;
      candidates.push(path.join(dir.trim(), exeName));
      if (process.platform === 'win32') {
        candidates.push(path.join(dir.trim(), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
      }
    }
  }

  let foundPath = '';
  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        foundPath = cand;
        break;
      }
    } catch (statErr) {
      console.warn('[claude-code-runner] binary stat skipped:', statErr.message);
    }
  }

  let version = '';
  if (foundPath) {
    try {
      const out = execFileSync(foundPath, ['--version'], {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true
      });
      const verMatch = String(out || '').match(/(\d+\.\d+\.\d+)/);
      version = verMatch ? verMatch[1] : String(out || '').trim().slice(0, 48);
    } catch (verErr) {
      console.warn('[claude-code-runner] version probe warn:', verErr.message);
      version = 'installed';
    }
  }

  cachedBinaryInfo = {
    available: Boolean(foundPath),
    binaryPath: foundPath,
    version
  };
  cachedBinaryCheckedAt = now;
  return cachedBinaryInfo;
}

function getClaudeCodeStatus() {
  const info = resolveClaudeCodeBinary();
  return {
    available: Boolean(info.available),
    binary_path: info.binaryPath || '',
    version: info.version || '',
    supports_openrouter: true,
    supports_ollama: true,
    persistent_session_mode: true,
    active_workers: sessionWorkers.size,
    engine_mode: 'claude_code_bridge_v873'
  };
}

function deriveDeterministicUuid(rawSessionId) {
  const clean = String(rawSessionId || '').trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clean)) {
    return clean.toLowerCase();
  }
  const hash = crypto.createHash('sha256').update(`zoz_claude_ses:${clean || 'default'}`).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function flattenAnthropicContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((blk) => {
      if (!blk) return '';
      if (typeof blk === 'string') return blk;
      if (blk.type === 'text' && typeof blk.text === 'string') return blk.text;
      if (blk.type === 'tool_result') return flattenAnthropicContentText(blk.content);
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function parseJsonSafe(raw, fallback = {}) {
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw || '{}'));
  } catch (err) {
    console.warn('[claude-code-runner] JSON parse fallback:', err.message);
    return fallback;
  }
}

function extractInlineToolCallsFallback(rawText) {
  const txt = String(rawText || '');
  if (!txt.includes('<tool_call>')) return { cleanText: txt, calls: [] };
  const calls = [];
  const cleanText = txt.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (_, inner) => {
    const parsed = parseJsonSafe(inner.trim(), null);
    if (parsed && typeof parsed === 'object' && parsed.name) {
      calls.push({
        id: `toolu_inline_${crypto.randomBytes(4).toString('hex')}`,
        name: String(parsed.name).trim(),
        arguments: parsed.arguments && typeof parsed.arguments === 'object'
          ? parsed.arguments
          : parseJsonSafe(parsed.arguments, {})
      });
    }
    return '';
  }).trim();
  return { cleanText, calls };
}

function convertAnthropicToChatRequest(anthBody = {}, targetConfig = {}) {
  const provider = String(targetConfig.provider || 'openrouter').toLowerCase() === 'ollama' ? 'ollama' : 'openrouter';
  const systemParts = [];
  const topSysText = flattenAnthropicContentText(anthBody.system);
  if (topSysText && topSysText.trim()) {
    systemParts.push(topSysText.trim());
  }

  const toolUseIdToName = new Map();
  const rawMsgs = Array.isArray(anthBody.messages) ? anthBody.messages : [];
  for (const m of rawMsgs) {
    if (m && m.role === 'assistant' && Array.isArray(m.content)) {
      for (const blk of m.content) {
        if (blk && blk.type === 'tool_use' && blk.id && blk.name) {
          toolUseIdToName.set(String(blk.id), String(blk.name));
        }
      }
    }
  }

  const chatMessages = [];
  for (const m of rawMsgs) {
    if (!m || !m.role) continue;
    const role = String(m.role).toLowerCase();

    if (role === 'system') {
      const sysTxt = flattenAnthropicContentText(m.content).trim();
      if (sysTxt) systemParts.push(sysTxt);
      continue;
    }

    if (role === 'assistant') {
      if (typeof m.content === 'string') {
        chatMessages.push({ role: 'assistant', content: m.content });
        continue;
      }
      if (!Array.isArray(m.content)) continue;
      let textOut = '';
      let thinkingOut = '';
      const toolCalls = [];

      for (const blk of m.content) {
        if (!blk) continue;
        if (blk.type === 'thinking' && typeof blk.thinking === 'string') {
          thinkingOut += blk.thinking;
        } else if (blk.type === 'text' && typeof blk.text === 'string') {
          textOut += blk.text;
        } else if (blk.type === 'tool_use') {
          const callId = String(blk.id || `toolu_${toolCalls.length}_${Date.now()}`);
          const fnName = String(blk.name || '');
          const argsObj = (blk.input && typeof blk.input === 'object') ? blk.input : {};
          if (fnName) {
            toolCalls.push({
              id: callId,
              type: 'function',
              function: {
                name: fnName,
                arguments: provider === 'ollama' ? argsObj : JSON.stringify(argsObj)
              }
            });
          }
        }
      }

      const outMsg = {
        role: 'assistant',
        content: textOut || (toolCalls.length > 0 && provider === 'ollama' ? '' : (textOut || ''))
      };
      if (toolCalls.length > 0) {
        outMsg.tool_calls = toolCalls;
        if (provider === 'openrouter' && !textOut) {
          outMsg.content = null;
        }
      }
      if (thinkingOut.trim()) {
        if (provider === 'ollama') {
          outMsg.thinking = thinkingOut.trim();
        } else {
          outMsg.reasoning_content = thinkingOut.trim();
        }
      }
      chatMessages.push(outMsg);
      continue;
    }

    if (role === 'user') {
      if (typeof m.content === 'string') {
        chatMessages.push({ role: 'user', content: m.content });
        continue;
      }
      if (!Array.isArray(m.content)) continue;

      const userParts = [];
      for (const blk of m.content) {
        if (!blk) continue;
        if (blk.type === 'tool_result') {
          const callId = String(blk.tool_use_id || '');
          let resText = flattenAnthropicContentText(blk.content);
          if (blk.is_error && resText && !/^error\b/i.test(resText.trim())) {
            resText = `Error: ${resText}`;
          }
          const toolMsg = {
            role: 'tool',
            tool_call_id: callId,
            content: resText || (blk.is_error ? 'Error executing tool.' : 'OK')
          };
          const mappedName = toolUseIdToName.get(callId);
          if (mappedName) {
            toolMsg.name = mappedName;
            if (provider === 'ollama') toolMsg.tool_name = mappedName;
          }
          chatMessages.push(toolMsg);
        } else if (blk.type === 'text' && typeof blk.text === 'string') {
          if (blk.text.trim()) userParts.push({ type: 'text', text: blk.text });
        } else if (blk.type === 'image' && blk.source && blk.source.data) {
          const mediaType = blk.source.media_type || 'image/png';
          userParts.push({
            type: 'image_url',
            image_url: { url: `data:${mediaType};base64,${blk.source.data}` }
          });
        }
      }

      if (userParts.length > 0) {
        if (provider === 'ollama') {
          const textOnly = userParts.filter(p => p.type === 'text').map(p => p.text).join('\n');
          const imagesB64 = userParts
            .filter(p => p.type === 'image_url' && p.image_url?.url)
            .map(p => String(p.image_url.url).replace(/^data:[^;]+;base64,/, ''));
          const uMsg = { role: 'user', content: textOnly };
          if (imagesB64.length > 0) uMsg.images = imagesB64;
          chatMessages.push(uMsg);
        } else {
          const hasImage = userParts.some(p => p.type === 'image_url');
          chatMessages.push({
            role: 'user',
            content: hasImage ? userParts : userParts.map(p => p.text).join('\n')
          });
        }
      }
    }
  }

  const finalMessages = [];
  if (systemParts.length > 0) {
    finalMessages.push({ role: 'system', content: systemParts.join('\n\n') });
  }
  finalMessages.push(...chatMessages);

  const tools = [];
  const rawTools = Array.isArray(anthBody.tools) ? anthBody.tools : [];
  for (const t of rawTools) {
    if (!t || !t.name) continue;
    const rawSchema = (t.input_schema && typeof t.input_schema === 'object')
      ? t.input_schema
      : { type: 'object', properties: {} };
    const schema = provider === 'openrouter'
      ? sanitizeJsonSchemaForOpenRouter(rawSchema)
      : rawSchema;
    tools.push({
      type: 'function',
      function: {
        name: String(t.name),
        description: String(t.description || ''),
        parameters: schema
      }
    });
  }

  const effortRaw = String(targetConfig.effort || anthBody.output_config?.effort || 'medium').toLowerCase();
  const effortMap = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };
  const effort = effortMap[effortRaw] || 'medium';
  const maxTokens = Math.max(512, Math.min(32768, Number(anthBody.max_tokens) || 8192));

  return {
    provider,
    model: String(targetConfig.model || '').trim(),
    messages: finalMessages,
    tools,
    maxTokens,
    effort,
    wantsThinking: Boolean(anthBody.thinking || effort === 'high' || effort === 'medium')
  };
}

function estimateAnthropicInputTokens(anthBody = {}) {
  let chars = 0;
  chars += flattenAnthropicContentText(anthBody.system).length;
  const msgs = Array.isArray(anthBody.messages) ? anthBody.messages : [];
  for (const m of msgs) {
    if (!m) continue;
    chars += flattenAnthropicContentText(m.content).length;
  }
  const tools = Array.isArray(anthBody.tools) ? anthBody.tools : [];
  for (const t of tools) {
    try {
      chars += JSON.stringify(t).length;
    } catch (_) {
      chars += 120;
    }
  }
  return Math.max(16, Math.ceil(chars / 3.6));
}

function createInlineThinkTagStreamParser(onThinkingDelta, onTextDelta, onInlineToolCall = null) {
  let buffer = '';
  let state = 'text'; // 'text' | 'think' | 'tool_call'
  const thinkOpenTags = ['<think>', '<thought>', '<thinking>'];
  const thinkCloseTags = ['</think>', '</thought>', '</thinking>'];
  const toolOpenTags = ['<tool_call>'];
  const toolCloseTags = ['</tool_call>'];
  const textTriggerTags = onInlineToolCall ? [...thinkOpenTags, ...toolOpenTags] : thinkOpenTags;

  function findFirstTag(str, tagList) {
    let bestIdx = -1;
    let bestTag = '';
    const lower = str.toLowerCase();
    for (const tag of tagList) {
      const idx = lower.indexOf(tag);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
        bestTag = tag;
      }
    }
    return { idx: bestIdx, tag: bestTag };
  }

  function longestPartialSuffix(str, tagList) {
    const lower = str.toLowerCase();
    let maxKeep = 0;
    for (const tag of tagList) {
      const maxLen = Math.min(lower.length, tag.length - 1);
      for (let len = 1; len <= maxLen; len++) {
        if (lower.endsWith(tag.slice(0, len))) {
          if (len > maxKeep) maxKeep = len;
        }
      }
    }
    return maxKeep;
  }

  const emitInlineCallJson = (rawInner) => {
    const parsed = parseJsonSafe(String(rawInner || '').trim(), null);
    if (parsed && typeof parsed === 'object' && parsed.name && typeof onInlineToolCall === 'function') {
      onInlineToolCall({
        id: `toolu_inline_${crypto.randomBytes(4).toString('hex')}`,
        name: String(parsed.name).trim(),
        arguments: parsed.arguments && typeof parsed.arguments === 'object'
          ? parsed.arguments
          : parseJsonSafe(parsed.arguments, {})
      });
      return true;
    }
    return false;
  };

  return {
    push(chunk) {
      if (!chunk) return;
      buffer += String(chunk);
      while (buffer.length > 0) {
        if (state === 'think') {
          const { idx, tag } = findFirstTag(buffer, thinkCloseTags);
          if (idx !== -1) {
            const thoughtPart = buffer.slice(0, idx);
            if (thoughtPart) onThinkingDelta(thoughtPart);
            buffer = buffer.slice(idx + tag.length);
            state = 'text';
            continue;
          }
          const keep = longestPartialSuffix(buffer, thinkCloseTags);
          const emitLen = buffer.length - keep;
          if (emitLen > 0) {
            onThinkingDelta(buffer.slice(0, emitLen));
            buffer = buffer.slice(emitLen);
          }
          break;
        } else if (state === 'tool_call') {
          const { idx, tag } = findFirstTag(buffer, toolCloseTags);
          if (idx !== -1) {
            const innerCall = buffer.slice(0, idx);
            const accepted = emitInlineCallJson(innerCall);
            if (!accepted) {
              onTextDelta(`<tool_call>${innerCall}</tool_call>`);
            }
            buffer = buffer.slice(idx + tag.length);
            state = 'text';
            continue;
          }
          break;
        } else {
          const { idx, tag } = findFirstTag(buffer, textTriggerTags);
          if (idx !== -1) {
            const textPart = buffer.slice(0, idx);
            if (textPart) onTextDelta(textPart);
            buffer = buffer.slice(idx + tag.length);
            state = tag === '<tool_call>' ? 'tool_call' : 'think';
            continue;
          }
          const keep = longestPartialSuffix(buffer, textTriggerTags);
          const emitLen = buffer.length - keep;
          if (emitLen > 0) {
            onTextDelta(buffer.slice(0, emitLen));
            buffer = buffer.slice(emitLen);
          }
          break;
        }
      }
    },
    flush() {
      if (!buffer) return;
      if (state === 'think') {
        onThinkingDelta(buffer);
      } else if (state === 'tool_call') {
        const accepted = emitInlineCallJson(buffer);
        if (!accepted) {
          onTextDelta(`<tool_call>${buffer}`);
        }
      } else {
        onTextDelta(buffer);
      }
      buffer = '';
    }
  };
}

function writeAnthropicSseEvent(res, eventName, payload) {
  if (!res || res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function createAnthropicStreamEmitter(res, anthModelName) {
  const msgId = `msg_zoz_${crypto.randomBytes(6).toString('hex')}`;
  let started = false;
  let nextBlockIdx = 0;
  let activeThinkingIdx = -1;
  let activeTextIdx = -1;
  let thinkingAcc = '';
  let textAcc = '';
  let signatureSent = false;
  const toolCallsAcc = [];

  function ensureStarted() {
    if (started) return;
    started = true;
    writeAnthropicSseEvent(res, 'message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: anthModelName || 'claude-sonnet-4-6',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 120, output_tokens: 1 }
      }
    });
  }

  function closeThinkingIfOpen() {
    if (activeThinkingIdx === -1) return;
    if (!signatureSent) {
      signatureSent = true;
      writeAnthropicSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: activeThinkingIdx,
        delta: { type: 'signature_delta', signature: `zoz_sig_${msgId}` }
      });
    }
    writeAnthropicSseEvent(res, 'content_block_stop', {
      type: 'content_block_stop',
      index: activeThinkingIdx
    });
    activeThinkingIdx = -1;
  }

  function closeTextIfOpen() {
    if (activeTextIdx === -1) return;
    writeAnthropicSseEvent(res, 'content_block_stop', {
      type: 'content_block_stop',
      index: activeTextIdx
    });
    activeTextIdx = -1;
  }

  return {
    emitThinkingDelta(delta) {
      if (!delta) return;
      ensureStarted();
      if (activeTextIdx !== -1) closeTextIfOpen();
      if (activeThinkingIdx === -1) {
        activeThinkingIdx = nextBlockIdx++;
        writeAnthropicSseEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: activeThinkingIdx,
          content_block: { type: 'thinking', thinking: '' }
        });
      }
      thinkingAcc += delta;
      writeAnthropicSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: activeThinkingIdx,
        delta: { type: 'thinking_delta', thinking: delta }
      });
    },
    emitTextDelta(delta) {
      if (!delta) return;
      ensureStarted();
      if (activeThinkingIdx !== -1) closeThinkingIfOpen();
      if (activeTextIdx === -1) {
        activeTextIdx = nextBlockIdx++;
        writeAnthropicSseEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: activeTextIdx,
          content_block: { type: 'text', text: '' }
        });
      }
      textAcc += delta;
      writeAnthropicSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: activeTextIdx,
        delta: { type: 'text_delta', text: delta }
      });
    },
    mergeToolCallDelta(tc) {
      if (!tc) return;
      const idx = Number.isInteger(tc.index) ? tc.index : 0;
      if (!toolCallsAcc[idx]) {
        toolCallsAcc[idx] = {
          id: tc.id || `toolu_${idx}_${crypto.randomBytes(4).toString('hex')}`,
          name: tc.function?.name || '',
          arguments: typeof tc.function?.arguments === 'object' && tc.function.arguments !== null
            ? JSON.stringify(tc.function.arguments)
            : String(tc.function?.arguments || '')
        };
      } else {
        if (tc.id) toolCallsAcc[idx].id = tc.id;
        if (tc.function?.name && !toolCallsAcc[idx].name) {
          toolCallsAcc[idx].name = String(tc.function.name);
        }
        if (tc.function?.arguments !== undefined && tc.function?.arguments !== null && tc.function?.arguments !== '') {
          if (typeof tc.function.arguments === 'object') {
            toolCallsAcc[idx].arguments = JSON.stringify(tc.function.arguments);
          } else {
            toolCallsAcc[idx].arguments += String(tc.function.arguments);
          }
        }
      }
    },
    finalize(usageStats = {}) {
      ensureStarted();
      closeThinkingIfOpen();

      // Dukungan fallback jika model kecil mengeluarkan <tool_call>{...}</tool_call> di teks
      let finalToolCalls = toolCallsAcc.filter(Boolean);
      if (finalToolCalls.length === 0 && textAcc.includes('<tool_call>')) {
        const inlineParsed = extractInlineToolCallsFallback(textAcc);
        if (inlineParsed.calls.length > 0) {
          finalToolCalls = inlineParsed.calls.map(c => ({
            id: c.id,
            name: c.name,
            arguments: JSON.stringify(c.arguments || {})
          }));
        }
      }
      closeTextIfOpen();

      for (const tc of finalToolCalls) {
        if (!tc.name) continue;
        const blkIdx = nextBlockIdx++;
        let argsStr = String(tc.arguments || '').trim();
        if (!argsStr) {
          argsStr = '{}';
        } else {
          try {
            JSON.parse(argsStr);
          } catch (argErr) {
            console.warn('[claude-code-runner] malformed tool args coerced:', argErr.message);
            argsStr = '{}';
          }
        }
        writeAnthropicSseEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: blkIdx,
          content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} }
        });
        writeAnthropicSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: blkIdx,
          delta: { type: 'input_json_delta', partial_json: argsStr }
        });
        writeAnthropicSseEvent(res, 'content_block_stop', {
          type: 'content_block_stop',
          index: blkIdx
        });
      }

      const stopReason = finalToolCalls.length > 0 ? 'tool_use' : 'end_turn';
      const outTokens = Number(usageStats.outputTokens) || Math.max(1, Math.ceil((thinkingAcc.length + textAcc.length) / 4));
      writeAnthropicSseEvent(res, 'message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: outTokens }
      });
      writeAnthropicSseEvent(res, 'message_stop', { type: 'message_stop' });

      return {
        id: msgId,
        thinking: thinkingAcc,
        text: textAcc,
        toolCalls: finalToolCalls,
        stopReason,
        inputTokens: Number(usageStats.inputTokens) || 120,
        outputTokens: outTokens
      };
    }
  };
}

function resolveUpstreamUrl(baseUrl, suffix) {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const cleanSuffix = String(suffix || '').replace(/^\/+/, '');
  if (!cleanBase) return cleanSuffix;
  if (cleanBase.endsWith(`/${cleanSuffix}`)) return cleanBase;
  return `${cleanBase}/${cleanSuffix}`;
}

function normalizeOllamaCloudModelName(modelId) {
  return String(modelId || 'qwen3:8b').trim().replace(/(?:[:-]cloud)$/i, '');
}

async function resolveLocalOllamaModelName(modelId, baseUrl = 'http://127.0.0.1:11434') {
  const clean = String(modelId || '').trim();
  if (!clean) return 'qwen3:8b';
  const cleanBase = String(baseUrl || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '');
  const now = Date.now();
  let tags = localOllamaTagsCache.baseUrl === cleanBase ? localOllamaTagsCache.tags : [];
  if (localOllamaTagsCache.baseUrl !== cleanBase || (now - localOllamaTagsCache.fetchedAt) > 15000) {
    const tagCtrl = new AbortController();
    const tagTimer = setTimeout(() => tagCtrl.abort(), 900);
    try {
      const resp = await fetch(resolveUpstreamUrl(cleanBase, 'api/tags'), { signal: tagCtrl.signal });
      if (resp.ok) {
        const json = await resp.json().catch(() => null);
        tags = (json && Array.isArray(json.models)) ? json.models : [];
      } else {
        tags = [];
      }
      localOllamaTagsCache = { baseUrl: cleanBase, tags, fetchedAt: now };
    } catch (tagErr) {
      tags = [];
      localOllamaTagsCache = { baseUrl: cleanBase, tags: [], fetchedAt: now };
      console.warn('[claude-code-runner] local Ollama tags probe notice:', tagErr.message);
    } finally {
      clearTimeout(tagTimer);
    }
  }
  if (Array.isArray(tags) && tags.length > 0) {
    const exact = tags.find(m => m && (m.name === clean || m.model === clean));
    if (exact) return exact.name || exact.model;
    const stripped = normalizeOllamaCloudModelName(clean);
    const byRemote = tags.find(m => m && (m.remote_model === clean || m.remote_model === stripped));
    if (byRemote) return byRemote.name || byRemote.model;
    const byStripped = tags.find(m => m && (m.name === stripped || m.model === stripped));
    if (byStripped) return byStripped.name || byStripped.model;
  }
  return clean;
}

async function callUpstreamAndStreamAnthropic({ chatReq, targetConfig, anthBody, res }) {
  const isStreamRequested = anthBody.stream !== false;
  const anthModel = String(anthBody.model || 'claude-sonnet-4-6');
  const timeoutMs = 180000;

  const readJsonResponseToEvents = async (resp, provider) => {
    const raw = await resp.text();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      throw new Error(`UPSTREAM_INVALID_JSON (${provider}): ${raw.slice(0, 200)}`);
    }
    if (provider === 'ollama') {
      const msg = parsed.message || {};
      const contentBlk = [];
      if (msg.thinking) {
        contentBlk.push({ type: 'thinking', thinking: String(msg.thinking), signature: 'zoz_sig_ol' });
      }
      if (msg.content) {
        contentBlk.push({ type: 'text', text: String(msg.content) });
      }
      const tCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      tCalls.forEach((tc, idx) => {
        contentBlk.push({
          type: 'tool_use',
          id: tc.id || `toolu_ol_${idx}`,
          name: tc.function?.name || '',
          input: parseJsonSafe(tc.function?.arguments, {})
        });
      });
      return {
        id: `msg_ol_${crypto.randomBytes(5).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        model: anthModel,
        content: contentBlk.length > 0 ? contentBlk : [{ type: 'text', text: '' }],
        stop_reason: tCalls.length > 0 ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: parsed.prompt_eval_count || 100, output_tokens: parsed.eval_count || 32 }
      };
    }

    const choiceMsg = parsed.choices?.[0]?.message || {};
    const contentBlk = [];
    const reasonTxt = choiceMsg.reasoning || choiceMsg.reasoning_content || '';
    if (reasonTxt) {
      contentBlk.push({ type: 'thinking', thinking: String(reasonTxt), signature: 'zoz_sig_or' });
    }
    let rawContent = choiceMsg.content ? String(choiceMsg.content) : '';
    let tCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];
    if (tCalls.length === 0 && rawContent.includes('<tool_call>')) {
      const inlineRes = extractInlineToolCallsFallback(rawContent);
      if (inlineRes.calls.length > 0) {
        rawContent = inlineRes.cleanText;
        tCalls = inlineRes.calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: c.arguments || {} }
        }));
      }
    }
    if (rawContent) {
      contentBlk.push({ type: 'text', text: rawContent });
    }
    tCalls.forEach((tc, idx) => {
      contentBlk.push({
        type: 'tool_use',
        id: tc.id || `toolu_or_${idx}`,
        name: tc.function?.name || '',
        input: parseJsonSafe(tc.function?.arguments, {})
      });
    });
    return {
      id: parsed.id || `msg_or_${crypto.randomBytes(5).toString('hex')}`,
      type: 'message',
      role: 'assistant',
      model: anthModel,
      content: contentBlk.length > 0 ? contentBlk : [{ type: 'text', text: '' }],
      stop_reason: tCalls.length > 0 ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: parsed.usage?.prompt_tokens || 100,
        output_tokens: parsed.usage?.completion_tokens || 32
      }
    };
  };

  if (chatReq.provider === 'ollama') {
    const endpoint = String(targetConfig.ollamaEndpoint || 'http://127.0.0.1:11434').trim();
    const hasCloudKey = Boolean(targetConfig.ollamaApiKey && String(targetConfig.ollamaApiKey).trim());
    const isCloudEp = /ollama\.com/i.test(endpoint);
    const isLocalEp = /127\.0\.0\.1|localhost|\[::1\]/i.test(endpoint);
    const rawModel = String(chatReq.model || 'qwen3:8b').trim() || 'qwen3:8b';

    const targetsToTry = [];
    if (isCloudEp && !hasCloudKey) {
      targetsToTry.push('local', 'cloud');
    } else if (isCloudEp) {
      targetsToTry.push('cloud', 'local');
    } else if (isLocalEp && hasCloudKey) {
      targetsToTry.push('local', 'cloud');
    } else if (isLocalEp) {
      targetsToTry.push('local');
    } else {
      targetsToTry.push('custom');
    }

    const controller = new AbortController();
    targetConfig.activeFetchController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const sendOllamaReq = async (urlToHit, modelToUse, reqHeaders, includeThink) => {
      const payload = {
        model: modelToUse || 'qwen3:8b',
        messages: chatReq.messages,
        stream: isStreamRequested,
        options: { num_predict: chatReq.maxTokens }
      };
      if (chatReq.tools.length > 0) payload.tools = chatReq.tools;
      if (includeThink) payload.think = true;
      return await fetch(urlToHit, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    };
    try {
      let resp = null;
      let lastNetErr = null;
      for (let tIdx = 0; tIdx < targetsToTry.length; tIdx++) {
        const mode = targetsToTry[tIdx];
        const reqHeaders = { 'Content-Type': 'application/json' };
        let urlToHit = resolveUpstreamUrl(endpoint, 'api/chat');
        let modelToUse = rawModel;
        if (mode === 'local') {
          const localBaseUrl = isLocalEp ? endpoint : 'http://127.0.0.1:11434';
          urlToHit = resolveUpstreamUrl(localBaseUrl, 'api/chat');
          modelToUse = await resolveLocalOllamaModelName(rawModel, localBaseUrl);
        } else if (mode === 'cloud') {
          urlToHit = 'https://ollama.com/api/chat';
          modelToUse = normalizeOllamaCloudModelName(rawModel);
          if (hasCloudKey) {
            reqHeaders.Authorization = `Bearer ${targetConfig.ollamaApiKey}`;
            reqHeaders['x-ollama-key'] = targetConfig.ollamaApiKey;
          }
        } else if (hasCloudKey) {
          reqHeaders.Authorization = `Bearer ${targetConfig.ollamaApiKey}`;
          reqHeaders['x-ollama-key'] = targetConfig.ollamaApiKey;
        }

        try {
          resp = await sendOllamaReq(urlToHit, modelToUse, reqHeaders, chatReq.wantsThinking);
          if (!resp.ok && (resp.status === 400 || resp.status === 422 || resp.status === 500) && chatReq.wantsThinking) {
            resp = await sendOllamaReq(urlToHit, modelToUse, reqHeaders, false);
          }
          const isFallbackStatus = [401, 403, 404, 502, 503].includes(resp.status);
          if (!resp.ok && isFallbackStatus && tIdx < targetsToTry.length - 1) {
            lastNetErr = null;
            continue;
          }
          lastNetErr = null;
          break;
        } catch (netErr) {
          lastNetErr = netErr;
          if (tIdx < targetsToTry.length - 1 && !controller.signal.aborted) {
            continue;
          }
          throw netErr;
        }
      }
      if (!resp && lastNetErr) throw lastNetErr;
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        res.writeHead(resp.status >= 400 && resp.status < 600 ? resp.status : 502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: `Ollama HTTP ${resp.status}: ${errBody.slice(0, 300)}` }
        }));
      }

      if (!isStreamRequested) {
        const nonStreamJson = await readJsonResponseToEvents(resp, 'ollama');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(nonStreamJson));
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const emitter = createAnthropicStreamEmitter(res, anthModel);
      const tagSplitter = createInlineThinkTagStreamParser(
        (d) => emitter.emitThinkingDelta(d),
        (d) => emitter.emitTextDelta(d),
        (inlineCall) => emitter.mergeToolCallDelta({
          index: 0,
          id: inlineCall.id,
          type: 'function',
          function: { name: inlineCall.name, arguments: inlineCall.arguments }
        })
      );

      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let ndBuf = '';
      const usageStats = { inputTokens: 0, outputTokens: 0 };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        ndBuf += decoder.decode(value, { stream: true });
        const lines = ndBuf.split(/\r?\n/);
        ndBuf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let frame;
          try {
            frame = JSON.parse(trimmed);
          } catch (_) {
            continue;
          }
          const msg = frame.message || {};
          if (msg.thinking) emitter.emitThinkingDelta(String(msg.thinking));
          if (msg.content) tagSplitter.push(String(msg.content));
          if (Array.isArray(msg.tool_calls)) {
            msg.tool_calls.forEach((tc, i) => {
              emitter.mergeToolCallDelta({ index: Number.isInteger(tc.index) ? tc.index : i, ...tc });
            });
          }
          if (frame.prompt_eval_count) usageStats.inputTokens = frame.prompt_eval_count;
          if (frame.eval_count) usageStats.outputTokens = frame.eval_count;
        }
      }
      if (ndBuf.trim()) {
        try {
          const tail = JSON.parse(ndBuf.trim());
          if (tail.message?.thinking) emitter.emitThinkingDelta(String(tail.message.thinking));
          if (tail.message?.content) tagSplitter.push(String(tail.message.content));
        } catch (tailErr) {
          console.warn('[claude-code-runner] ollama tail parse warn:', tailErr.message);
        }
      }
      tagSplitter.flush();
      emitter.finalize(usageStats);
      return res.end();
    } finally {
      clearTimeout(timer);
      if (targetConfig.activeFetchController === controller) {
        targetConfig.activeFetchController = null;
      }
    }
  }

  // OpenRouter provider
  const cleanOrKey = String(targetConfig.openRouterKey || '').replace(/^Bearer\s+/i, '').trim();
  if (!cleanOrKey) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'authentication_error',
        message: 'OPENROUTER_KEY_MISSING: Model gratis (:free) di OpenRouter tetap membutuhkan API Key akun OpenRouter (gratis tanpa saldo). Masukkan API Key sk-or-v1-... di Pengaturan -> Providers & API, atau beralih ke Ollama.'
      }
    }));
  }

  const openRouterUrl = resolveUpstreamUrl(targetConfig.openRouterBaseUrl || 'https://openrouter.ai/api/v1/chat/completions', '');
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${cleanOrKey}`,
    'HTTP-Referer': 'http://localhost:4040',
    'X-Title': 'ZOZ Router Z21 Claude Code'
  };

  const requestedModel = String(chatReq.model || 'openrouter/free').trim() || 'openrouter/free';
  const isFree = isFreeOpenRouterModel(requestedModel);
  const candidateModels = isFree
    ? [
        requestedModel,
        ...OPENROUTER_FREE_FALLBACK_POOL.filter(m => m.toLowerCase() !== requestedModel.toLowerCase())
      ]
    : [requestedModel];
  const toolLessMessages = chatReq.tools.length > 0
    ? buildToolLessOpenRouterMessages(chatReq.messages, chatReq.tools)
    : chatReq.messages;

  const buildOpenRouterBody = ({ modelId, includeReasoning, useTools, maxTokensOverride }) => {
    const modelIsFree = isFreeOpenRouterModel(modelId);
    const baseCap = modelIsFree ? Math.min(chatReq.maxTokens, 4096) : chatReq.maxTokens;
    const effectiveMaxTokens = maxTokensOverride ? Math.min(baseCap, maxTokensOverride) : baseCap;
    const payload = {
      model: modelId,
      messages: useTools ? chatReq.messages : toolLessMessages,
      stream: isStreamRequested,
      max_tokens: effectiveMaxTokens,
      provider: { allow_fallbacks: true }
    };
    if (useTools && chatReq.tools.length > 0) {
      payload.tools = chatReq.tools;
      payload.tool_choice = 'auto';
    }
    if (includeReasoning) {
      payload.reasoning = { effort: chatReq.effort };
    }
    return payload;
  };

  const controller = new AbortController();
  targetConfig.activeFetchController = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let lastErrStatus = 502;
    let lastErrMessage = 'OpenRouter gagal memproses permintaan.';

    const postOpenRouter = async (bodyOpts) => {
      if (isFreeOpenRouterModel(bodyOpts.modelId)) {
        await paceOpenRouterFreeRequest(cleanOrKey, 420, controller.signal);
      }
      return await fetch(openRouterUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildOpenRouterBody(bodyOpts)),
        signal: controller.signal
      });
    };

    for (let candIdx = 0; candIdx < candidateModels.length; candIdx++) {
      const candModel = candidateModels[candIdx];
      const modelIsFree = isFreeOpenRouterModel(candModel);
      const isNativeReasoningModel = /\b(r1|qwq|thinking)\b/i.test(candModel);
      let includeReasoning = Boolean(chatReq.wantsThinking && (!modelIsFree || isNativeReasoningModel));
      let useTools = chatReq.tools.length > 0;
      let maxTokensOverride = 0;

      let resp = await postOpenRouter({
        modelId: candModel,
        includeReasoning,
        useTools,
        maxTokensOverride
      });

      // Retry recovery stages on same candidate before rotating to next free model
      let recoveryTries = 0;
      while (!resp.ok && recoveryTries < 3) {
        recoveryTries += 1;
        const errStatus = resp.status;
        const errBody = await resp.text().catch(() => '');
        lastErrStatus = errStatus >= 400 && errStatus < 600 ? errStatus : 502;
        lastErrMessage = `OpenRouter HTTP ${errStatus} (${candModel}): ${errBody.slice(0, 320)}`;

        if (errStatus === 404 && /data\s*policy/i.test(errBody)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'api_error',
              message: 'Kebijakan Privasi OpenRouter memblokir model gratis (:free). Buka https://openrouter.ai/settings/privacy lalu aktifkan izin model gratis ("Enable free endpoints that may publish prompts"), kemudian coba lagi.'
            }
          }));
        }

        let recoveredSameModel = false;
        if ((errStatus === 400 || errStatus === 422) && includeReasoning) {
          includeReasoning = false;
          recoveredSameModel = true;
        }
        if ((errStatus === 400 || errStatus === 402 || errStatus === 422) && /max_tokens|context|length|afford/i.test(errBody)) {
          const affordMatch = errBody.match(/can only afford\s+(\d+)/i);
          const safeCap = affordMatch ? Math.max(512, parseInt(affordMatch[1], 10) - 128) : 1536;
          if (!maxTokensOverride || maxTokensOverride > safeCap) {
            maxTokensOverride = safeCap;
            recoveredSameModel = true;
          }
        }
        if ((errStatus === 400 || errStatus === 404 || errStatus === 422) && useTools && /support\s+tool|tool_choice|tool\s+use|function|tools/i.test(errBody)) {
          // Try tool-less XML bridge on primary user-selected model, OR on the final candidate if all native-tool free models failed
          if (candIdx === 0 || candIdx === candidateModels.length - 1 || !isFree) {
            useTools = false;
            recoveredSameModel = true;
          }
        }

        if (!recoveredSameModel) {
          break;
        }
        resp = await postOpenRouter({
          modelId: candModel,
          includeReasoning,
          useTools,
          maxTokensOverride
        });
      }

      if (!resp.ok) {
        const failBody = await resp.text().catch(() => '');
        if (failBody) {
          lastErrStatus = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
          lastErrMessage = `OpenRouter HTTP ${resp.status} (${candModel}): ${failBody.slice(0, 320)}`;
        }
        const canRotateFree = isFree &&
          candIdx < candidateModels.length - 1 &&
          [400, 404, 408, 422, 429, 500, 502, 503, 504].includes(resp.status);
        if (canRotateFree) {
          console.warn(`[claude-code-runner] OpenRouter free fallback from ${candModel} (HTTP ${resp.status})`);
          if (resp.status === 429) {
            await new Promise(r => setTimeout(r, 350));
          }
          continue;
        }
        res.writeHead(lastErrStatus, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: lastErrMessage }
        }));
      }

      if (!isStreamRequested) {
        const nonStreamJson = await readJsonResponseToEvents(resp, 'openrouter');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(nonStreamJson));
      }

      // Inspect SSE stream BEFORE committing HTTP 200 headers so HTTP-200 error payloads on :free can rotate cleanly
      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let sseBuf = '';
      let headersCommitted = false;
      let emitter = null;
      let tagSplitter = null;
      let shouldRotateFromStreamError = false;
      const usageStats = { inputTokens: 0, outputTokens: 0 };

      const ensureSseCommitted = () => {
        if (headersCommitted) return;
        headersCommitted = true;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        emitter = createAnthropicStreamEmitter(res, anthModel);
        tagSplitter = createInlineThinkTagStreamParser(
          (d) => emitter.emitThinkingDelta(d),
          (d) => emitter.emitTextDelta(d),
          (inlineCall) => emitter.mergeToolCallDelta({
            index: 0,
            id: inlineCall.id,
            type: 'function',
            function: { name: inlineCall.name, arguments: inlineCall.arguments }
          })
        );
      };

      const processParsedSseObj = (parsed) => {
        if (!parsed || typeof parsed !== 'object') return;
        if (parsed.error) {
          const errMsg = parsed.error.message || (typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error));
          lastErrStatus = Number(parsed.error.code) >= 400 && Number(parsed.error.code) < 600 ? Number(parsed.error.code) : 502;
          lastErrMessage = `OpenRouter Stream Error (${candModel}): ${String(errMsg).slice(0, 320)}`;
          if (!headersCommitted) {
            shouldRotateFromStreamError = true;
            return 'abort_stream';
          }
          console.warn('[claude-code-runner] mid-stream OpenRouter error after headers committed:', errMsg);
          return;
        }
        if (parsed.usage) {
          if (parsed.usage.prompt_tokens) usageStats.inputTokens = parsed.usage.prompt_tokens;
          if (parsed.usage.completion_tokens) usageStats.outputTokens = parsed.usage.completion_tokens;
        }
        const delta = parsed.choices?.[0]?.delta || {};
        const hasReasoningDelta = Boolean(delta.reasoning || delta.reasoning_content || (Array.isArray(delta.reasoning_details) && delta.reasoning_details.some(rd => rd && typeof rd.text === 'string' && rd.text)));
        const hasTextDelta = typeof delta.content === 'string' && delta.content.length > 0;
        const hasToolDelta = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
        if (!hasReasoningDelta && !hasTextDelta && !hasToolDelta) {
          return;
        }
        ensureSseCommitted();
        if (delta.reasoning) emitter.emitThinkingDelta(String(delta.reasoning));
        if (delta.reasoning_content) emitter.emitThinkingDelta(String(delta.reasoning_content));
        if (Array.isArray(delta.reasoning_details)) {
          for (const rd of delta.reasoning_details) {
            if (rd && typeof rd.text === 'string' && rd.text) emitter.emitThinkingDelta(rd.text);
          }
        }
        if (hasTextDelta) {
          tagSplitter.push(delta.content);
        }
        if (hasToolDelta) {
          for (const tc of delta.tool_calls) {
            emitter.mergeToolCallDelta(tc);
          }
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });
        const lines = sseBuf.split(/\r?\n/);
        sseBuf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          let parsed;
          try {
            parsed = JSON.parse(dataStr);
          } catch (_) {
            continue;
          }
          const sig = processParsedSseObj(parsed);
          if (sig === 'abort_stream') {
            try { await reader.cancel(); } catch (cancelErr) { console.warn('[claude-code-runner] reader cancel notice:', cancelErr.message); }
            break;
          }
        }
        if (shouldRotateFromStreamError) break;
      }

      if (shouldRotateFromStreamError) {
        if (isFree && candIdx < candidateModels.length - 1) {
          console.warn(`[claude-code-runner] OpenRouter stream error fallback from ${candModel}`);
          continue;
        }
        res.writeHead(lastErrStatus, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: lastErrMessage }
        }));
      }

      ensureSseCommitted();
      tagSplitter.flush();
      emitter.finalize(usageStats);
      return res.end();
    }

    res.writeHead(lastErrStatus, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      type: 'error',
      error: { type: 'api_error', message: lastErrMessage }
    }));
  } finally {
    clearTimeout(timer);
    if (targetConfig.activeFetchController === controller) {
      targetConfig.activeFetchController = null;
    }
  }
}

async function handleClaudeAnthropicBridgeRequest(req, res, pathname) {
  const remoteIp = req.socket?.remoteAddress || req.connection?.remoteAddress || '';
  const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
  if (!isLoopback) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'Loopback only' } }));
  }

  const m = String(pathname || '').match(/^\/api\/z21\/claude-bridge\/([a-zA-Z0-9_-]+)(\/.*)?$/);
  if (!m) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'Invalid bridge path' } }));
  }
  const token = m[1];
  const subPath = m[2] || '/';
  const runState = activeBridgeRuns.get(token);
  if (!runState) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Bridge session expired or unknown' } }));
  }

  if (subPath === '/api/hello' || subPath === '/' || req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(req.method === 'HEAD' ? undefined : '{}');
  }

  const bodyChunks = [];
  await new Promise((resolve) => {
    req.on('data', c => bodyChunks.push(c));
    req.on('end', resolve);
    req.on('error', resolve);
  });
  let anthBody = {};
  try {
    const rawStr = Buffer.concat(bodyChunks).toString('utf8');
    if (rawStr.trim()) anthBody = JSON.parse(rawStr);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: err.message } }));
  }

  if (subPath.endsWith('/count_tokens')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ input_tokens: estimateAnthropicInputTokens(anthBody) }));
  }

  if (subPath.endsWith('/v1/messages')) {
    try {
      if (tryHandleClaudeAuxiliaryMetaCall(anthBody, res, runState)) {
        return null;
      }
      const chatReq = convertAnthropicToChatRequest(anthBody, runState);
      return await callUpstreamAndStreamAnthropic({ chatReq, targetConfig: runState, anthBody, res });
    } catch (bridgeErr) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: bridgeErr.message || String(bridgeErr) }
        }));
      }
      if (!res.writableEnded) {
        res.end();
      }
      return null;
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: `Unsupported bridge subPath: ${subPath}` } }));
}

function relativizePreviewPath(rawPath, workingDir = '') {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  if (workingDir && !/^https?:\/\//i.test(clean)) {
    try {
      const absTarget = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(workingDir, clean);
      const absBase = path.resolve(workingDir);
      const rel = path.relative(absBase, absTarget);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return rel.replace(/\\/g, '/');
      }
    } catch (pathErr) {
      console.warn('[claude-code-runner] path relativize notice:', pathErr.message);
    }
  }
  return clean.replace(/\\/g, '/');
}

function summarizeClaudeToolResultContent(content) {
  let raw = flattenAnthropicContentText(content);
  raw = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/^\s*\d+(?:\u2192|->|\|)\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return 'Selesai.';
  return raw.length > 220 ? `${raw.slice(0, 217)}...` : raw;
}

function formatClaudeToolInputPreview(toolName, inputObj, workingDir = '') {
  const inp = (inputObj && typeof inputObj === 'object') ? inputObj : {};
  const lowerTool = String(toolName || '').toLowerCase();

  if (lowerTool === 'todowrite' && Array.isArray(inp.todos)) {
    return `${inp.todos.length} tugas`;
  }
  if ((lowerTool === 'task' || lowerTool === 'agent') && (inp.description || inp.subagent_type)) {
    const role = inp.subagent_type ? `[${inp.subagent_type}] ` : '';
    const desc = String(inp.description || inp.prompt || '').replace(/\s+/g, ' ').trim();
    const joined = `${role}${desc}`.trim();
    return joined.length > 100 ? `${joined.slice(0, 97)}...` : joined;
  }
  if (lowerTool === 'grep' && inp.pattern) {
    const pat = String(inp.pattern).replace(/\s+/g, ' ').trim();
    const target = inp.path ? ` @ ${relativizePreviewPath(inp.path, workingDir)}` : '';
    const joined = `"${pat}"${target}`;
    return joined.length > 100 ? `${joined.slice(0, 97)}...` : joined;
  }

  const rawFile = inp.file_path || inp.path || inp.notebook_path || '';
  if (rawFile) {
    let fileStr = relativizePreviewPath(rawFile, workingDir);
    if (lowerTool === 'read' && (Number.isFinite(inp.offset) || Number.isFinite(inp.limit))) {
      const startLine = Number.isFinite(inp.offset) ? Math.max(1, Number(inp.offset)) : 1;
      const rangeStr = Number.isFinite(inp.limit) ? `:${startLine}-${startLine + Math.max(0, Number(inp.limit) - 1)}` : `:${startLine}+`;
      fileStr += rangeStr;
    }
    return fileStr.length > 100 ? `${fileStr.slice(0, 97)}...` : fileStr;
  }

  const p = inp.url || inp.pattern || inp.command || inp.query || inp.description || '';
  if (p) {
    const s = String(p).replace(/\s+/g, ' ').trim();
    return s.length > 100 ? `${s.slice(0, 97)}...` : s;
  }
  const keys = Object.keys(inp);
  if (keys.length === 0) return '';
  return `${toolName}(${keys.slice(0, 3).join(',')})`.slice(0, 80);
}

function extractStreamingToolPreview(toolName, partialJsonStr, workingDir = '') {
  const txt = String(partialJsonStr || '');
  if (!txt) return '';
  try {
    const full = JSON.parse(txt);
    if (full && typeof full === 'object') {
      return formatClaudeToolInputPreview(toolName, full, workingDir);
    }
  } catch (_) {
    // Partial JSON still streaming; fallback to field regex below
  }
  const fieldPatterns = [
    ['file_path', /"file_path"\s*:\s*"((?:[^"\\]|\\.)*)"/],
    ['path', /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/],
    ['command', /"command"\s*:\s*"((?:[^"\\]|\\.)*)"/],
    ['pattern', /"pattern"\s*:\s*"((?:[^"\\]|\\.)*)"/],
    ['description', /"description"\s*:\s*"((?:[^"\\]|\\.)*)"/],
    ['url', /"url"\s*:\s*"((?:[^"\\]|\\.)*)"/]
  ];
  for (const [key, re] of fieldPatterns) {
    const m = txt.match(re);
    if (m && m[1]) {
      const val = m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\s+/g, ' ').trim();
      if (!val) continue;
      if (key === 'file_path' || key === 'path') {
        const rel = relativizePreviewPath(val, workingDir);
        return rel.length > 100 ? `${rel.slice(0, 97)}...` : rel;
      }
      return val.length > 100 ? `${val.slice(0, 97)}...` : val;
    }
  }
  return '';
}

function killProcessTreeSafe(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 4000,
        windowsHide: true
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch (err) {
    console.warn('[claude-code-runner] process kill notice:', err.message);
    try {
      child.kill();
    } catch (fallbackErr) {
      console.warn('[claude-code-runner] fallback kill notice:', fallbackErr.message);
    }
  }
}

function refreshWorkerIdleTimer(worker) {
  if (!worker || worker.closed) return;
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  if (worker.activeTurn) return;
  const idleMs = Number(worker.idleMs) > 0 ? Number(worker.idleMs) : DEFAULT_WORKER_IDLE_MS;
  worker.idleTimer = setTimeout(() => {
    worker.idleTimer = null;
    if (!worker.activeTurn && !worker.closed) {
      closeClaudeCodeSession(worker.sessionKey, { preserveResume: true, forceKill: false });
    }
  }, idleMs);
  if (typeof worker.idleTimer.unref === 'function') {
    worker.idleTimer.unref();
  }
}

function closeClaudeCodeSession(sessionId, { preserveResume = false, forceKill = false } = {}) {
  const sessionKey = String(sessionId || '').trim();
  if (!sessionKey) return false;
  const worker = sessionWorkers.get(sessionKey);
  if (!preserveResume) {
    resumeUuidBySession.delete(sessionKey);
  }
  if (!worker) return false;

  worker.closed = true;
  sessionWorkers.delete(sessionKey);
  activeBridgeRuns.delete(worker.runToken);
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  if (worker.runState?.activeFetchController) {
    try {
      worker.runState.activeFetchController.abort();
    } catch (abortErr) {
      console.warn('[claude-code-runner] upstream abort notice:', abortErr.message);
    }
    worker.runState.activeFetchController = null;
  }
  if (preserveResume && worker.hadSuccessfulTurn && isValidUuidV4Like(worker.claudeSessionUuid)) {
    resumeUuidBySession.set(sessionKey, {
      uuid: worker.claudeSessionUuid,
      cwdKey: normalizeDirKey(worker.cwd)
    });
  }
  if (worker.activeTurn) {
    const pendingTurn = worker.activeTurn;
    worker.activeTurn = null;
    try {
      pendingTurn.resolve({
        ok: false,
        aborted: true,
        code: -1,
        stderr: worker.stderrBuf.trim(),
        finalResultObj: pendingTurn.finalResultObj,
        sessionUuid: worker.claudeSessionUuid || '',
        workerPid: worker.child?.pid || null,
        reusedWorker: Boolean(pendingTurn.reusedWorker),
        hadEmittedAssistantDelta: Boolean(pendingTurn.hasEmittedAssistantDelta)
      });
    } catch (resErr) {
      console.warn('[claude-code-runner] pending turn resolve notice:', resErr.message);
    }
  }

  const child = worker.child;
  if (child) {
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch (stdinErr) {
      console.warn('[claude-code-runner] stdin end notice:', stdinErr.message);
    }
    if (forceKill || child.exitCode === null) {
      if (forceKill) {
        killProcessTreeSafe(child);
        if (typeof child.unref === 'function') child.unref();
      } else {
        const killGuard = setTimeout(() => {
          if (!worker.exited && child.exitCode === null) {
            killProcessTreeSafe(child);
          }
          if (typeof child.unref === 'function') child.unref();
        }, 800);
        if (typeof killGuard.unref === 'function') killGuard.unref();
      }
    }
  }
  return true;
}

function closeAllClaudeCodeSessions({ preserveResume = false } = {}) {
  const keys = Array.from(sessionWorkers.keys());
  for (const k of keys) {
    closeClaudeCodeSession(k, { preserveResume, forceKill: true });
  }
  return keys.length;
}

process.once('exit', () => {
  closeAllClaudeCodeSessions({ preserveResume: false });
});

function evictOldestIdleWorkerIfNeeded() {
  if (sessionWorkers.size < MAX_PERSISTENT_WORKERS) return;
  let oldestIdle = null;
  for (const w of sessionWorkers.values()) {
    if (!w || w.activeTurn || w.closed) continue;
    if (!oldestIdle || w.lastUsedAt < oldestIdle.lastUsedAt) {
      oldestIdle = w;
    }
  }
  if (oldestIdle) {
    closeClaudeCodeSession(oldestIdle.sessionKey, { preserveResume: true, forceKill: true });
  }
}

function createPersistentSessionWorker({
  binInfo,
  sessionKey,
  workingDir,
  permissionMode,
  effort,
  bridgeBaseUrl,
  resumeUuid = '',
  runConfig = {},
  idleMs = DEFAULT_WORKER_IDLE_MS
}) {
  evictOldestIdleWorkerIfNeeded();
  const runToken = crypto.randomBytes(18).toString('hex');
  const cleanResume = isValidUuidV4Like(resumeUuid) ? String(resumeUuid).trim().toLowerCase() : '';
  const runState = {
    token: runToken,
    provider: String(runConfig.provider || 'openrouter').toLowerCase() === 'ollama' ? 'ollama' : 'openrouter',
    model: String(runConfig.model || '').trim(),
    openRouterKey: String(runConfig.openRouterKey || '').trim(),
    openRouterBaseUrl: String(runConfig.openRouterBaseUrl || '').trim(),
    ollamaEndpoint: String(runConfig.ollamaEndpoint || 'http://127.0.0.1:11434').trim(),
    ollamaApiKey: String(runConfig.ollamaApiKey || '').trim(),
    effort: effort || 'medium',
    activeFetchController: null
  };
  activeBridgeRuns.set(runToken, runState);

  const cliArgs = [
    '-p',
    '--verbose',
    '--setting-sources', '',
    '--input-format=stream-json',
    '--output-format=stream-json',
    '--include-partial-messages',
    '--forward-subagent-text',
    '--permission-mode', permissionMode,
    '--effort', effort
  ];
  if (cleanResume) {
    cliArgs.push('--resume', cleanResume);
  }

  const env = {
    ...process.env,
    ANTHROPIC_BASE_URL: `${bridgeBaseUrl}/api/z21/claude-bridge/${runToken}`,
    ANTHROPIC_API_KEY: runToken,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
  };
  delete env.CLAUDE_CODE_OAUTH_TOKEN;

  const child = spawn(binInfo.binaryPath, cliArgs, {
    cwd: workingDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env
  });

  const worker = {
    sessionKey,
    runToken,
    runState,
    child,
    cwd: workingDir,
    permissionMode,
    usedResume: Boolean(cleanResume),
    claudeSessionUuid: cleanResume || '',
    turnCount: 0,
    hadSuccessfulTurn: false,
    lastUsedAt: Date.now(),
    idleMs,
    idleTimer: null,
    activeTurn: null,
    ndjsonBuf: '',
    stderrBuf: '',
    closed: false,
    exited: false
  };

  const handleStdoutEvent = (rawLine) => {
    const trimmed = String(rawLine || '').trim();
    if (!trimmed) return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch (_) {
      return;
    }
    const turn = worker.activeTurn;
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (ev.session_id && isValidUuidV4Like(ev.session_id)) {
        worker.claudeSessionUuid = ev.session_id;
      }
      if (turn) {
        turn.initEmitted = true;
        turn.onEvent('cc_init', {
          claudeVersion: ev.claude_code_version || binInfo.version,
          sessionUuid: worker.claudeSessionUuid || '',
          cwd: ev.cwd || worker.cwd,
          tools: Array.isArray(ev.tools) ? ev.tools : [],
          provider: worker.runState.provider,
          model: worker.runState.model,
          workerPid: child.pid || null,
          reusedWorker: Boolean(turn.reusedWorker)
        });
      }
      return;
    }
    if (!turn) return;

    if (ev.type === 'system' && (ev.subtype === 'status' || ev.subtype === 'thinking_tokens')) {
      turn.onEvent('cc_status', {
        subtype: ev.subtype,
        status: ev.status || '',
        estimatedTokens: ev.estimated_tokens || 0
      });
      return;
    }

    if (ev.type === 'stream_event' && ev.event) {
      const inner = ev.event;
      const parentToolId = ev.parent_tool_use_id || null;
      if (inner.type === 'message_start') {
        turn.currentRound += 1;
        turn.blockKinds.clear();
        turn.blockToolIds.clear();
        turn.onEvent('cc_round_start', { round: turn.currentRound, parentToolUseId: parentToolId });
        return;
      }
      if (inner.type === 'content_block_start') {
        const blkType = inner.content_block?.type || '';
        turn.blockKinds.set(inner.index, blkType);
        if (blkType === 'tool_use') {
          const tid = inner.content_block?.id || `tool_${inner.index}`;
          const tName = inner.content_block?.name || 'Tool';
          turn.blockToolIds.set(inner.index, tid);
          turn.pendingTools.set(tid, { id: tid, name: tName, inputJson: '', lastPreview: '' });
          turn.hasEmittedAssistantDelta = true;
          turn.onEvent('cc_tool_start', { id: tid, name: tName, round: turn.currentRound, parentToolUseId: parentToolId });
        }
        return;
      }
      if (inner.type === 'content_block_delta' && inner.delta) {
        if (inner.delta.type === 'thinking_delta' && inner.delta.thinking) {
          turn.hasEmittedAssistantDelta = true;
          turn.onEvent('cc_thinking_delta', {
            delta: inner.delta.thinking,
            round: turn.currentRound,
            parentToolUseId: parentToolId
          });
        } else if (inner.delta.type === 'text_delta' && inner.delta.text) {
          turn.hasEmittedAssistantDelta = true;
          turn.onEvent('cc_text_delta', {
            delta: inner.delta.text,
            round: turn.currentRound,
            parentToolUseId: parentToolId
          });
        } else if (inner.delta.type === 'input_json_delta' && inner.delta.partial_json) {
          const tid = turn.blockToolIds.get(inner.index);
          const tObj = tid ? turn.pendingTools.get(tid) : null;
          if (tObj) {
            tObj.inputJson += String(inner.delta.partial_json);
            const livePreview = extractStreamingToolPreview(tObj.name, tObj.inputJson, worker.cwd);
            if (livePreview && livePreview !== tObj.lastPreview) {
              tObj.lastPreview = livePreview;
              turn.onEvent('cc_tool_progress', {
                id: tid,
                name: tObj.name,
                preview: livePreview,
                round: turn.currentRound,
                parentToolUseId: parentToolId
              });
            }
          }
        }
        return;
      }
      if (inner.type === 'message_delta' && inner.delta?.stop_reason) {
        turn.onEvent('cc_message_stop_reason', {
          stopReason: inner.delta.stop_reason,
          round: turn.currentRound,
          outputTokens: inner.usage?.output_tokens || 0
        });
      }
      return;
    }

    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      const parentToolId = ev.parent_tool_use_id || null;
      for (const blk of ev.message.content) {
        if (blk && blk.type === 'tool_use') {
          turn.hasEmittedAssistantDelta = true;
          turn.onEvent('cc_tool_call', {
            id: blk.id || '',
            name: blk.name || 'Tool',
            input: blk.input || {},
            preview: formatClaudeToolInputPreview(blk.name || 'Tool', blk.input, worker.cwd),
            round: turn.currentRound,
            parentToolUseId: parentToolId
          });
        }
      }
      return;
    }

    if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
      for (const blk of ev.message.content) {
        if (blk && blk.type === 'tool_result') {
          turn.onEvent('cc_tool_result', {
            toolUseId: blk.tool_use_id || '',
            isError: Boolean(blk.is_error),
            summary: summarizeClaudeToolResultContent(blk.content),
            round: turn.currentRound
          });
        }
      }
      return;
    }

    if (ev.type === 'result') {
      turn.finalResultObj = ev;
      if (ev.session_id && isValidUuidV4Like(ev.session_id)) {
        worker.claudeSessionUuid = ev.session_id;
      }
      if (!ev.is_error) {
        worker.hadSuccessfulTurn = true;
        if (worker.claudeSessionUuid) {
          resumeUuidBySession.set(sessionKey, {
            uuid: worker.claudeSessionUuid,
            cwdKey: normalizeDirKey(worker.cwd)
          });
        }
      }
      turn.onEvent('cc_result', {
        result: typeof ev.result === 'string' ? ev.result : '',
        isError: Boolean(ev.is_error),
        stopReason: ev.stop_reason || 'end_turn',
        durationMs: ev.duration_ms || 0,
        numTurns: ev.num_turns || 1,
        usage: ev.usage || {},
        sessionUuid: worker.claudeSessionUuid || ''
      });
      worker.activeTurn = null;
      worker.lastUsedAt = Date.now();
      refreshWorkerIdleTimer(worker);
      turn.resolve({
        ok: !ev.is_error,
        code: ev.is_error ? 1 : 0,
        stderr: worker.stderrBuf.trim(),
        finalResultObj: ev,
        sessionUuid: worker.claudeSessionUuid || '',
        workerPid: child.pid || null,
        reusedWorker: Boolean(turn.reusedWorker),
        hadEmittedAssistantDelta: Boolean(turn.hasEmittedAssistantDelta)
      });
    }
  };

  child.stdout.on('data', (chunk) => {
    worker.ndjsonBuf += chunk.toString('utf8');
    const lines = worker.ndjsonBuf.split(/\r?\n/);
    worker.ndjsonBuf = lines.pop() || '';
    for (const ln of lines) {
      handleStdoutEvent(ln);
    }
  });

  child.stderr.on('data', (chunk) => {
    worker.stderrBuf += chunk.toString('utf8');
    if (worker.stderrBuf.length > 8000) {
      worker.stderrBuf = worker.stderrBuf.slice(-4000);
    }
  });

  const handleWorkerTermination = (code, errMsg = '') => {
    if (worker.exited) return;
    worker.exited = true;
    worker.closed = true;
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    if (sessionWorkers.get(sessionKey) === worker) {
      sessionWorkers.delete(sessionKey);
    }
    activeBridgeRuns.delete(worker.runToken);
    if (worker.ndjsonBuf.trim()) {
      handleStdoutEvent(worker.ndjsonBuf);
      worker.ndjsonBuf = '';
    }
    if (worker.activeTurn) {
      const pendingTurn = worker.activeTurn;
      worker.activeTurn = null;
      const errOut = errMsg || worker.stderrBuf.trim();
      pendingTurn.resolve({
        ok: code === 0 && !pendingTurn.finalResultObj?.is_error && Boolean(pendingTurn.finalResultObj),
        code: typeof code === 'number' ? code : -1,
        stderr: errOut,
        finalResultObj: pendingTurn.finalResultObj,
        sessionUuid: worker.claudeSessionUuid || '',
        workerPid: child.pid || null,
        reusedWorker: Boolean(pendingTurn.reusedWorker),
        hadEmittedAssistantDelta: Boolean(pendingTurn.hasEmittedAssistantDelta)
      });
    }
  };

  child.on('error', (spawnErr) => {
    handleWorkerTermination(-1, spawnErr.message);
  });

  child.on('close', (code) => {
    handleWorkerTermination(code);
  });

  sessionWorkers.set(sessionKey, worker);
  return worker;
}

function sendTurnToWorker(worker, prompt, abortSignal, onEvent) {
  return new Promise((resolve) => {
    if (!worker || worker.closed || worker.exited || !worker.child || !worker.child.stdin || worker.child.stdin.destroyed) {
      return resolve({
        ok: false,
        code: -1,
        stderr: 'Claude Code worker stdin tidak tersedia.',
        finalResultObj: null,
        sessionUuid: worker?.claudeSessionUuid || '',
        workerPid: worker?.child?.pid || null,
        reusedWorker: false,
        hadEmittedAssistantDelta: false
      });
    }

    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }

    worker.turnCount += 1;
    const reusedWorker = worker.turnCount > 1;
    worker.lastUsedAt = Date.now();
    worker.stderrBuf = '';

    let settled = false;
    let onAbort = null;
    const finishTurn = (outcome) => {
      if (settled) return;
      settled = true;
      if (abortSignal && onAbort) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      resolve(outcome);
    };

    const turnCtx = {
      turnNumber: worker.turnCount,
      reusedWorker,
      currentRound: 0,
      blockKinds: new Map(),
      blockToolIds: new Map(),
      pendingTools: new Map(),
      finalResultObj: null,
      hasEmittedAssistantDelta: false,
      initEmitted: false,
      onEvent,
      resolve: finishTurn
    };
    worker.activeTurn = turnCtx;

    if (abortSignal) {
      onAbort = () => {
        closeClaudeCodeSession(worker.sessionKey, {
          preserveResume: Boolean(worker.hadSuccessfulTurn),
          forceKill: true
        });
      };
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    if (reusedWorker) {
      onEvent('cc_init', {
        claudeVersion: resolveClaudeCodeBinary().version || '',
        sessionUuid: worker.claudeSessionUuid || '',
        cwd: worker.cwd,
        tools: [],
        provider: worker.runState.provider,
        model: worker.runState.model,
        workerPid: worker.child.pid || null,
        reusedWorker: true
      });
    }

    const userPayload = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: prompt }
    }) + '\n';
    try {
      worker.child.stdin.write(userPayload, 'utf8');
    } catch (writeErr) {
      worker.activeTurn = null;
      finishTurn({
        ok: false,
        code: -1,
        stderr: writeErr.message,
        finalResultObj: null,
        sessionUuid: worker.claudeSessionUuid || '',
        workerPid: worker.child.pid || null,
        reusedWorker,
        hadEmittedAssistantDelta: false
      });
    }
  });
}

async function streamClaudeCodeTurn(options = {}, onEvent = () => {}) {
  const binInfo = resolveClaudeCodeBinary();
  if (!binInfo.available || !binInfo.binaryPath) {
    return { ok: false, errorCode: 'CLAUDE_CODE_NOT_FOUND', error: 'Claude Code CLI binary tidak ditemukan pada mesin host.' };
  }

  const prompt = String(options.prompt || '').trim();
  if (!prompt) {
    return { ok: false, errorCode: 'EMPTY_PROMPT', error: 'Prompt tidak boleh kosong.' };
  }

  const sessionKey = String(options.sessionId || 'default_z21').trim();
  const permissionPreset = String(options.permissionPreset || 'auto').toLowerCase();
  const permissionMode = permissionPreset === 'request-review' ? 'acceptEdits' : 'bypassPermissions';
  const rawEffort = String(options.effort || 'medium').toLowerCase();
  const effort = ['low', 'medium', 'high', 'max'].includes(rawEffort) ? rawEffort : 'medium';

  let workingDir = String(options.cwd || process.cwd()).trim();
  try {
    if (!workingDir || !fs.existsSync(workingDir) || !fs.statSync(workingDir).isDirectory()) {
      workingDir = process.cwd();
    } else {
      workingDir = fs.realpathSync(workingDir);
    }
  } catch (cwdErr) {
    console.warn('[claude-code-runner] cwd resolve fallback:', cwdErr.message);
    workingDir = process.cwd();
  }
  const workingDirKey = normalizeDirKey(workingDir);

  const bridgeBaseUrl = String(options.bridgeBaseUrl || `http://127.0.0.1:${options.localPort || 4040}`).replace(/\/+$/, '');
  const liveRunConfig = {
    provider: String(options.provider || 'openrouter').toLowerCase() === 'ollama' ? 'ollama' : 'openrouter',
    model: String(options.model || '').trim(),
    openRouterKey: String(options.openRouterKey || process.env.OPENROUTER_API_KEY || '').trim(),
    openRouterBaseUrl: String(options.openRouterBaseUrl || '').trim(),
    ollamaEndpoint: String(options.ollamaEndpoint || 'http://127.0.0.1:11434').trim(),
    ollamaApiKey: String(options.ollamaApiKey || process.env.OLLAMA_API_KEY || '').trim(),
    effort
  };

  let worker = sessionWorkers.get(sessionKey) || null;
  if (worker && (worker.closed || worker.exited || !worker.child || worker.child.exitCode !== null || worker.child.killed)) {
    sessionWorkers.delete(sessionKey);
    activeBridgeRuns.delete(worker.runToken);
    worker = null;
  }
  const cwdChangedFromWorker = Boolean(worker && normalizeDirKey(worker.cwd) !== workingDirKey);
  if (worker && (cwdChangedFromWorker || worker.permissionMode !== permissionMode || worker.activeTurn)) {
    closeClaudeCodeSession(sessionKey, {
      preserveResume: !cwdChangedFromWorker && Boolean(worker.hadSuccessfulTurn),
      forceKill: true
    });
    worker = null;
  }

  const savedResume = resumeUuidBySession.get(sessionKey) || null;
  const savedResumeMatchesCwd = Boolean(savedResume && typeof savedResume === 'object' && savedResume.cwdKey === workingDirKey);
  const canUseClientResume = Boolean(
    !cwdChangedFromWorker &&
    (!savedResume || savedResumeMatchesCwd) &&
    isValidUuidV4Like(options.claudeSessionUuid)
  );
  const candidateResumeUuid = canUseClientResume
    ? String(options.claudeSessionUuid).trim().toLowerCase()
    : (savedResumeMatchesCwd && isValidUuidV4Like(savedResume.uuid) ? savedResume.uuid : '');

  if (!worker) {
    worker = createPersistentSessionWorker({
      binInfo,
      sessionKey,
      workingDir,
      permissionMode,
      effort,
      bridgeBaseUrl,
      resumeUuid: candidateResumeUuid,
      runConfig: liveRunConfig
    });
  } else {
    worker.runState.provider = liveRunConfig.provider;
    worker.runState.model = liveRunConfig.model;
    worker.runState.openRouterKey = liveRunConfig.openRouterKey;
    worker.runState.openRouterBaseUrl = liveRunConfig.openRouterBaseUrl;
    worker.runState.ollamaEndpoint = liveRunConfig.ollamaEndpoint;
    worker.runState.ollamaApiKey = liveRunConfig.ollamaApiKey;
    worker.runState.effort = liveRunConfig.effort;
  }

  let outcome = await sendTurnToWorker(worker, prompt, options.abortSignal, onEvent);

  const errCombined = `${outcome.stderr || ''} ${outcome.finalResultObj?.result || ''}`;
  const isResumeCollision = Boolean(
    worker.usedResume &&
    !outcome.ok &&
    !outcome.aborted &&
    !outcome.hadEmittedAssistantDelta &&
    (/already in use|No conversation found|session.*not found|Exited with code/i.test(errCombined) || outcome.code !== 0)
  );
  if (isResumeCollision) {
    resumeUuidBySession.delete(sessionKey);
    closeClaudeCodeSession(sessionKey, { preserveResume: false, forceKill: true });
    worker = createPersistentSessionWorker({
      binInfo,
      sessionKey,
      workingDir,
      permissionMode,
      effort,
      bridgeBaseUrl,
      resumeUuid: '',
      runConfig: liveRunConfig
    });
    outcome = await sendTurnToWorker(worker, prompt, options.abortSignal, onEvent);
  }

  if (!outcome.ok && !outcome.aborted && !options.abortSignal?.aborted) {
    onEvent('cc_error', {
      error: outcome.finalResultObj?.result || outcome.stderr || `Claude Code exited with code ${outcome.code}`
    });
  }
  return outcome;
}

module.exports = {
  resolveClaudeCodeBinary,
  getClaudeCodeStatus,
  deriveDeterministicUuid,
  normalizeDirKey,
  isFreeOpenRouterModel,
  sanitizeJsonSchemaForOpenRouter,
  buildToolLessOpenRouterMessages,
  convertAnthropicToChatRequest,
  estimateAnthropicInputTokens,
  createInlineThinkTagStreamParser,
  createAnthropicStreamEmitter,
  summarizeClaudeToolResultContent,
  formatClaudeToolInputPreview,
  handleClaudeAnthropicBridgeRequest,
  streamClaudeCodeTurn,
  closeClaudeCodeSession,
  closeAllClaudeCodeSessions,
  OPENROUTER_FREE_FALLBACK_POOL,
  _activeBridgeRuns: activeBridgeRuns,
  _sessionWorkers: sessionWorkers
};
