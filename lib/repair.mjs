// lib/repair.mjs —— 工具调用序列修复（上游对历史序列的强校验做协议兼容）
//
// 背景：长会话运行中断后，客户端重发的历史里可能出现三种不合法的序列。上游按
// OpenAI 语义强校验，断头会直接 4027，而客户端侧闭源改不了，所以在网关做兼容：
//   1) assistant(tool_calls) 缺结果 -> 紧跟前补合成 tool 占位（带对应 tool_call_id）
//   2) 孤儿 tool 消息（前面没有未回应的 tool_calls）-> 剔除（带上也没法配对）
//   3) 无 id / id 对不上的 tool 消息 -> 按顺序认领 pending 里的 id
//
// ⚠️ 2026-10-14 更正：曾把 4027 归因成"断头/孤儿"。直连上游做了 8 组畸形对照
// （断头、孤儿、name 空、id 空、id 不匹配、无 id 字段、重复 id、结果数量不足），
// **全部不报错**，该归因缺少可复现证据。真正落盘过的那次 4027，历史里躺着的是
// **工具调用分片残骸**（见 lib/toolcalls.mjs）。本修复器保留仍有价值：它让序列
// 对上游严格合法，且是防御性的（成本极低），但不要再把它当 4027 的已证根因。

export const LOST_TOOL_RESULT_TEXT = '(tool result lost: previous run was interrupted)';

/**
 * 修复工具调用序列。
 * @param {Array} msgs 已转成上游形状的消息数组
 * @returns {Array} 修复后的新数组
 */
export function repairToolSequence(msgs) {
  const out = [];
  let pending = [];   // 已见 tool_calls 但还没等到结果的 id 队列
  let filled = 0;
  let dropped = 0;

  const fill = () => {
    while (pending.length > 0) {
      const id = pending.shift();
      const t = { role: 'tool', content: [{ type: 'text', text: LOST_TOOL_RESULT_TEXT }] };
      if (id) t.tool_call_id = id;
      out.push(t);
      filled++;
    }
  };

  for (const m of msgs) {
    if (m.role === 'tool') {
      const id = (typeof m.tool_call_id === 'string' && m.tool_call_id) ? m.tool_call_id : null;
      if (id && pending.includes(id)) {
        pending = pending.filter((x) => x !== id);
        out.push(m);
      } else if (pending.length > 0) {
        const claimed = pending.shift();
        out.push(claimed ? { ...m, tool_call_id: claimed } : m);
      } else {
        dropped++;   // 孤儿结果
      }
      continue;
    }
    // 任何非 tool 消息出现时还欠着结果 -> 先补占位，否则上游判断头
    fill();
    out.push(m);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      for (const tc of m.tool_calls) pending.push(tc && tc.id ? tc.id : null);
    }
  }
  fill();   // 收尾兜底
  return { messages: out, filled, dropped };
}