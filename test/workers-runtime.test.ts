// Runs the statistics code inside workerd (the Cloudflare Workers runtime),
// using the compatibility date and flags from wrangler.jsonc. Upstream
// requests from the Worker are routed to a local Node.js server through
// Miniflare's outbound service, so workerd's own fetch() decides how
// redirects, aborts and stream errors behave.
import { mkdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { Miniflare, convertV4MiniflareOptions, fetch as mfFetch } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { parseJsonc } from "./jsonc"
import { startUpstream, type Upstream } from "./upstream-server"

const root = fileURLToPath(new URL("..", import.meta.url))
const wrangler = parseJsonc(readFileSync(root + "wrangler.jsonc", "utf8")) as {
  compatibility_date: string
  compatibility_flags: string[]
}

let upstream: Upstream
let mf: Miniflare
const runtimeLog: string[] = []

async function startWorker(bindings: Record<string, string>) {
  const outDir = root + "test/.workers-build"
  mkdirSync(outDir, { recursive: true })
  await build({
    entryPoints: [root + "test/workers/stats-worker.ts"],
    outfile: outDir + "/stats-worker.mjs",
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    logLevel: "silent",
  })
  return new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: outDir + "/stats-worker.mjs",
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags,
    bindings,
    handleStructuredLogs(log) {
      runtimeLog.push(String(log.message))
    },
    // Every subrequest of the Worker arrives here; https://upstream.test/<path>
    // is forwarded to the local upstream without following redirects.
    outboundService: async (request) => {
      const url = new URL(request.url)
      return mfFetch(upstream.origin + url.pathname, { method: request.method, headers: request.headers, redirect: "manual" })
    },
  }))
}

async function call(path: string) {
  const response = await mf.dispatchFetch("http://worker.test" + path)
  return response.json() as Promise<Record<string, unknown>>
}

const up = (path: string) => encodeURIComponent("https://upstream.test" + path)

beforeAll(async () => {
  upstream = await startUpstream()
  mf = await startWorker({ MYT_MAINNET_EXPLORER_STATS_URL: "https://upstream.test/slow-ok" })
  await mf.ready
})

afterAll(async () => {
  await mf?.dispose()
  await upstream?.close()
})

describe("Cloudflare Workers runtime (workerd)", () => {
  it("uses the production compatibility settings", () => {
    expect(wrangler.compatibility_date).toBe("2026-11-29")
    expect(wrangler.compatibility_flags).toEqual(expect.arrayContaining(["nodejs_compat", "global_fetch_strictly_public"]))
    expect(wrangler.compatibility_flags).not.toContain("fetch_redirect_error")
  })

  it("reproduces the root cause: redirect: error throws a TypeError in workerd", async () => {
    const result = await call("/raw?redirect=error&target=" + up("/ok"))
    expect(result.error).toBe("TypeError")
    expect(String(result.message)).toMatch(/Invalid redirect value/)
  })

  it("redirect: manual returns the 3xx response without following it", async () => {
    upstream.hits.delete("/redirect-target")
    const result = await call("/raw?redirect=manual&target=" + up("/redirect/302"))
    expect(result.status).toBe(302)
    expect(upstream.hits.get("/redirect-target") ?? 0).toBe(0)
  })

  it("control: redirect: follow in workerd would request the Location", async () => {
    upstream.hits.delete("/redirect-target")
    const result = await call("/raw?redirect=follow&target=" + up("/redirect/302"))
    expect(result.status).toBe(200)
    expect(upstream.hits.get("/redirect-target")).toBe(1)
  })

  it("reads a successful Explorer response", async () => {
    expect(await call("/upstream?target=" + up("/ok"))).toEqual({
      result: "ok",
      stats: { blockHeight: "353,390", hashrate: "16.11 KH/s", nodes: "Unknown" },
    })
  })

  it("formats numbers identically to Node.js (Intl in workerd)", async () => {
    expect(await call("/format")).toEqual({ height: "353,390", hashrate: "16.11 KH/s" })
  })

  it.each([301, 302, 303, 307, 308])("rejects HTTP %i and never requests the Location", async (status) => {
    upstream.hits.delete("/redirect-target")
    expect((await call("/upstream?target=" + up("/redirect/" + status))).result).toBe("redirect")
    expect(upstream.hits.get("/redirect-target") ?? 0).toBe(0)
  })

  it.each(["403", "429", "500"])("rejects HTTP %s", async (status) => {
    expect((await call("/upstream?target=" + up("/status/" + status))).result).toBe("http_status")
  })

  it("times out when the upstream never answers", async () => {
    expect((await call("/upstream?timeout=300&target=" + up("/stall-headers"))).result).toBe("timeout")
  })

  it("times out when the body stalls", async () => {
    expect((await call("/upstream?timeout=300&target=" + up("/stall-body"))).result).toBe("timeout")
  })

  it("detects a body stream that errors inside workerd", async () => {
    expect((await call("/stream-error")).result).toBe("stream")
  })

  it("ends a connection reset mid-body within the deadline", async () => {
    // Miniflare's outbound proxy does not pass a socket reset on to workerd;
    // the body simply stops. The deadline must still end the request.
    const started = Date.now()
    const { result } = await call("/upstream?timeout=500&target=" + up("/interrupt"))
    expect(["stream", "timeout"]).toContain(result)
    expect(Date.now() - started).toBeLessThan(3_000)
  })

  it("rejects oversized, invalid UTF-8, HTML, malformed JSON and invalid numbers", async () => {
    expect((await call("/upstream?target=" + up("/oversized"))).result).toBe("too_large")
    expect((await call("/upstream?target=" + up("/invalid-utf8"))).result).toBe("encoding")
    expect((await call("/upstream?target=" + up("/html"))).result).toBe("content_type")
    expect((await call("/upstream?target=" + up("/malformed"))).result).toBe("json")
    expect((await call("/upstream?target=" + up("/invalid-numbers"))).result).toBe("no_values")
  })

  it("accepts a response without a node count", async () => {
    expect((await call("/upstream?target=" + up("/no-nodes"))).stats).toEqual({ blockHeight: "1,234", hashrate: "16.11 KH/s", nodes: "Unknown" })
  })

  it("serves concurrent requests with one upstream request and no cross-request promise warning", async () => {
    upstream.hits.delete("/slow-ok")
    runtimeLog.length = 0
    const results = await Promise.all(Array.from({ length: 12 }, () => call("/api/network-stats")))
    expect(upstream.hits.get("/slow-ok")).toBe(1)
    for (const result of results) {
      expect(result).toMatchObject({ blockHeight: "353,390", hashrate: "16.11 KH/s", nodes: "Unknown", live: true })
      expect(typeof result.updatedAt).toBe("string")
    }
    expect(runtimeLog.join("")).not.toMatch(/different request context|Cannot perform I\/O on behalf of a different request/i)
  })

  it("logs only the failure category from inside workerd", async () => {
    runtimeLog.length = 0
    const result = await call("/svc?name=redirecting&upstream=/redirect/301")
    expect(result).toEqual({ blockHeight: "—", hashrate: "—", nodes: "Unknown", updatedAt: null, live: false })
    await new Promise((resolve) => setTimeout(resolve, 200))
    const lines = runtimeLog.filter((line) => line.includes("network-stats"))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("[network-stats] upstream refresh failed: redirect")
    expect(lines[0]).not.toContain("upstream.test")
  })

  it("keeps answering after the request that started a refresh was cancelled", async () => {
    const controller = new AbortController()
    const first = mf.dispatchFetch("http://worker.test/svc?name=cancel&upstream=/stall-once", { signal: controller.signal })
      .then(() => "completed", () => "aborted")
    await new Promise((resolve) => setTimeout(resolve, 300))
    controller.abort()
    expect(await first).toBe("aborted")
    const started = Date.now()
    const second = await call("/svc?name=cancel")
    expect(Date.now() - started).toBeLessThan(7_000)
    expect(Object.keys(second).sort()).toEqual(["blockHeight", "hashrate", "live", "nodes", "updatedAt"])
  })
})
