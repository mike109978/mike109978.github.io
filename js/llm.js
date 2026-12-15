// @ts-nocheck
/* ==========================================================================
   llm.js —— 大模型统一适配层
   · DeepSeek Worker 中转模式（默认，前端不存 API Key，带 Bearer 会话 Token）
   · 自定义 OpenAI 兼容端点 + API Key（备用）
   · 双场景模型/思考模式路由 + JSON 健壮解析 + 失败重试 1 次 + 连接测试
   ========================================================================== */

import { loadConfig, getSessionToken, notifyUnauthorized, getWorkerBaseUrl } from './storage.js';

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
      thinking: { type: 'disabled' },
      timeoutMs: 30000
    };
  }
  return {
    model: String(cfg.reasoningModel || 'deepseek-v4-pro'),
    thinking: { type: 'enabled' },
    timeoutMs: 60000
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

export function extractJson(text) {
  let s = String(text == null ? '' : text).trim();
  if (!s) throw new LLMError('模型返回内容为空', 'parse');
  // 去掉 markdown 代码块围栏
  if (s.startsWith('```')) {
    s = s.replace(/^```[a-zA-Z0-9_-]*\s*/, '').replace(/\s*```$/, '').trim();
  }
  // 尝试直接解析
  try {
    const v = JSON.parse(s);
    if (v && typeof v === 'object') return v;
  } catch (e) { /* fallthrough */ }
  // 截取首个 { 到最后一个 }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const candidate = s.slice(start, end + 1);
    try {
      const v = JSON.parse(candidate);
      if (v && typeof v === 'object') return v;
    } catch (e) { /* fallthrough */ }
  }
  throw new LLMError('模型返回内容无法解析为 JSON', 'parse');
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
    reasoning: String(reasoning || '')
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
  const payload = {
    model: sp.model,
    messages,
    thinking: sp.thinking,
    response_format: { type: 'json_object' },
    max_tokens: 4096,
    stream: false
  };

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const data = await postOnce(url, headers, payload, sp.timeoutMs, { worker });
    const { content, reasoning } = extractResponse(data);
    try {
      const parsed = extractJson(content);
      return {
        data: parsed,
        content,
        reasoning,
        reasoningSummary: reasoning ? String(reasoning).slice(0, 1200) : '',
        model: sp.model
      };
    } catch (e) {
      lastErr = e;
      // 仅解析失败时自动重试 1 次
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
  if (code === 'timeout') return '连接超时：请检查 Worker 地址或网络';
  if (code === 'network') return '请求失败：跨域被拒、地址错误或处于离线状态';
  if (code === 'parse') return '模型返回内容无法解析为 JSON';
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
  const { content } = extractResponse(data);
  extractJson(content);
  return { ok: true, message: `连接成功（模型：${model}）`, model };
}
