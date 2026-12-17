import test from "node:test"
import assert from "node:assert/strict"
import DefaultPlugin, { _internal } from "../index.mjs"

test("tokensCn formats with Chinese units like the console", () => {
  assert.equal(_internal.tokensCn(50000000), "5000万")
  assert.equal(_internal.tokensCn(50063384), "5006.34万")
  assert.equal(_internal.tokensCn(99165944), "9916.59万")
  assert.equal(_internal.tokensCn(1000000000), "10亿")
  assert.equal(_internal.tokensCn(184156), "18.42万")
  assert.equal(_internal.tokensCn(9999), "9,999")
})

test("enterpriseWindows builds base and overage windows from console responses", () => {
  const windows = _internal.enterpriseWindows({
    quota: { user_model_quota: { seat_pool_token_quota: 5000, paygo_token_quota: 100000 } },
    core: {
      Data: {
        TokenUsage: { ChatUsageTokens: 50063384, ChatUsageQuota: 50000000 },
        ResetTime: 1797782400000,
      },
    },
    usage: {
      user_usage_list: [
        { has_in_seat: false, in_seat_detail: null, model_usage_detail_list: [{ total_token_usage: 97000000 }, { total_token_usage: 2165944 }] },
      ],
    },
  })
  assert.equal(windows.length, 2)
  assert.equal(windows[0].name, "基础用量")
  assert.equal(windows[0].display, "5006.34万 / 5000万")
  assert.equal(windows[0].amount, 50063384)
  assert.equal(windows[0].limit, 50000000)
  assert.equal(windows[0].resetsAt, new Date(1797782400000).toISOString())
  assert.equal(windows[0].used, 100)
  assert.equal(windows[1].name, "超额用量")
  assert.equal(windows[1].display, "9916.59万 / 10亿")
  assert.equal(windows[1].amount, 99165944)
  assert.equal(windows[1].limit, 1000000000)
})

test("enterpriseTotals keeps used tokens even when limits are zero (unlimited account)", () => {
  const totals = _internal.enterpriseTotals({
    quota: { user_model_quota: { seat_pool_token_quota: 0, paygo_token_quota: 0 } },
    core: { Data: { TokenUsage: { ChatUsageTokens: 1234, ChatUsageQuota: 0 }, ResetTime: 1797782400000 } },
    usage: {
      user_usage_list: [{ model_usage_detail_list: [{ total_token_usage: 500 }, { total_token_usage: 77 }] }],
    },
  })
  assert.equal(totals.usedTokens, 1811)
  assert.equal(totals.limitTokens, 0)
  assert.equal(totals.resetAt, new Date(1797782400000).toISOString())
})

test("paygo unlimited (9999999999) makes overage window and total unlimited", () => {
  const raw = {
    quota: { user_model_quota: { seat_pool_token_quota: 5000, paygo_token_quota: 9999999999 } },
    core: { Data: { TokenUsage: { ChatUsageTokens: 60000000, ChatUsageQuota: 50000000 }, ResetTime: 1797782400000 } },
    usage: { user_usage_list: [{ model_usage_detail_list: [{ total_token_usage: 12345 }] }] },
  }
  const windows = _internal.enterpriseWindows(raw)
  assert.equal(windows.length, 2)
  assert.equal(windows[0].display, "6000万 / 5000万")
  assert.equal(windows[1].name, "超额用量")
  assert.equal(windows[1].display, "1.23万 / 不限")
  assert.equal(windows[1].used, null)
  assert.equal(windows[1].amount, 12345)
  assert.equal(windows[1].unlimited, true)
  assert.equal(windows[0].unlimited, undefined)
  const totals = _internal.enterpriseTotals(raw)
  assert.equal(totals.usedTokens, 60012345)
  assert.equal(totals.limitTokens, 0)
})

test("negative paygo quota is also treated as unlimited", () => {
  const raw = {
    quota: { user_model_quota: { seat_pool_token_quota: 5000, paygo_token_quota: -1 } },
    core: { Data: { TokenUsage: { ChatUsageTokens: 60000000, ChatUsageQuota: 50000000 } } },
    usage: { user_usage_list: [] },
  }
  const windows = _internal.enterpriseWindows(raw)
  assert.equal(windows[1].display, "0 / 不限")
  assert.equal(_internal.enterpriseTotals(raw).limitTokens, 0)
})

test("seat_pool_token_quota unlimited makes the base window unlimited", () => {
  const raw = {
    quota: { user_model_quota: { seat_pool_token_quota: 9999999999, paygo_token_quota: 0 } },
    core: { Data: { TokenUsage: { ChatUsageTokens: 12345, ChatUsageQuota: 0 } } },
    usage: { user_usage_list: [] },
  }
  const windows = _internal.enterpriseWindows(raw)
  assert.equal(windows.length, 1)
  assert.equal(windows[0].name, "基础用量")
  assert.equal(windows[0].display, "1.23万 / 不限")
  assert.equal(windows[0].used, null)
  assert.equal(windows[0].unlimited, true)
  assert.equal(_internal.enterpriseTotals(raw).limitTokens, 0)
})

test("enterpriseBase only allows the official https console host", () => {
  assert.equal(_internal.enterpriseBase(undefined), "https://console.enterprise.trae.cn")
  assert.equal(_internal.enterpriseBase("https://console.enterprise.trae.cn"), "https://console.enterprise.trae.cn")
  assert.equal(_internal.enterpriseBase("https://console.enterprise.trae.cn/"), "https://console.enterprise.trae.cn")
  assert.equal(_internal.enterpriseBase("https://evil.example.com"), "https://console.enterprise.trae.cn")
  assert.equal(_internal.enterpriseBase("http://console.enterprise.trae.cn"), "https://console.enterprise.trae.cn")
  assert.equal(_internal.enterpriseBase("https://console.enterprise.trae.cn:444"), "https://console.enterprise.trae.cn")
  assert.equal(_internal.enterpriseBase("https://user@console.enterprise.trae.cn"), "https://console.enterprise.trae.cn")
})

test("enterpriseWindows skips overage window when paygo quota is zero", () => {
  const windows = _internal.enterpriseWindows({
    quota: { user_model_quota: { seat_pool_token_quota: 5000, paygo_token_quota: 0 } },
    core: { Data: { TokenUsage: { ChatUsageTokens: 100, ChatUsageQuota: 50000000 }, ResetTime: 1797782400000 } },
    usage: { user_usage_list: [] },
  })
  assert.equal(windows.length, 1)
  assert.equal(windows[0].name, "基础用量")
})

test("usageSlotError rejects a slot account that differs from the local CLI sign-in", () => {
  assert.equal(_internal.usageSlotError({ accountId: "430988288" }, "430988288"), "")
  assert.equal(_internal.usageSlotError({ accountId: "430988288" }, ""), "")
  assert.equal(_internal.usageSlotError({}, "430988288"), "")
  assert.match(_internal.usageSlotError({ accountId: "431012352" }, "430988288"), /431012352/)
})

test("quotaWindowFor formats the manual limit window in Chinese units", () => {
  const w = _internal.quotaWindowFor(
    { limited: true, usedTokens: 177917984, limitTokens: 1000000000, resetAt: "2026-12-20T16:00:00.000Z" },
    "人工限额",
  )
  assert.equal(w.name, "人工限额")
  assert.equal(w.display, "1.78亿 / 10亿")
  assert.equal(w.amount, 177917984)
  assert.equal(w.limit, 1000000000)
  assert.ok(Math.abs(w.used - 17.79) < 0.1)
  assert.equal(w.resetsAt, "2026-12-20T16:00:00.000Z")
})

test("resolveCredentials uses the slot's own token for browser sign-ins", () => {
  const creds = _internal.resolveCredentials({
    type: "oauth", source: "traecli", access: "slot-token", refresh: "slot-refresh",
    expires: Date.now() + 3600_000, accountId: "430988288", uid: "430988288",
  })
  assert.equal(creds.source, "slot")
  assert.equal(creds.token, "slot-token")
  assert.equal(creds.account, "430988288")
  assert.equal(creds.userId, "430988288")
  assert.equal(creds.expired, false)
})

test("resolveCredentials marks an expired browser token expired", () => {
  const creds = _internal.resolveCredentials({
    type: "oauth", source: "traecli", access: "slot-token", refresh: "slot-refresh",
    expires: Date.now() - 1000, accountId: "u1", uid: "u1",
  })
  assert.equal(creds.expired, true)
})

test("resolveCredentials keeps CLI-reused slots on the local CLI file and rejects a mismatched one", () => {
  const cliSlot = _internal.resolveCredentials({ type: "oauth", source: "traecli", access: "", refresh: "local-traecli" })
  assert.equal(cliSlot.source, "cli")
  assert.equal(cliSlot.error, undefined)
  const other = _internal.resolveCredentials({ type: "oauth", source: "traecli", access: "", refresh: "local-traecli", accountId: "431012352" })
  assert.match(other.error, /431012352/)
})

test("toBrowserAuth maps a callback result into a per-slot magpie sign-in", () => {
  const a = _internal.toBrowserAuth({ token: "t", refresh: "r", expires: 1234567890, uid: "430988288", name: "zjh", clientId: "c", deviceId: "d", machineId: "m", devicePublicKey: "pub", devicePrivateKey: "priv", authHost: "https://api.trae.cn" })
  assert.equal(a.type, "success")
  assert.equal(a.source, "traecli")
  assert.equal(a.access, "t")
  assert.equal(a.refresh, "r")
  assert.equal(a.expires, 1234567890)
  assert.equal(a.accountId, "zjh")
  assert.equal(a.uid, "430988288")
  assert.equal(a.devicePrivateKey, "priv")
})

test("signedInFromCallback parses userJwt and userInfo from the console callback", async () => {
  const jwt = JSON.stringify({ Token: "jwt-token", RefreshToken: "rt", TokenExpireAt: 1893456000, ClientID: "ono9krqynydwx5" })
  const info = JSON.stringify({ UserID: "431012352", ScreenName: "zjh" })
  const q = new URLSearchParams({ userJwt: jwt, userInfo: info, host: "console.enterprise.trae.cn" })
  const s = await _internal.signedInFromCallback(q, { deviceId: "123456789012345", machineId: "m", devicePublicKey: "pub", devicePrivateKey: "priv" })
  assert.equal(s.token, "jwt-token")
  assert.equal(s.refresh, "rt")
  assert.equal(s.expires, 1893456000000)
  assert.equal(s.uid, "431012352")
  assert.equal(s.name, "zjh")
  assert.equal(s.clientId, "ono9krqynydwx5")
  assert.equal(s.authHost, "https://console.enterprise.trae.cn")
  assert.equal(s.deviceId, "123456789012345")
})

test("signedInFromCallback rejects a callback with no token material", async () => {
  await assert.rejects(() => _internal.signedInFromCallback(new URLSearchParams({}), {}), /no token/)
})

test("buildAuthorizeUrl points at the enterprise console with the IDE client and SaaS login", () => {
  const u = new URL(_internal.buildAuthorizeUrl("123456789012345", "m", "http://127.0.0.1:4567/authorize", "trace-1"))
  assert.equal(u.origin + u.pathname, "https://console.enterprise.trae.cn/authorization")
  assert.equal(u.searchParams.get("client_id"), "ono9krqynydwx5")
  assert.equal(u.searchParams.get("hide_saas_login"), "false")
  assert.equal(u.searchParams.get("auth_callback_url"), "http://127.0.0.1:4567/authorize")
  assert.equal(u.searchParams.get("auth_type"), "local")
})

test("safeAuthHost only accepts Trae's own https hosts", () => {
  assert.equal(_internal.safeAuthHost("console.enterprise.trae.cn"), "")
  assert.equal(_internal.safeAuthHost("https://evil.example.com"), "")
  assert.equal(_internal.safeAuthHost("http://console.enterprise.trae.cn"), "")
  assert.equal(_internal.safeAuthHost("https://console.enterprise.trae.cn"), "https://console.enterprise.trae.cn")
  assert.equal(_internal.safeAuthHost("https://api.trae.cn"), "https://api.trae.cn")
})

test("auth.refresh leaves CLI-reused slots to the local CLI and exposes the browser method", async () => {
  const plugin = DefaultPlugin.server()
  assert.equal(await plugin.auth.refresh({ type: "oauth", source: "traecli", access: "", refresh: "local-traecli" }), undefined)
  const methods = plugin.auth.methods.map((m) => m.label)
  assert.ok(methods.includes("TRAE Enterprise account (browser)"))
})

test("exchangeOAuthToken renews from an ExchangeToken answer", async () => {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ Result: { Token: "new-token", RefreshToken: "new-rt", TokenExpireAt: 1893456000, UserInfo: JSON.stringify({ UserID: "42", ScreenName: "zjh" }) } }), { status: 200 })
  }
  try {
    const got = await _internal.exchangeOAuthToken("old-rt", "ono9krqynydwx5", "https://api.trae.cn")
    assert.equal(got.token, "new-token")
    assert.equal(got.refresh, "new-rt")
    assert.equal(got.expires, 1893456000000)
    assert.equal(got.uid, "42")
    assert.equal(calls[0].url, "https://api.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken")
    assert.deepEqual(calls[0].body, { ClientID: "ono9krqynydwx5", RefreshToken: "old-rt", ClientSecret: "-", UserID: "" })
  } finally {
    globalThis.fetch = realFetch
  }
})

test("renewOAuth falls back from device-bound exchange to the plain ExchangeToken", async () => {
  const realFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).includes("/trae/api/v3/oauth/ExchangeToken")) return new Response("bad gateway", { status: 502 })
    if (String(url).includes("/cloudide/api/v3/trae/oauth/ExchangeToken")) {
      return new Response(JSON.stringify({ Result: { Token: "plain-token", RefreshToken: "rt2", TokenExpireAt: 1893456000 } }), { status: 200 })
    }
    throw new Error("unexpected " + url)
  }
  try {
    const got = await _internal.renewOAuth({ token: "t", refresh: "rt", clientId: "ono9krqynydwx5", authHost: "https://api.trae.cn", deviceId: "123456789012345", machineId: "m", devicePublicKey: "", devicePrivateKey: "" })
    assert.equal(got.token, "plain-token")
    assert.ok(urls.some((u) => u.includes("/trae/api/v3/oauth/ExchangeToken")))
    assert.ok(urls.some((u) => u.includes("/cloudide/api/v3/trae/oauth/ExchangeToken")))
  } finally {
    globalThis.fetch = realFetch
  }
})
