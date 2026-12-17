import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkQuota, recordUsage, computePeriod, loadConfig, normalizeConfig, isAutoSnapshotFresh, _quotaInternal } from "../lib/quota.mjs"

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "traecli-quota-"))
  try {
    return fn({
      dir,
      configPath: join(dir, "traecli-quota.json"),
      statePath: join(dir, "traecli-quota-state.json"),
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("quota accumulates usage.total_tokens and blocks once limit reached", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(configPath, JSON.stringify({ enabled: true, limitTokens: 1000, resetDay: 1, resetTime: "00:00", timezone: "Asia/Shanghai" }))
    const now = Date.parse("2026-12-10T04:00:00Z")
    let q = checkQuota(now, { configPath, statePath })
    assert.equal(q.allowed, true)
    assert.equal(q.usedTokens, 0)

    recordUsage({ prompt_tokens: 300, completion_tokens: 200, total_tokens: 500 }, now, { configPath, statePath })
    q = checkQuota(now, { configPath, statePath })
    assert.equal(q.allowed, true)
    assert.equal(q.usedTokens, 500)
    assert.equal(q.remaining, 500)

    recordUsage({ prompt_tokens: 300, completion_tokens: 300 }, now, { configPath, statePath })
    q = checkQuota(now, { configPath, statePath })
    assert.equal(q.usedTokens, 1100)
    assert.equal(q.allowed, false)
    assert.equal(q.remaining, 0)
  })
})

test("quota resets when crossing the monthly boundary", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(configPath, JSON.stringify({ enabled: true, limitTokens: 1000, resetDay: 1, resetTime: "00:00", timezone: "Asia/Shanghai" }))
    // 2026-12-31 23:59 +08 = 2026-12-31 15:59 UTC
    const before = Date.parse("2026-12-31T15:59:00Z")
    recordUsage({ total_tokens: 800 }, before, { configPath, statePath })
    let q = checkQuota(before, { configPath, statePath })
    assert.equal(q.usedTokens, 800)
    assert.equal(q.allowed, true)

    // 2027-01-01 00:00 +08 = 2026-12-31 16:00 UTC -> 新周期清零
    const after = Date.parse("2026-12-31T16:00:00Z")
    q = checkQuota(after, { configPath, statePath })
    assert.equal(q.usedTokens, 0)
    assert.equal(q.allowed, true)
    assert.equal(q.periodStart, "2026-12-31T16:00:00.000Z")
    assert.equal(q.state.history.length, 1)
    assert.equal(q.state.history[0].usedTokens, 800)
  })
})

test("custom resetDay and resetTime shift the period start", () => {
  const cfg = normalizeConfig({ resetDay: 15, resetTime: "08:30", timezone: "Asia/Shanghai" })
  // 1 月 15 日 08:29 +08 -> 还在 12 月 15 日 08:30 开始的周期
  const p1 = computePeriod(Date.parse("2026-01-15T00:29:00Z"), cfg)
  assert.equal(p1.periodStart, "2025-12-15T00:30:00.000Z")
  assert.equal(p1.periodEnd, "2026-01-15T00:30:00.000Z")
  // 1 月 15 日 08:30 +08 -> 新周期起点
  const p2 = computePeriod(Date.parse("2026-01-15T00:30:00Z"), cfg)
  assert.equal(p2.periodStart, "2026-01-15T00:30:00.000Z")
  assert.equal(p2.periodEnd, "2026-02-15T00:30:00.000Z")
})

test("resetDay 31 clamps to the last day of shorter months", () => {
  const cfg = normalizeConfig({ resetDay: 31, resetTime: "00:00", timezone: "UTC" })
  const p = computePeriod(Date.parse("2026-02-10T00:00:00Z"), cfg)
  assert.equal(p.periodStart, "2026-01-31T00:00:00.000Z")
  assert.equal(p.periodEnd, "2026-02-28T00:00:00.000Z")
  const leap = computePeriod(Date.parse("2028-03-10T00:00:00Z"), cfg)
  assert.equal(leap.periodStart, "2028-02-29T00:00:00.000Z")
  assert.equal(leap.periodEnd, "2028-03-31T00:00:00.000Z")
})

test("timezone affects the boundary; invalid timezone falls back to system zone", () => {
  const utc = normalizeConfig({ resetDay: 1, resetTime: "00:00", timezone: "UTC" })
  const cn = normalizeConfig({ resetDay: 1, resetTime: "00:00", timezone: "Asia/Shanghai" })
  const t = Date.parse("2026-12-31T18:00:00Z")
  assert.equal(computePeriod(t, utc).periodStart, "2026-12-01T00:00:00.000Z")
  assert.equal(computePeriod(t, cn).periodStart, "2026-12-31T16:00:00.000Z")
  const bad = normalizeConfig({ timezone: "Mars/Olympus" })
  assert.ok(bad.timezone && bad.timezone !== "Mars/Olympus")
})

test("per-account manual cap is isolated and overrides the global cap", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        limitTokens: 0,
        accounts: { "111": { limitTokens: 100 }, "222": { limitTokens: 500 } },
        resetDay: 1,
        resetTime: "00:00",
        timezone: "UTC",
      }),
    )
    const now = Date.parse("2026-12-10T00:00:00Z")
    recordUsage({ total_tokens: 150 }, now, { configPath, statePath, account: "111" })
    recordUsage({ total_tokens: 20 }, now, { configPath, statePath, account: "222" })
    let q = checkQuota(now, { configPath, statePath, account: "111" })
    assert.equal(q.source, "manual")
    assert.equal(q.usedTokens, 150)
    assert.equal(q.limitTokens, 100)
    assert.equal(q.allowed, false)
    q = checkQuota(now, { configPath, statePath, account: "222" })
    assert.equal(q.source, "manual")
    assert.equal(q.usedTokens, 20)
    assert.equal(q.limitTokens, 500)
    assert.equal(q.allowed, true)
    const state = JSON.parse(readFileSync(statePath, "utf8"))
    assert.deepEqual(Object.keys(state.accounts).sort(), ["111", "222"])
  })
})

test("without a manual cap the API auto limit applies, and a manual cap overrides it", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        limitTokens: 0,
        accounts: { "111": { limitTokens: 999 } },
        resetDay: 1,
        resetTime: "00:00",
        timezone: "UTC",
      }),
    )
    const now = Date.parse("2026-12-10T00:00:00Z")
    const autoLimit = { usedTokens: 90, limitTokens: 100, resetAt: "2026-12-31T16:00:00.000Z" }
    let q = checkQuota(now, { configPath, statePath, account: "222", autoLimit })
    assert.equal(q.source, "auto")
    assert.equal(q.allowed, true)
    assert.equal(q.usedTokens, 90)
    assert.equal(q.limitTokens, 100)
    assert.equal(q.resetAt, "2026-12-31T16:00:00.000Z")
    q = checkQuota(now, { configPath, statePath, account: "222", autoLimit: { ...autoLimit, usedTokens: 100 } })
    assert.equal(q.allowed, false)
    q = checkQuota(now, { configPath, statePath, account: "111", autoLimit: { ...autoLimit, usedTokens: 100 } })
    assert.equal(q.source, "manual")
    assert.equal(q.limitTokens, 999)
    assert.equal(q.allowed, true)
  })
})

test("manual cap uses API-reported used tokens (unlimited account) and falls back to local tally without API data", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(
      configPath,
      JSON.stringify({
        enabled: true,
        limitTokens: 0,
        accounts: { "999": { limitTokens: 500 } },
        resetDay: 1,
        resetTime: "00:00",
        timezone: "UTC",
      }),
    )
    const now = Date.parse("2026-12-10T00:00:00Z")
    recordUsage({ total_tokens: 30 }, now, { configPath, statePath, account: "999" })
    // 接口给已用 450（无限量账号 limitTokens=0），阈值 500 → 放行；接口给 500 → 拒绝
    let q = checkQuota(now, { configPath, statePath, account: "999", autoLimit: { usedTokens: 450, limitTokens: 0 } })
    assert.equal(q.source, "manual")
    assert.equal(q.usedTokens, 450)
    assert.equal(q.limitTokens, 500)
    assert.equal(q.allowed, true)
    q = checkQuota(now, { configPath, statePath, account: "999", autoLimit: { usedTokens: 500, limitTokens: 0 } })
    assert.equal(q.usedTokens, 500)
    assert.equal(q.allowed, false)
    // 接口没给（未登录/失败）→ 回退本地累计 30
    q = checkQuota(now, { configPath, statePath, account: "999" })
    assert.equal(q.usedTokens, 30)
    assert.equal(q.allowed, true)
  })
})

test("legacy single-account state file migrates into the accounts map", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(
      configPath,
      JSON.stringify({ enabled: true, limitTokens: 1000, resetDay: 1, resetTime: "00:00", timezone: "UTC" }),
    )
    const now = Date.parse("2026-12-10T00:00:00Z")
    writeFileSync(
      statePath,
      JSON.stringify({
        periodStart: "2026-12-01T00:00:00.000Z",
        periodEnd: "2027-01-01T00:00:00.000Z",
        usedTokens: 400,
        inputTokens: 300,
        outputTokens: 100,
        requests: 2,
        updatedAt: "2026-12-09T00:00:00.000Z",
        history: [],
      }),
    )
    let q = checkQuota(now, { configPath, statePath, account: "431012352" })
    assert.equal(q.usedTokens, 400)
    assert.equal(q.limitTokens, 1000)
    recordUsage({ total_tokens: 50 }, now, { configPath, statePath, account: "431012352" })
    const state = JSON.parse(readFileSync(statePath, "utf8"))
    assert.equal(state.accounts["431012352"].usedTokens, 450)
    assert.equal(state.periodStart, undefined)
  })
})

test("enabled=false keeps recording but never blocks", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(configPath, JSON.stringify({ enabled: false, limitTokens: 100, resetDay: 1, resetTime: "00:00", timezone: "UTC" }))
    const now = Date.parse("2026-12-10T00:00:00Z")
    recordUsage({ total_tokens: 500 }, now, { configPath, statePath })
    const q = checkQuota(now, { configPath, statePath })
    assert.equal(q.allowed, true)
    assert.equal(q.usedTokens, 500)
  })
})

test("moving resetDay later keeps current period usage instead of resetting", () => {
  withTmp(({ configPath, statePath }) => {
    // resetDay=21：周期 2026-11-20T16:00Z ~ 2026-12-20T16:00Z
    writeFileSync(configPath, JSON.stringify({ enabled: true, limitTokens: 1000, resetDay: 21, resetTime: "00:00", timezone: "Asia/Shanghai" }))
    const now = Date.parse("2026-12-10T00:00:00Z")
    recordUsage({ total_tokens: 800 }, now, { configPath, statePath })
    // 改成 resetDay=25：新周期起点 11-24T16:00Z 晚于旧记录起点，但旧周期尚未结束 → 不能清零
    writeFileSync(configPath, JSON.stringify({ enabled: true, limitTokens: 1000, resetDay: 25, resetTime: "00:00", timezone: "Asia/Shanghai" }))
    const q = checkQuota(now, { configPath, statePath })
    assert.equal(q.usedTokens, 800)
    assert.equal(q.allowed, true)
    assert.equal(q.periodStart, "2026-11-24T16:00:00.000Z")
  })
})

test("null API used tokens does not override local tally; manual mode follows API resetAt", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(configPath, JSON.stringify({ enabled: true, limitTokens: 500, resetDay: 1, resetTime: "00:00", timezone: "UTC" }))
    const now = Date.parse("2026-12-10T00:00:00Z")
    recordUsage({ total_tokens: 120 }, now, { configPath, statePath })
    const resetAt = "2026-12-31T16:00:00.000Z"
    const q = checkQuota(now, { configPath, statePath, autoLimit: { usedTokens: null, limitTokens: 0, resetAt } })
    assert.equal(q.source, "manual")
    assert.equal(q.usedTokens, 120)
    assert.equal(q.resetAt, resetAt)
  })
})

test("snapshot past resetAt is stale; missing or future resetAt is fresh", () => {
  const now = Date.parse("2026-12-17T00:00:00Z")
  assert.equal(isAutoSnapshotFresh({ resetAt: "2026-12-16T16:00:00.000Z" }, now), false)
  assert.equal(isAutoSnapshotFresh({ resetAt: "2026-12-20T16:00:00.000Z" }, now), true)
  assert.equal(isAutoSnapshotFresh({}, now), true)
  assert.equal(isAutoSnapshotFresh(null, now), false)
})

test("legacy state without periodEnd is preserved when resetDay moves", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(configPath, JSON.stringify({ enabled: true, limitTokens: 1000, resetDay: 25, resetTime: "00:00", timezone: "Asia/Shanghai" }))
    const now = Date.parse("2026-12-10T00:00:00Z")
    writeFileSync(statePath, JSON.stringify({ periodStart: "2026-11-20T16:00:00.000Z", usedTokens: 500, inputTokens: 1, outputTokens: 1, requests: 1 }))
    const q = checkQuota(now, { configPath, statePath })
    assert.equal(q.usedTokens, 500)
  })
})

test("loadConfig throws on broken config file instead of silently falling back", () => {
  withTmp(({ dir, configPath }) => {
    assert.equal(loadConfig(join(dir, "missing.json")).enabled, true)
    writeFileSync(configPath, "{ not json")
    assert.throws(() => loadConfig(configPath), (e) => e.code === "QUOTA_CONFIG_BROKEN")
    assert.throws(() => checkQuota(Date.now(), { configPath, statePath: join(dir, "s.json") }), (e) => e.code === "QUOTA_CONFIG_BROKEN")
  })
})

test("boolean account limit entries are ignored", () => {
  const cfg = normalizeConfig({ accounts: { "111": true, "222": "300" } })
  assert.equal(cfg.accounts["111"], undefined)
  assert.equal(cfg.accounts["222"].limitTokens, 300)
})

test("limitTokens=0 means unlimited and daysInMonth helper is correct", () => {
  withTmp(({ configPath, statePath }) => {
    writeFileSync(configPath, JSON.stringify({ enabled: true, limitTokens: 0, resetDay: 1, resetTime: "00:00", timezone: "UTC" }))
    const now = Date.parse("2026-12-10T00:00:00Z")
    recordUsage({ total_tokens: 999999 }, now, { configPath, statePath })
    const q = checkQuota(now, { configPath, statePath })
    assert.equal(q.allowed, true)
    assert.equal(q.limited, false)
    assert.equal(_quotaInternal.daysInMonth(2026, 2), 28)
    assert.equal(_quotaInternal.daysInMonth(2028, 2), 29)
    assert.equal(loadConfig(configPath).limitTokens, 0)
  })
})
