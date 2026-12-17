// lib/upstream.mjs —— 与 Trae 上游通信：请求头、SSE 解析、超时、重试
//
// 协议要点（全部实测）：
//  - 端点 POST https://console.enterprise.trae.cn/api/ide/v2/llm_raw_chat
//  - 必需头仅 5 个（头二分实验定位）：
//      authorization: "Cloud-IDE-JWT <Token>"（缺 -> 认证失败）
//      content-type: application/json
//      x-ide-function: chat（缺 -> SSE error 4001 param invalid）
//      x-app-id: <见 APP_ID>（缺 -> 2001 entitlement check failed）
//      x-ide-version-code: <见 VERSION_CODE>（缺 -> 4120）
//  - SSE 事件序：metadata -> timing_cost -> output* -> token_usage -> done
//    错误走 HTTP 200 + event:error（code 4001/1001/2001/4120/4027）
//  - token_usage 的真实字段名就是 prompt_tokens/completion_tokens/total_tokens，
//    另有 reasoning_tokens / cache_read_input_tokens（实测 2026-10-14），不要写成别的名字
//    （写成别的名字会静默产出 0：接口 200、字段齐全、数字恒为 0）
//
// 安全红线：令牌只从调用方传入，本文件不落任何凭据；日志永不打印令牌。

// 上游主机：默认线上地址；TRAE_GW_UPSTREAM_HOST 仅供自测（把网关指向本机假上游），
// 不设该变量时行为与原先完全一致，线上不会受影响。
// 为什么需要它：C1/C2 的验证必须端到端打"只回响应头、body 永不结束"的假上游，
// 而真实上游不可能配合制造这种挂起。
export const UPSTREAM_HOST = process.env.TRAE_GW_UPSTREAM_HOST || 'https://console.enterprise.trae.cn';
export const CHAT_PATH = '/api/ide/v2/llm_raw_chat';
export const APP_ID = '7b3f9dc2-8a4e-5c6d-2f1b-9e4a3c5b7df0';
// 目录和对话必须使用同一客户端版本；新版 Qwen4-Max 等模型在旧版本下会报参数无效。
export const VERSION_CODE = '20260908';

// 上游偶发 5xx/网络抖动，值得重试；4xx 与认证失败重试无意义
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function buildHeaders(token) {
  return {
    'authorization': `Cloud-IDE-JWT ${token}`,
    'content-type': 'application/json',
    'x-ide-function': 'chat',
    'x-app-id': APP_ID,
    'x-ide-version-code': VERSION_CODE,
    'user-agent': 'dsh-trae-gateway/0.2',
    'accept': 'text/event-stream',
  };
}

/**
 * 发起上游请求，带超时与重试。
 *
 * 为什么必须带超时：网关原先的 fetch 没有任何超时。上游若挂起（网络黑洞、对端不回包），
 * 连接会一直占着，客户端与网关两侧都悬在半空，且没有兜底。故默认给到 300s 的上限，
 * 既能覆盖长推理，又能最终解脱（线上实测整段 max=94.4s、p99=57.5s，见主要文件处统计）。
 * 注意：这里只管"发起到拿到响应头"；响应体阶段的时限见 pumpUpstreamSSE。
 *
 * 重试只针对"肯定没开始产出"的情形（连接失败、可重试状态码）。一旦 SSE 已经开始
 * 吐内容就不能重试了——重试会让客户端收到两遍输出。
 *
 * 【多上游参数（2026-11-19 增）】host/path/headers 三个可选参数默认取 Trae 的值，
 * 不传时行为与改动前逐字节一致；传了就打别的上游（擎天中台走这条）。为什么不复制一份
 * 重试/超时/看门狗逻辑：那段代码里每一个分支都是踩出来的（见上面 102~113 行的注释），
 * 复制一份等于把已经修好的坑再挖一遍。
 *
 * @returns {Promise<{ok: boolean, status?: number, res?: Response, error?: string, attempts: number, retriedHttp?: string}>}
 */
export async function callUpstream({ token, payload, timeoutMs, maxAttempts = 3, sleep = defaultSleep, outerSignal = null, host = UPSTREAM_HOST, path = CHAT_PATH, headers = null }) {
  let lastError = '';
  let lastHttp = '';
  const outerAborted = () => !!outerSignal && outerSignal.aborted;
  // 引擎级看门狗状态：由 pumpUpstreamSSE 在"响应体读到一半卡住"时写入。
  // 为什么要有它：只看 ac.signal.aborted 会漏掉一种情况——上游在响应体阶段挂起，
  // 而取消未必被传递成 abort（推断，本次未单独实测；调用方不押注于此，
  // 见 dsh-trae-gateway.mjs 里与 reader.cancel() 的比赛）。
  const engine = { watchdogTimedOut: null };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    engine.watchdogTimedOut = null;
    const ac = new AbortController();
    // 发起到"拿到响应头"这一段仍按总时长兜底；abort reason 与看门狗一致，
    // 保证两条路径在日志里是同一句话。
    const timer = setTimeout(() => ac.abort(new Error('upstream timeout')), timeoutMs);
    // 让调用方（客户端断开时）能主动取消上游
    const onOuterAbort = () => ac.abort(new Error('client disconnected'));
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    // 重试/失败路径用：定时器与监听器一起收掉（这次尝试已经没有 body 要读了）
    const cleanup = () => {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    };
    // 拿到响应头后、交给调用方继续读 body 的路径用：只解绑跨请求的东西，
    // 定时器保留（见下面 return 处的说明）
    const cleanupBodyScope = () => {
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    };
    try {
      const res = await fetch(host + path, {
        method: 'POST',
        // headers 为 null 时走 Trae 的 5 个必需头；擎天只要 Bearer，故由调用方整份传入
        headers: headers || buildHeaders(token),
        body: payload,
        signal: ac.signal,
      });
      if (RETRYABLE_STATUS.has(res.status) && attempt < maxAttempts) {
        lastHttp = `HTTP ${res.status}`;
        try { await res.text(); } catch { /* 丢弃 body */ }
        cleanup();
        await sleep(backoffMs(attempt));
        continue;
      }
      // 【为什么这里必须留着定时器】原实现在这一行就 cleanup()，于是"超时"只管到
      // 响应头：body 读到一半挂住时没有任何时限（实测有一次 608s 才结束，超时值 300s）。
      // 现在改成：跨请求的 signal/监听器仍然解绑（cleanupBodyScope），但 ac.signal 的
      // 定时器**继续活着**，并且把它交给调用方——调用方读完 body 后必须调用
      // dispose()，那时才真正 clearTimeout。
      cleanupBodyScope();
      const dispose = () => {
        clearTimeout(timer);
        // 顺带把 watchdog 的"闸"放回：dispose 之后 pumpUpstreamSSE 里的自建定时器
        // 不再置位 watchdogTimedOut（防串到下一个请求）
        engine.watchdogTimedOut = null;
      };
      return {
        ok: res.status === 200, status: res.status, res, attempts: attempt,
        retriedHttp: lastHttp || undefined, engine, dispose,
      };
    } catch (e) {
      // 取消（客户端断开）不重试：重试等于替已走的客户端继续花钱
      if (outerAborted()) {
        cleanup();
        return { ok: false, error: 'client disconnected', attempts: attempt };
      }
      lastError = e && e.message ? e.message : String(e);
      cleanup();
      if (attempt < maxAttempts) {
        await sleep(backoffMs(attempt));
        continue;
      }
      return { ok: false, error: lastError, attempts: attempt, retriedHttp: lastHttp || undefined };
    }
  }
  return { ok: false, error: lastError || 'exhausted retries', attempts: maxAttempts };
}

function backoffMs(attempt) {
  // 200ms, 400ms, 800ms... 抖动一下避免同时重试
  return Math.min(2000, 200 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 100);
}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 逐块解析上游 SSE：按空行切事件，回调 (eventName, dataObj)。
 * 返回 false 表示调用方的 onEvent 要求中止（例如客户端已断开）。
 *
 * 【响应体阶段的时限】以前本函数对 body 阶段没有任何时限，只靠 callUpstream 的
 * 定时器，而那个定时器在拿到响应头时就被清掉了 —— body 卡住等于永久挂起。
 * 现在这里挂一个"空闲看门狗"：**每收到一块数据只是重新计时，不是取消看门狗**，
 * 所以"首块之后再也不来数据"同样会被发现；而长时间持续推理不会被误杀——只要数据在
 * 流动，每次到达都会重置计时。线上实测（gateway-out.log 全量 3835 条，2026-10-17 只读）：
 * 整段 p99=57.5s / max=94.4s，首块最长 45.5s，即实测最长"无数据间隔"不超过 45.5s，
 * 远小于默认 120s（默认值本身是工程余量取值，依据写在 dsh-trae-gateway.mjs 处）。
 *
 * 看门狗**只置位、不代替调用方中止连接**：由调用方决定怎么收场（网关的做法是把
 * reader.cancel() 与超时比赛，见 dsh-trae-gateway.mjs）。这样职责边界清楚：
 * 本文件负责"发现卡住"，调用方负责"把死连接掐掉并归还槽位"。
 *
 * @param {ReadableStreamDefaultReader} reader 上游响应体 reader
 * @param {(ev: string, obj: any) => any} onEvent 事件回调；返回 false 要求中止
 * @param {{idleTimeoutMs?: number, engine?: object|null}} [opts]
 *   idleTimeoutMs <= 0 表示不启用看门狗（保持旧行为）；engine 是置位容器
 *   （callUpstream 返回的同名对象），供调用方读取 watchdogTimedOut。
 */
export async function pumpUpstreamSSE(reader, onEvent, opts = {}) {
  const idleTimeoutMs = opts.idleTimeoutMs === undefined ? 120000 : Number(opts.idleTimeoutMs);
  const flag = opts.engine || { watchdogTimedOut: null };
  flag.watchdogTimedOut = null;
  const dec = new TextDecoder();
  let buf = '';
  let watchdog = null;
  // 每次收到数据才重新计时；catch 里不能再"续命"，否则卡死永远发现不了
  const armWatchdog = () => {
    if (!(idleTimeoutMs > 0)) return;
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(
      () => { flag.watchdogTimedOut = new Error(`upstream body idle timeout (>${idleTimeoutMs}ms)`); },
      idleTimeoutMs,
    );
    // 别让看门狗拖住进程退出（它只是"报时"，不是工作本身）
    if (typeof watchdog.unref === 'function') watchdog.unref();
  };
  // 解析一个 SSE 事件块并派发给调用方；返回 false 表示调用方要求中止
  const dispatch = async (raw) => {
    let ev = 'message';
    const dataLines = [];
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return true;
    const text = dataLines.join('\n');
    let obj = null;
    try { obj = JSON.parse(text); } catch { obj = { raw: text }; }
    // 【为什么允许 onEvent 返回 Promise】调用方在"客户端读得慢"时需要停下来等 drain
    // （背压）：`res.write()` 返回 false 表示内核发送缓冲已满，此刻若继续读上游，
    // 数据就全堆在本进程内存里（实测：客户端完全不读时内存从 37MB 涨到 1202MB）。
    // 所以这里 await 回调，让"写出到客户端的快慢"反向压制"读上游的快慢"。
    // 等客户端消费期间暂停空闲看门狗（超时只衡量"等上游数据"的时间）。
    clearTimeout(watchdog);
    watchdog = null;
    const verdict = await onEvent(ev, obj);
    if (verdict === false) return false;
    armWatchdog();
    return true;
  };
  try {
    armWatchdog();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // 收到数据就重新计时：既能发现"首块之后再也不来"，又不会误杀持续输出的长推理
      armWatchdog();
      // 兼容 CRLF（上游现用 LF，代理/网关可能改写）；跨 chunk 的 \r\n 在拼接后归一
      buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, '\n');
      for (;;) {
        const idx = buf.indexOf('\n\n');
        if (idx < 0) break;
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!(await dispatch(raw))) {
          try { await reader.cancel(); } catch { /* 已关闭 */ }
          return;
        }
      }
    }
    // 流结束：flush 解码器尾部 + 处理最后一个没有空行收尾的事件（可能是 token_usage/done）
    buf = (buf + dec.decode()).replace(/\r\n/g, '\n').trimEnd();
    if (buf && !(await dispatch(buf))) {
      try { await reader.cancel(); } catch { /* 已关闭 */ }
    }
  } finally {
    // 无论正常结束、抛错还是调用方 onEvent 要求中止，都要把看门狗收掉
    if (watchdog) clearTimeout(watchdog);
  }
}

/** 把上游 token_usage 事件归一成 OpenAI usage 形状（字段名实测，别改）。 */
export function normalizeUsage(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return {
    prompt_tokens: obj.prompt_tokens || 0,
    completion_tokens: obj.completion_tokens || 0,
    total_tokens: obj.total_tokens || 0,
    // 下面两项是上游独有、OpenAI 标准里没有的，放进 details 而不是顶层，避免污染协议
    ...(obj.reasoning_tokens ? { completion_tokens_details: { reasoning_tokens: obj.reasoning_tokens } } : {}),
    ...(obj.cache_read_input_tokens ? { prompt_tokens_details: { cached_tokens: obj.cache_read_input_tokens } } : {}),
  };
}

/** 上游错误码 -> 给人看的中文说明（排障用；README 的错误码表与此同源）。 */
export const ERROR_HINTS = {
  4001: '参数无效：通常是请求头 x-ide-function 缺失，或载荷形状不符',
  2001: '权限校验失败：x-app-id 缺失，或账号无该模型权限',
  4120: '版本不被接受：x-ide-version-code 缺失或过期',
  // 2026-10-17 更正：旧文案写"工具调用序列非法：历史里出现分片残骸/断头序列"，
  // 把"断头/孤儿"当成了已证根因。直连上游 8 组畸形对照（断头、孤儿、name 空、id 空、
  // id 不匹配、无 id 字段、重复 id、结果数量不足）全部不报错，该归因缺少可复现证据
  // （同 README §8 与 lib/repair.mjs 的更正）。这条文案会打印进日志**并作为错误信息
  // 返回给用户**，所以必须写成"原因未确证"，不能写成断言。
  4027: '上游接口错误 4027：原因未确证（缺少可复现证据），已知可能与工具调用分片聚合有关（见 lib/toolcalls.mjs）；序列修复器（lib/repair.mjs）是防御性的，不是已证根因',
  // 【2026-11-19 实测确认】不是猜的：官方 CLI（traecli exec）在同一次故障里给出完整原文
  //   "Trae chat error: invalid request: Model usage has reached personal quota limit.
  //    Please check usage or contact administrator. code=4222"
  // 即 4222 = 该账号的模型额度已用尽。这条直接决定了账号池的分流策略：
  // 它必须归入"账号级、长冷却"的错误，而不是当作偶发抖动几秒后重试。
  4222: '账号额度已用尽（上游原文：Model usage has reached personal quota limit）：该账号要等额度重置或被提额，换模型无效，只能换账号',
  1001: '上游通用错误',
};