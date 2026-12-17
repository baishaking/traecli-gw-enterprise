// lib/toolcalls.mjs —— 上游 tool_call 分片的聚合（本网关最易错的一环）
//
// 【为什么单独成文件】这段逻辑出过一次真实故障：上游把长参数的工具调用切成多片，
// 且**从第 2 片起 id 是空字符串**。旧实现按 id 查重，空 id 查不到已有条目，于是每一片
// 都被当成"一次全新的工具调用"——一次 write_file 被裂成 15 个 tool_call，客户端逐个执行，
// 除第一个外全是"未知工具"。抽出来配单测，是为了让这类回归在跑测试时就被拦住。
//
// 【实测语义，2026-10-14 直连上游三组对照】分片是**纯增量、零重叠**：
//   - 各片 arguments 首尾相接即完整参数（用无内部重复的随机串验证：相邻片重叠恒为 0 字符）
//   - 因此聚合动作就是"顺序拼接"，绝不能做"重发去重"式判断
//   - 续片虽无 id，但**带 index**；并行调用时 index 递增（0,1,…），可据此归属
// 归属规则（按可信度排序）：
//   1) 片自带非空 id  -> 精确匹配已有条目；没匹配上就是新调用
//   2) 片 id 为空但带 index -> 归属到同 index 的条目（实测并行场景成立）
//   3) 两者都没有 -> 退化为"最近一个已开启的调用"（顺序续片）
import { randomUUID } from 'node:crypto';

export function newToolCallId() {
  return 'call_' + randomUUID().replace(/-/g, '').slice(0, 24);
}

/**
 * 把一片上游 tool_call 分片并入聚合列表。
 * @param {Array} aggList 已聚合的调用列表（原地修改）
 * @param {object} tc 上游分片：{ id, index, function_call|function: { name, arguments } }
 * @returns {object} 该分片归属的调用条目
 */
export function upsertToolCall(aggList, tc) {
  const fn = tc.function_call || tc.function || {};
  const name = fn.name || '';
  const args = fn.arguments || '';
  const hasId = typeof tc.id === 'string' && tc.id.length > 0;

  let entry = null;
  if (hasId) {
    // 规则 1：带 id 的片按 id 精确匹配；匹配不到就是一次新调用（实测新调用的首片带 id）
    entry = aggList.find((e) => e.id === tc.id) || null;
  } else if (tc.index !== undefined && tc.index !== null) {
    // 规则 2：空 id 的续片按 index 归属（实测并行时续片带 index）。
    // 注意：带 index 但找不到同 index 条目时**必须新建**，不能退化成"挂到最后一个"——
    // 否则"空 id 的新调用首片"会被误并进前一个调用（并行交错时参数会串线）。
    for (let i = aggList.length - 1; i >= 0; i--) {
      if (aggList[i].index === tc.index) { entry = aggList[i]; break; }
    }
  } else {
    // 规则 3：连 index 都没有，只能当作顺序续片，挂到最近一个已开启的调用
    if (aggList.length > 0) entry = aggList[aggList.length - 1];
  }

  if (!entry) {
    entry = {
      index: tc.index ?? aggList.length,
      id: hasId ? tc.id : newToolCallId(),
      type: 'function',
      function: { name, arguments: args },
    };
    aggList.push(entry);
    return entry;
  }

  // 续片常不带 name，只在本地为空时补
  if (!entry.function.name && name) entry.function.name = name;
  // 纯增量语义：恒拼接。唯一例外是整段完全相同（防御上游潜在的全量重发），
  // 此时跳过，避免把同一段参数叠两遍。
  if (args && args !== entry.function.arguments) {
    entry.function.arguments += args;
  }
  return entry;
}

/** 去掉内部记账字段（如流式用的 _sentArgs），避免泄漏进客户端响应。 */
export function toolCallForClient(entry) {
  const out = {
    index: entry.index,
    id: entry.id,
    type: 'function',
    function: { name: entry.function.name, arguments: entry.function.arguments },
  };
  return out;
}

/** 汇总信息：只返回分片聚合的统计，便于日志与断言。 */
export function summarize(aggList) {
  return {
    calls: aggList.length,
    totalArgs: aggList.reduce((n, e) => n + (e.function.arguments || '').length, 0),
    unnamed: aggList.filter((e) => !e.function.name).length,
  };
}

/**
 * 找出"聚合结束时 name 仍为空"的条目（防御性新增，2026-10-17）。
 *
 * 【为什么只报告、不改变交付内容】首片不带 name 时，upsertToolCall 会给它自编一个
 * id，于是**网关自编过 id 的无名残骸**在快照里是真实存在过的（审查在落盘快照里
 * 查到了这种条目）。但它**没有被确证**就是那次 4027 的直接原因，而且"把无名条目
 * 从响应里剔掉"会改变客户端原本能拿到的东西 —— 属于改协议行为的动作。
 * 因此这里只提供"让它可见"的能力（日志 + 统计），是否要改成"不作为可执行调用
 * 交付"，留给 lead 决策（见报告 §需要 lead 决策）。
 *
 * 判据只用 entry.function.name，不引用别的字段：name 为空是唯一事实，
 * 不去猜"它是不是残骸"。
 */
export function findUnnamedToolCalls(aggList) {
  return (aggList || []).filter((e) => e && e.function && !e.function.name);
}