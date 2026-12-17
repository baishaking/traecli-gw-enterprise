// lib/convert.mjs —— OpenAI 请求形状 -> Trae 上游形状
//
// 全部形状都来自实测（不是猜文档）：
//  - messages[].content 必须是 [{type:"text",text}] 数组；纯字符串会被判参数非法
//  - 图片只认 {type:"image_url", image_url:{url:"data:<mime>;base64,..."}}
//    反例（都失败，别再试）：
//      {type:"image_url", value:{mimeType,data}}  -> 4001（这是 Trae 客户端内部
//          VS Code LanguageModel API 层的形状，不是线上协议）
//      {type:"image_url", image_url:"data:..."}   -> HTTP 500（不支持字符串简写）
//      {type:"image", source:{type,media_type,data}} -> 4001（Anthropic 形状，上游不认）
//  - tools[].function.parameters 必须是 **JSON 字符串**（对象会 500）
//  - assistant 历史里的 tool_calls 用上游方言 function_call，透传 OpenAI 形状会丢工具历史
//  - OpenAI 新协议把 system 改名为 developer，上游会拒（4027），需映射回 system

/** 图片部件 -> 上游形状；无法识别时返回 null（调用方据此决定是否丢弃）。 */
export function toUpstreamImagePart(p) {
  const raw = typeof p.image_url === 'string'
    ? p.image_url
    : (p.image_url && typeof p.image_url.url === 'string' ? p.image_url.url : null);
  if (!raw) return null;
  return { type: 'image_url', image_url: { url: raw } };
}

/** OpenAI tools -> 上游 tools：parameters 对象 -> JSON 字符串，并清掉上游不认的字段。 */
export function convertTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => {
    if (!t || t.type !== 'function' || !t.function) return t;
    const fn = { name: t.function.name, description: t.function.description };
    const p = t.function.parameters;
    if (p === undefined || p === null) {
      fn.parameters = JSON.stringify({ type: 'object', properties: {} });
    } else if (typeof p === 'string') {
      fn.parameters = p;
    } else {
      fn.parameters = JSON.stringify(p);
    }
    return { type: 'function', function: fn };
  });
}

/** OpenAI 历史消息里的 tool_calls（对象 function）-> 上游形状（function_call）。 */
export function toUpstreamToolCalls(openaiToolCalls) {
  if (!Array.isArray(openaiToolCalls)) return undefined;
  return openaiToolCalls.map((tc, i) => ({
    id: tc.id,
    index: tc.index ?? i,
    type: 'function',
    function_call: {
      name: tc.function?.name || '',
      arguments: tc.function?.arguments || '',
      partial_arguments: null,
      namespace: null,
    },
  }));
}

/**
 * OpenAI messages -> 上游 messages。
 * 图片部件收两种客户端形状：DSH 的 Responses 风格 {type:"input_image", image_url:"<dataURL>"}
 * 与标准 OpenAI 的 {type:"image_url", image_url:{url}}；统一转成上游那一种。
 */
export function convertMessages(openaiMsgs) {
  return (openaiMsgs || []).map((m) => {
    let parts;
    if (typeof m.content === 'string') {
      parts = [{ type: 'text', text: m.content }];
    } else if (Array.isArray(m.content)) {
      parts = [];
      for (const p of m.content) {
        if (!p) continue;
        if (p.type === 'text' && typeof p.text === 'string') {
          parts.push({ type: 'text', text: p.text });
        } else if (p.type === 'image_url' || p.type === 'input_image') {
          const img = toUpstreamImagePart(p);
          if (img) parts.push(img);
        }
      }
    } else {
      parts = [{ type: 'text', text: '' }];
    }
    // 空 part 数组会让上游判参数非法，兜一个空 text
    if (parts.length === 0) parts = [{ type: 'text', text: '' }];

    const out = { role: m.role === 'developer' ? 'system' : m.role, content: parts };
    // tool 结果消息必须保留 tool_call_id，否则上游报 "Unexpected tool_call_id" 4027
    if (out.role === 'tool' && typeof m.tool_call_id === 'string' && m.tool_call_id) {
      out.tool_call_id = m.tool_call_id;
    }
    if (m.tool_calls) {
      const up = toUpstreamToolCalls(m.tool_calls);
      if (up) out.tool_calls = up;
    }
    return out;
  });
}