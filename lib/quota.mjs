// 每月 token 总量限额：配置+状态都在 ~/.config/magpie/ 下的 JSON 文件，用户可手工改。
// 口径：累计上游返回的 usage.total_tokens（缺失时用 prompt_tokens + completion_tokens）。
// enabled 只控制「是否拒绝超额请求」；用量无论 enabled 与否都照常记账，方便先观察再开限额。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const QUOTA_CONFIG_PATH =
  process.env.TRAECLI_QUOTA_CONFIG || join(homedir(), ".config", "magpie", "traecli-quota.json")
export const QUOTA_STATE_PATH =
  process.env.TRAECLI_QUOTA_STATE || join(homedir(), ".config", "magpie", "traecli-quota-state.json")

export const DEFAULT_CONFIG = {
  _readme:
    "traecli 每月 token 限额。limitTokens=全局人工上限(0=不人工指定，自动用企业接口取到的总额度)；accounts={账号ID:{limitTokens:正数}} 为单个账号人工指定上限，人工指定优先于接口；resetDay=每月重置日(1-31，当月无该日则取月末)；resetTime=重置时刻(HH:MM, 24小时制)；timezone=时区(如 Asia/Shanghai，留空用系统时区)；enabled=false 只记账不拒绝。",
  enabled: true,
  limitTokens: 0,
  accounts: {},
  resetDay: 1,
  resetTime: "00:00",
  timezone: "Asia/Shanghai",
}

const DEFAULT_HISTORY_MAX = 12

function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    return "UTC"
  }
}

// 用户配置了不存在的时区名时回退系统时区，避免每个请求都抛 RangeError
function safeTimeZone(tz) {
  const t = typeof tz === "string" ? tz.trim() : ""
  if (!t) return systemTimeZone()
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: t }).format(new Date(0))
    return t
  } catch {
    return systemTimeZone()
  }
}

// 按账号归一人工上限：只保留正数（0/非法视为未指定，走全局或接口自动）
function normalizeAccounts(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const [k, v] of Object.entries(src)) {
    const key = String(k).trim()
    if (!key) continue
    const entry = v && typeof v === "object" && !Array.isArray(v) ? v : { limitTokens: v }
    const rawLimit = entry.limitTokens
    const n = typeof rawLimit === "number" || typeof rawLimit === "string" ? Number(rawLimit) : NaN
    if (Number.isFinite(n) && n > 0) out[key] = { limitTokens: Math.floor(n) }
  }
  return out
}

// 校验并归一配置；非法值回退默认，避免改错一个字段就把限额弄失效或崩掉。
export function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const limit = Number(src.limitTokens)
  const day = Math.trunc(Number(src.resetDay))
  const timeRaw = typeof src.resetTime === "string" ? src.resetTime.trim() : ""
  const timeOk = /^([01]?\d|2[0-3]):([0-5]\d)$/.test(timeRaw)
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_CONFIG.enabled,
    limitTokens: Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : DEFAULT_CONFIG.limitTokens,
    accounts: normalizeAccounts(src.accounts),
    resetDay: Number.isFinite(day) && day >= 1 && day <= 31 ? day : DEFAULT_CONFIG.resetDay,
    resetTime: timeOk ? timeRaw : DEFAULT_CONFIG.resetTime,
    timezone: safeTimeZone(src.timezone),
  }
}

// 人工上限解析：账号条目优先，其次全局 limitTokens；没有返回 0（表示不人工指定）
export function manualLimitFor(cfg, account) {
  const accounts = cfg && cfg.accounts && typeof cfg.accounts === "object" ? cfg.accounts : {}
  const key = account == null ? "" : String(account).trim()
  const own = key && accounts[key] ? Number(accounts[key].limitTokens) : 0
  if (Number.isFinite(own) && own > 0) return Math.floor(own)
  const global = Number(cfg && cfg.limitTokens)
  return Number.isFinite(global) && global > 0 ? Math.floor(global) : 0
}

// 状态文件按账号分存：{ accounts: { [account]: state } }
function accountKey(account) {
  const k = account == null ? "" : String(account).trim()
  return k || "local-traecli"
}

// 取某账号的原始状态；兼容旧版顶层单账号格式（首次访问时归到当前账号）
function accountStateRaw(raw, account) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const accounts = raw.accounts && typeof raw.accounts === "object" && !Array.isArray(raw.accounts) ? raw.accounts : null
  if (accounts) return accounts[account] ?? null
  if (typeof raw.periodStart === "string") return raw
  return null
}

function writeAccountState(path, raw, account, state) {
  const accounts =
    raw && typeof raw === "object" && raw.accounts && typeof raw.accounts === "object" && !Array.isArray(raw.accounts)
      ? { ...raw.accounts }
      : {}
  accounts[account] = state
  writeState(path, { accounts })
}

export function ensureConfigFile(path = QUOTA_CONFIG_PATH) {
  if (existsSync(path)) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n")
  } catch (e) {
    console.warn(`[traecli] quota: cannot create config ${path}: ${e?.message ?? e}`)
  }
}

export function loadConfig(path = QUOTA_CONFIG_PATH) {
  // 文件不存在（首次运行）用默认配置；文件存在但解析失败必须抛错，
  // 不能静默回退默认把人工阈值抹掉（否则限额静默失效）
  if (!existsSync(path)) return normalizeConfig(null)
  try {
    return normalizeConfig(JSON.parse(readFileSync(path, "utf8")))
  } catch (e) {
    const err = new Error(`quota config unreadable (${path}): ${e?.message ?? e}`)
    err.code = "QUOTA_CONFIG_BROKEN"
    err.configPath = path
    throw err
  }
}

function parseResetTime(t) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(t || ""))
  if (!m) return [0, 0]
  return [Number(m[1]), Number(m[2])]
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

// 取某时刻在指定时区的墙上时间（年月日时分秒）
function tzParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  })
  const p = {}
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== "literal") p[part.type] = Number(part.value)
  }
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, second: p.second || 0 }
}

// 把某时区的墙上时间转成 UTC 毫秒：先猜一个 UTC，再用该猜测时刻的时区偏移修正，迭代到稳定（覆盖夏令时）。
function localToUtc(year, month, day, hour, minute, timeZone) {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let guess = target
  for (let i = 0; i < 4; i++) {
    const p = tzParts(guess, timeZone)
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0)
    const diff = seen - guess
    const next = target - diff
    if (next === guess) break
    guess = next
  }
  return guess
}

// 算出 now 所在的计费周期 [periodStart, periodEnd)，重置规则：每月 resetDay 的 resetTime（时区 timezone）。
export function computePeriod(nowMs, cfg) {
  const timeZone = cfg.timezone || systemTimeZone()
  const [hh, mm] = parseResetTime(cfg.resetTime)
  const day = Math.min(Math.max(1, Math.trunc(cfg.resetDay || 1)), 31)
  const now = tzParts(nowMs, timeZone)
  const boundary = (y, m) => localToUtc(y, m, Math.min(day, daysInMonth(y, m)), hh, mm, timeZone)
  let y = now.year
  let m = now.month
  let start = boundary(y, m)
  if (nowMs < start) {
    m -= 1
    if (m === 0) {
      m = 12
      y -= 1
    }
    start = boundary(y, m)
  }
  let ny = y
  let nm = m + 1
  if (nm === 13) {
    nm = 1
    ny += 1
  }
  const end = boundary(ny, nm)
  return {
    periodStart: new Date(start).toISOString(),
    periodEnd: new Date(end).toISOString(),
    timeZone,
    resetDay: day,
    resetTime: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`,
  }
}

function emptyState(period, nowMs) {
  return {
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    usedTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    requests: 0,
    updatedAt: new Date(nowMs).toISOString(),
    history: [],
  }
}

// 状态归一：跨周期清零并把上一周期用量压进 history；配置改动把周期起点往前挪时保留已用计数，不丢账。
export function normalizeState(raw, period, nowMs, { historyMax = DEFAULT_HISTORY_MAX } = {}) {
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)
  if (!raw || typeof raw !== "object" || typeof raw.periodStart !== "string") {
    return emptyState(period, nowMs)
  }
  const base = {
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    usedTokens: num(raw.usedTokens),
    inputTokens: num(raw.inputTokens),
    outputTokens: num(raw.outputTokens),
    requests: num(raw.requests),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(nowMs).toISOString(),
    history: Array.isArray(raw.history) ? raw.history.filter((x) => x && typeof x === "object") : [],
  }
  if (raw.periodStart === period.periodStart) return base
  // 旧记录的重置终点还没到（如把 resetDay 从 21 改到 25，新周期起点晚于旧起点）：
  // 这不是跨周期，保留已用计数，只把边界跟随新配置。
  // 旧记录缺/坏 periodEnd 时无法证明已跨周期，同样保守保留（否则会把当周期已用清零）
  const rawEndMs = typeof raw.periodEnd === "string" ? Date.parse(raw.periodEnd) : NaN
  if (!Number.isFinite(rawEndMs) || nowMs < rawEndMs) return base
  if (raw.periodStart < period.periodStart) {
    if (base.usedTokens > 0) {
      base.history.push({
        periodStart: raw.periodStart,
        periodEnd: raw.periodEnd || period.periodStart,
        usedTokens: base.usedTokens,
        inputTokens: base.inputTokens,
        outputTokens: base.outputTokens,
        requests: base.requests,
      })
    }
    return {
      ...emptyState(period, nowMs),
      history: base.history.slice(-historyMax),
    }
  }
  // raw.periodStart > 当前周期起点：用户把重置日/时间改早了，保留已用计数，边界跟随新配置
  return base
}

function readStateRaw(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (e) {
    console.warn(`[traecli] quota: state file unreadable (${path}): ${e?.message ?? e}; starting fresh`)
    return null
  }
}

function writeState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n")
    renameSync(tmp, path)
  } catch (e) {
    console.warn(`[traecli] quota: cannot write state ${path}: ${e?.message ?? e}`)
  }
}

// 请求前检查：返回是否放行及当前用量。
// 限额来源优先级：人工指定（该账号 → 全局 limitTokens）＞自动接口额度 autoLimit{usedTokens,limitTokens,resetAt}＞不限。
// 已用优先取接口给的 autoLimit.usedTokens（无限量账号接口也记录已用）；接口不可用时回退本地累计 state.usedTokens。
export function checkQuota(nowMs = Date.now(), opts = {}) {
  const configPath = opts.configPath || QUOTA_CONFIG_PATH
  const statePath = opts.statePath || QUOTA_STATE_PATH
  const account = accountKey(opts.account)
  // opts.config 是调用方已经合并过前台设置（plugins.json options）的配置，给了就不再从文件读
  const cfg = opts.config && typeof opts.config === "object" ? normalizeConfig(opts.config) : loadConfig(configPath)
  const period = computePeriod(nowMs, cfg)
  const raw = readStateRaw(statePath)
  const rawAccount = accountStateRaw(raw, account)
  const state = normalizeState(rawAccount, period, nowMs)
  if (rawAccount && rawAccount.periodStart !== state.periodStart) writeAccountState(statePath, raw, account, state)

  const manualOpt = Number(opts.manualLimit)
  const manual = Number.isFinite(manualOpt) && manualOpt > 0 ? Math.floor(manualOpt) : manualLimitFor(cfg, account)
  const auto = opts.autoLimit && typeof opts.autoLimit === "object" ? opts.autoLimit : null
  const autoLimit = auto ? Math.floor(Number(auto.limitTokens) || 0) : 0
  let source = "none"
  let usedTokens = state.usedTokens
  let limitTokens = 0
  let resetAt = period.periodEnd
  const autoUsedOk = (a) => !!a && typeof a.usedTokens === "number" && Number.isFinite(a.usedTokens) && a.usedTokens >= 0
  if (manual > 0) {
    source = "manual"
    limitTokens = manual
    if (autoUsedOk(auto)) usedTokens = auto.usedTokens
    // 已用来自企业接口时，重置时间也跟随企业（避免本地 resetDay 与企业结算周期错位）
    if (auto && typeof auto.resetAt === "string" && auto.resetAt) resetAt = auto.resetAt
  } else if (autoLimit > 0) {
    source = "auto"
    limitTokens = autoLimit
    if (autoUsedOk(auto)) usedTokens = auto.usedTokens
    if (auto && typeof auto.resetAt === "string" && auto.resetAt) resetAt = auto.resetAt
  }
  const limited = limitTokens > 0
  const remaining = limited ? Math.max(0, limitTokens - usedTokens) : Infinity
  const allowed = !cfg.enabled || !limited || usedTokens < limitTokens
  return {
    allowed,
    enabled: cfg.enabled,
    limited,
    source,
    account,
    usedTokens,
    limitTokens,
    remaining,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    resetAt,
    config: cfg,
    state,
  }
}

// 请求成功后记账：按上游 usage.total_tokens 累加到对应账号。
export function recordUsage(usage, nowMs = Date.now(), opts = {}) {
  const configPath = opts.configPath || QUOTA_CONFIG_PATH
  const statePath = opts.statePath || QUOTA_STATE_PATH
  const account = accountKey(opts.account)
  const cfg = opts.config && typeof opts.config === "object" ? normalizeConfig(opts.config) : loadConfig(configPath)
  const period = computePeriod(nowMs, cfg)
  const raw = readStateRaw(statePath)
  const state = normalizeState(accountStateRaw(raw, account), period, nowMs)
  const u = usage && typeof usage === "object" ? usage : {}
  const prompt = Number.isFinite(Number(u.prompt_tokens)) ? Number(u.prompt_tokens) : 0
  const completion = Number.isFinite(Number(u.completion_tokens)) ? Number(u.completion_tokens) : 0
  const totalRaw = Number.isFinite(Number(u.total_tokens)) ? Number(u.total_tokens) : 0
  const total = totalRaw > 0 ? totalRaw : prompt + completion
  state.usedTokens += total
  state.inputTokens += prompt
  state.outputTokens += completion
  state.requests += 1
  state.updatedAt = new Date(nowMs).toISOString()
  writeAccountState(statePath, raw, account, state)
  if (total > 0) {
    const limit = manualLimitFor(cfg, account)
    const pct = limit > 0 ? ((state.usedTokens / limit) * 100).toFixed(2) : "-"
    console.log(
      `[traecli] quota[${account}] used=${state.usedTokens}/${limit || "-"} (${pct}%) +${total} resetAt=${period.periodEnd}`,
    )
  }
  return { state, period, config: cfg, account }
}

// 企业接口快照是否仍可用：resetAt 已过说明那是上一周期的满额，不能拿来判新周期超限
export function isAutoSnapshotFresh(snap, nowMs = Date.now()) {
  if (!snap) return false
  if (!snap.resetAt) return true
  const t = Date.parse(snap.resetAt)
  return !Number.isFinite(t) || t > nowMs
}

export const _quotaInternal = { daysInMonth, tzParts, localToUtc }
