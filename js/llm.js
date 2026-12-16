// @ts-nocheck
/* ==========================================================================
   llm.js —— 大模型统一适配层
   · DeepSeek Worker 中转模式（默认，前端不存 API Key，带 Bearer 会话 Token）
   · 自定义 OpenAI 兼容端点 + API Key（备用）
   · 双场景模型/思考模式路由 + JSON 健壮解析 + 失败重试 1 次 + 连接测试
   ========================================================================== */

import { loadConfig, getSessionToken, notifyUnauthorized, getWorkerBaseUrl } from './storage.js?v=20261216a';

export class LLMError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = 'LLMError';
    this.code = code || 'unknown';
    this.status = status || 0;
  }
}

export function isCustomMode(cfg) {
  return cfg.mode === 'custom' || cfg.mode === 'custom_openai';
}

export function isLLMConfigured(cfg) {
  const c = cfg || loadConfig();
  if (isCustomMode(c)) return Boolean(String(c.customBaseUrl || '').trim() && String(c.customApiKey || '').trim());
  return Boolean(String(c.workerUrl || '').trim());
}

function chatEndpoint(cfg) {
  if (!isCustomMode(cfg)) {
    const base = getWorkerBaseUrl(cfg);
    if (!base) throw new LLMError('未配置 Worker URL', 'not_configured');
    return `${base}/api/chat`;
  }
  let base = String(cfg.customBaseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new LLMError('未配置自定义 Base URL', 'not_configured');
  if (!/\/chat\/completions$/i.test(base)) base += '/chat/completions';
  return base;
}

function buildHeaders(cfg) {
  const headers = { 'Content-Type': 'application/json' };
  if (isCustomMode(cfg)) {
    const key = String(cfg.customApiKey || '').trim();
    if (!key) throw new LLMError('未配置 API Key', 'not_configured');
    headers['Authorization'] = `Bearer ${key}`;
  } else {
    const token = getSessionToken();
    if (!token) throw new LLMError('请先登录账号后再使用 AI 教练', 'auth', 0);
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export function sceneProfile(scene, cfg) {
  if (scene === 'intake') {
    return {
      model: String(cfg.fastModel || 'deepseek-flash'),
      thinking: { type: 'enabled' },
      timeoutMs: 90000
    };
  }
  return {
    model: String(cfg.reasoningModel || 'deepseek-v4-pro'),
    thinking: { type: 'enabled' },
    timeoutMs: 180000
  };
}

async function postOnce(url, headers, payload, timeoutMs, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new LLMError('请求超时', 'timeout');
    }
    throw new LLMError('请求失败（网络、跨域或地址错误）', 'network');
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* keep raw text */ }

  if (!res.ok) {
    let upstreamMsg = '';
    if (data && typeof data.message === 'string' && data.message) {
      upstreamMsg = data.message;
    } else if (data && data.error) {
      upstreamMsg = typeof data.error === 'string' ? data.error : (data.error.message || '');
    }
    if (res.status === 401) {
      if (options && options.worker) {
        notifyUnauthorized();
        throw new LLMError('登录已过期，请重新登录', 'auth', 401);
      }
      throw new LLMError('鉴权失败（401）', 'auth', 401);
    }
    if (res.status === 429) {
      throw new LLMError(upstreamMsg || '今日 AI 教练调用次数已达上限', 'quota', 429);
    }
    throw new LLMError(`接口返回错误（HTTP ${res.status}）${upstreamMsg ? '：' + upstreamMsg : ''}`, 'http', res.status);
  }
  if (!data) {
    throw new LLMError('响应不是合法 JSON', 'parse');
  }
  return data;
}

function normalizeModelText(text) {
  let s = String(text == null ? '' : text);
  // 去 BOM / 零宽字符
  s = s.replace(/^\uFEFF/, '').replace(/[\u200B-\u200D\u2060]/g, '');
  // 去掉推理模型可能输出的 <think>...</think> 段
  s = s.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  s = s.trim();
  // 去掉 markdown 代码块围栏
  if (s.startsWith('```')) {
    s = s.replace(/^```[a-zA-Z0-9_-]*\s*/, '').replace(/\s*```$/, '').trim();
  }
  return s;
}

function tryParseObject(str) {
  try {
    const v = JSON.parse(str);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch (e) { /* ignore */ }
  return null;
}

function snippetOf(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t.length > 100 ? t.slice(0, 100) + '…' : t;
}

export function extractJson(text) {
  const s = normalizeModelText(text);
  if (!s) throw new LLMError('模型返回内容为空', 'parse');
  // 尝试直接解析
  let v = tryParseObject(s);
  if (v) return v;

  // 括号配对扫描：从每个 { 开始找配对的 }，兼容前后夹杂说明文字/多余括号
  let scanned = 0;
  for (let i = 0; i < s.length && scanned < 25; i++) {
    if (s[i] !== '{') continue;
    scanned++;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          v = tryParseObject(s.slice(i, j + 1));
          if (v) return v;
          break;
        }
      }
    }
  }

  // 截取首个 { 到最后一个 }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    v = tryParseObject(s.slice(start, end + 1));
    if (v) return v;
  }
  const snip = snippetOf(s);
  throw new LLMError(`模型返回内容无法解析为 JSON${snip ? '（收到：' + snip + '）' : ''}`, 'parse');
}

function extractResponse(data) {
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  const msg = choice && choice.message ? choice.message : {};
  let content = msg.content;
  if (Array.isArray(content)) {
    content = content.map(part => (typeof part === 'string' ? part : (part && part.text) || '')).join('');
  }
  const reasoning = msg.reasoning_content || msg.reasoning || '';
  return {
    content: String(content == null ? '' : content),
    reasoning: String(reasoning || ''),
    finishReason: String((choice && choice.finish_reason) || '')
  };
}

/**
 * 统一入口：发送多轮消息并返回解析后的 JSON
 * @param {{scene:'intake'|'plan'|'review', messages:Array, config?:object}} opts
 */
export async function callChatJSON(opts) {
  const { scene, messages } = opts || {};
  const cfg = opts && opts.config ? Object.assign(loadConfig(), opts.config) : loadConfig();
  if (!isLLMConfigured(cfg)) {
    throw new LLMError('未配置 Worker URL 或自定义端点', 'not_configured');
  }
  const url = chatEndpoint(cfg);
  const headers = buildHeaders(cfg);
  const worker = !isCustomMode(cfg);
  const sp = sceneProfile(scene, cfg);
  const basePayload = {
    model: sp.model,
    messages,
    thinking: sp.thinking,
    response_format: { type: 'json_object' },
    max_tokens: 4096,
    stream: false
  };

  let lastErr = null;
  let payload = basePayload;
  for (let attempt = 0; attempt < 2; attempt++) {
    const data = await postOnce(url, headers, payload, sp.timeoutMs, { worker });
    const { content, reasoning, finishReason } = extractResponse(data);

    let parsed = null;
    let parseErr = null;
    // 优先解析 content；若为空或非 JSON，再尝试从 reasoning 中提取
    const candidates = [];
    if (content && content.trim()) candidates.push(content);
    if (reasoning && reasoning.trim()) candidates.push(reasoning);
    for (const raw of candidates) {
      try {
        parsed = extractJson(raw);
        break;
      } catch (e) {
        if (!parseErr) parseErr = e;
      }
    }
    if (parsed) {
      return {
        data: parsed,
        content: (content && content.trim()) ? content : reasoning,
        reasoning,
        reasoningSummary: reasoning ? String(reasoning).slice(0, 1200) : '',
        model: sp.model
      };
    }
    if (!parseErr) {
      parseErr = new LLMError(
        `模型返回内容为空${finishReason ? '（finish_reason=' + finishReason + '）' : ''}`,
        'parse'
      );
    }
    lastErr = parseErr;

    // 仅解析失败时自动重试 1 次：截断则提高上限，否则追加严格 JSON 提醒
    if (attempt === 0) {
      if (finishReason === 'length') {
        payload = Object.assign({}, basePayload, { max_tokens: 8192 });
      } else {
        const msgs = Array.isArray(messages) ? messages.slice() : [];
        msgs.push({
          role: 'user',
          content: '你上一次的回复不是合法 JSON。请严格只输出一个合法 JSON 对象，不要 markdown 代码块，不要任何解释或前后缀。'
        });
        payload = Object.assign({}, basePayload, { messages: msgs });
      }
    }
  }
  throw lastErr || new LLMError('模型返回内容无法解析为 JSON', 'parse');
}

/** 把错误转成给用户看的明确反馈 */
export function describeError(err, cfg) {
  const c = cfg || loadConfig();
  const code = err && err.code;
  if (code === 'not_configured') return '请先填写 Worker URL（或自定义端点与 API Key）';
  if (code === 'auth') {
    return isCustomMode(c) ? 'API Key 无效或未授权（401）' : ((err && err.message) || '登录已过期，请重新登录');
  }
  if (code === 'quota') return (err && err.message) || '今日 AI 教练调用次数已达上限';
  if (code === 'timeout') return '连接超时：模型深度思考耗时较长或网络异常，请稍后重试';
  if (code === 'network') return '请求失败：跨域被拒、地址错误或处于离线状态';
  if (code === 'parse') return (err && err.message) || '模型返回内容无法解析为 JSON';
  if (code === 'http') return err.message || '接口返回错误';
  return (err && err.message) || '未知错误';
}

/** 设置页【测试连接】 */
export async function testConnection(overrideConfig) {
  const cfg = Object.assign(loadConfig(), overrideConfig || {});
  if (!isLLMConfigured(cfg)) {
    throw new LLMError('未配置 Worker URL 或自定义端点', 'not_configured');
  }
  const url = chatEndpoint(cfg);
  const headers = buildHeaders(cfg);
  const worker = !isCustomMode(cfg);
  const model = String(cfg.fastModel || 'deepseek-flash');
  const payload = {
    model,
    messages: [
      { role: 'system', content: '你是连通性测试助手。请只输出 json。' },
      { role: 'user', content: '请返回 json：{"ok": true, "message": "pong"}' }
    ],
    thinking: { type: 'disabled' },
    response_format: { type: 'json_object' },
    max_tokens: 64,
    stream: false
  };
  const data = await postOnce(url, headers, payload, 15000, { worker });
  const { content, reasoning } = extractResponse(data);
  let ok = false;
  for (const raw of [content, reasoning]) {
    if (!raw || !raw.trim()) continue;
    try { extractJson(raw); ok = true; break; } catch (e) { /* try next */ }
  }
  if (!ok) {
    extractJson(content && content.trim() ? content : reasoning);
  }
  return { ok: true, message: `连接成功（模型：${model}）`, model };
}
