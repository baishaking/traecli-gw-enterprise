import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// 环境变量必须在 import 插件之前设置：quota.mjs / index.mjs 在模块加载时读取路径与超时
const dir = mkdtempSync(join(tmpdir(), "traecli-stream-"))
process.env.TRAE_HOME = join(dir, "trae")
process.env.TRAECLI_QUOTA_CONFIG = join(dir, "quota.json")
process.env.TRAECLI_QUOTA_STATE = join(dir, "state.json")
process.env.TRAECLI_BODY_IDLE_TIMEOUT_MS = "150"
mkdirSync(join(dir, "trae", "cli"), { recursive: true })
writeFileSync(
  join(dir, "trae", "cli", "auth.json"),
  JSON.stringify({ trae: { access_token: "test-token", user_id: "u1", expires_at: Date.now() + 3600e3 } }),
)
writeFileSync(
  process.env.TRAECLI_QUOTA_CONFIG,
  JSON.stringify({ enabled: false, limitTokens: 0, resetDay: 1, resetTime: "00:00", timezone: "UTC" }),
)

const { default: pluginExport } = await import("../index.mjs")
const TraeCliPlugin = pluginExport.server
const enc = new TextEncoder()
const origFetch = globalThis.fetch

function mockUpstream(makeBody) {
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/api\/ide\/v2\/llm_raw_chat$/, "test should not hit console endpoints")
    return new Response(makeBody(), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
}

async function callStream(signal) {
  const loader = await TraeCliPlugin({}).auth.loader(async () => ({ type: "success", source: "traecli", access: "", expires: 0 }))
  return loader.fetch("http://127.0.0.1/traecli/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "DeepSeek-V4.1-Flash-1214", stream: true, messages: [{ role: "user", content: "hi" }] }),
    signal,
  })
}

test("streaming path forwards SSE and records usage", async () => {
  mockUpstream(() => {
    const parts = [
      'event: output\ndata: {"response":"hi"}\n\n',
      'event: token_usage\ndata: {"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}\n\n',
      'event: done\ndata: {"finish_reason":"stop"}\n\n',
    ]
    let i = 0
    return new ReadableStream({
      pull(ctl) {
        if (i < parts.length) ctl.enqueue(enc.encode(parts[i++]))
        else ctl.close()
      },
    })
  })
  const res = await callStream()
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /"content":"hi"/)
  assert.match(text, /data: \[DONE\]/)
  const state = JSON.parse(readFileSync(process.env.TRAECLI_QUOTA_STATE, "utf8"))
  assert.equal(state.accounts.u1.usedTokens, 15)
})

test("cancelling client stream cancels upstream body", async () => {
  let upstreamCancelled = false
  mockUpstream(
    () =>
      new ReadableStream({
        start(ctl) {
          ctl.enqueue(enc.encode('event: output\ndata: {"response":"a"}\n\n'))
          // 不 close：模拟长流
        },
        cancel() {
          upstreamCancelled = true
        },
      }),
  )
  const res = await callStream()
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.equal(first.done, false)
  await new Promise((r) => setTimeout(r, 30))
  await reader.cancel()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(upstreamCancelled, true)
})

test("abort during backpressure closes the stream instead of hanging", async () => {
  let upstreamCancelled = false
  mockUpstream(
    () =>
      new ReadableStream({
        start(ctl) {
          for (let i = 0; i < 50; i++) ctl.enqueue(enc.encode(`event: output\ndata: {"response":"chunk-${i}-xxxxxxxx"}\n\n`))
          // 不 close
        },
        cancel() {
          upstreamCancelled = true
        },
      }),
  )
  const ac = new AbortController()
  const res = await callStream(ac.signal)
  const reader = res.body.getReader()
  await reader.read() // 只读第一块，队列很快满，后续 put 进入背压等待
  await new Promise((r) => setTimeout(r, 30))
  ac.abort()
  const closed = await Promise.race([
    (async () => {
      for (;;) {
        const { done } = await reader.read()
        if (done) return true
      }
    })(),
    new Promise((r) => setTimeout(() => r(false), 500)),
  ])
  assert.equal(closed, true)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(upstreamCancelled, true)
})

test("stalled upstream body hits idle watchdog and cancels upstream reader", async () => {
  let upstreamCancelled = false
  mockUpstream(
    () =>
      new ReadableStream({
        start(ctl) {
          ctl.enqueue(enc.encode('event: output\ndata: {"response":"x"}\n\n'))
          // 之后不再吐数据，等看门狗
        },
        cancel() {
          upstreamCancelled = true
        },
      }),
  )
  const res = await callStream()
  const text = await res.text()
  assert.match(text, /idle timeout/)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(upstreamCancelled, true)
})

test.after(() => {
  globalThis.fetch = origFetch
  rmSync(dir, { recursive: true, force: true })
})
