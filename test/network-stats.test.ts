import { afterEach, describe, expect, it, vi } from "vitest"
import {
  MAX_BODY_BYTES,
  MAX_LIVE_AGE_MS,
  MAX_STALE_MS,
  REFRESH_INTERVAL_MS,
  StatsError,
  createNetworkStatsService,
  fetchUpstreamStats,
  formatHashrate,
  formatInteger,
  parseStats,
  resolveStatsUrl,
  type FailureCategory,
  type FetchLike,
} from "@/lib/network-stats"
import { deferred, explorerBody, jsonResponse, recordingFetch } from "./helpers"

const statsUrl = new URL("https://explorer.myt-coin.com/api/networkinfo")

async function failure(promise: Promise<unknown>): Promise<FailureCategory> {
  try {
    await promise
  } catch (error) {
    if (error instanceof StatsError) return error.category
    throw error
  }
  throw new Error("expected a StatsError")
}

function streamResponse(chunks: Uint8Array[], options: { error?: boolean; contentType?: string } = {}) {
  let index = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++])
      else if (options.error) controller.error(new Error("connection reset"))
      else controller.close()
    },
  })
  return new Response(body, { headers: { "content-type": options.contentType ?? "application/json" } })
}

describe("upstream request", () => {
  it("parses a successful Explorer JSON response", async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(explorerBody))
    const result = await fetchUpstreamStats(statsUrl, fetch, { now: () => 1_000_000 })
    expect(result.stats).toEqual({ blockHeight: "353,390", hashrate: "16.11 KH/s", nodes: "Unknown" })
    expect(result.generatedAt).toBe(1_000_000)
    expect(calls).toHaveLength(1)
  })

  it("requests with redirect: manual, no-store, a timeout signal and JSON Accept", async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(explorerBody))
    await fetchUpstreamStats(statsUrl, fetch)
    const { input, init } = calls[0]
    expect(input).toBe("https://explorer.myt-coin.com/api/networkinfo")
    expect(init.redirect).toBe("manual")
    expect(init.redirect).not.toBe("follow")
    expect(init.redirect).not.toBe("error")
    expect(init.cache).toBe("no-store")
    expect(init.method).toBe("GET")
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(new Headers(init.headers).get("accept")).toBe("application/json")
  })

  it.each([300, 301, 302, 303, 304, 307, 308])("rejects HTTP %i without following it", async (status) => {
    const { fetch, calls } = recordingFetch(() =>
      new Response(null, { status, headers: { location: "https://attacker.example/api/networkinfo" } }))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("redirect")
    expect(calls).toHaveLength(1)
  })

  it("rejects an opaque redirect (browser-style manual redirect)", async () => {
    const { fetch } = recordingFetch(() => {
      const response = new Response(null, { status: 200 })
      Object.defineProperty(response, "type", { value: "opaqueredirect" })
      return response
    })
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("redirect")
  })

  it("rejects a response that reports it was redirected", async () => {
    const { fetch } = recordingFetch(() => {
      const response = jsonResponse(explorerBody)
      Object.defineProperty(response, "redirected", { value: true })
      return response
    })
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("redirect")
  })

  it.each([403, 404, 429, 500, 502, 503])("rejects HTTP %i", async (status) => {
    const { fetch } = recordingFetch(() => jsonResponse(explorerBody, { status }))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("http_status")
  })

  it("maps a network/DNS failure to the network category", async () => {
    const fetch: FetchLike = async () => {
      throw new TypeError("fetch failed: getaddrinfo ENOTFOUND explorer.myt-coin.com")
    }
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("network")
  })

  it("aborts after the timeout when no response arrives", async () => {
    const fetch: FetchLike = (_input, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
    })
    expect(await failure(fetchUpstreamStats(statsUrl, fetch, { timeoutMs: 30 }))).toBe("timeout")
  })

  it("aborts after the timeout when the body stalls, even if the source ignores the signal", async () => {
    const fetch: FetchLike = async () => new Response(new ReadableStream({ pull() {
      return new Promise(() => undefined)
    } }), { headers: { "content-type": "application/json" } })
    expect(await failure(fetchUpstreamStats(statsUrl, fetch, { timeoutMs: 30 }))).toBe("timeout")
  })

  it("rejects malformed JSON", async () => {
    const { fetch } = recordingFetch(() => jsonResponse("{\"data\": {\"height\": 1"))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("json")
  })

  it.each(["[]", "null", "42", "\"text\"", ""])("rejects non-object JSON %j", async (body) => {
    const { fetch } = recordingFetch(() => jsonResponse(body))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("json")
  })

  it("rejects invalid UTF-8", async () => {
    const bytes = new Uint8Array([...new TextEncoder().encode("{\"height\": 1, \"x\": \""), 0xff, 0xfe, 0x22, 0x7d])
    const { fetch } = recordingFetch(() => new Response(bytes, { headers: { "content-type": "application/json" } }))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("encoding")
  })

  it("rejects a UTF-8 sequence truncated at the end of the body", async () => {
    const bytes = new Uint8Array([...new TextEncoder().encode("{\"height\": 1}"), 0xe2, 0x82])
    const { fetch } = recordingFetch(() => streamResponse([bytes]))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("encoding")
  })

  it("accepts a multi-byte character split across chunks", async () => {
    const encoded = new TextEncoder().encode("{\"height\": 7, \"note\": \"—\"}")
    const split = encoded.indexOf(0xe2) + 1
    const { fetch } = recordingFetch(() => streamResponse([encoded.slice(0, split), encoded.slice(split)]))
    expect((await fetchUpstreamStats(statsUrl, fetch)).stats.blockHeight).toBe("7")
  })

  it.each(["text/html", "text/plain", "application/octet-stream", ""])("rejects content type %j", async (type) => {
    const { fetch } = recordingFetch(() => new Response(JSON.stringify(explorerBody), { headers: type ? { "content-type": type } : {} }))
    if (!type) {
      // A body-only Response gets text/plain from the runtime; force none.
      const fetchNone: FetchLike = async () => {
        const response = new Response(JSON.stringify(explorerBody))
        response.headers.delete("content-type")
        return response
      }
      expect(await failure(fetchUpstreamStats(statsUrl, fetchNone))).toBe("content_type")
      return
    }
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("content_type")
  })

  it("accepts application/json with charset and +json types", async () => {
    for (const type of ["application/json; charset=utf-8", "application/vnd.myt+json"]) {
      const { fetch } = recordingFetch(() => new Response(JSON.stringify(explorerBody), { headers: { "content-type": type } }))
      expect((await fetchUpstreamStats(statsUrl, fetch)).stats.blockHeight).toBe("353,390")
    }
  })

  it("rejects an oversized declared Content-Length before reading", async () => {
    let cancelled = false
    const fetch: FetchLike = async () => new Response(new ReadableStream({
      pull() {
        return new Promise(() => undefined)
      },
      cancel() {
        cancelled = true
      },
    }), { headers: { "content-type": "application/json", "content-length": String(MAX_BODY_BYTES + 1) } })
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("too_large")
    expect(cancelled).toBe(true)
  })

  it("rejects an invalid Content-Length", async () => {
    const { fetch } = recordingFetch(() => new Response("{}", { headers: { "content-type": "application/json", "content-length": "12abc" } }))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("too_large")
  })

  it("rejects an oversized streamed body without Content-Length", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20)
    const chunks = Array.from({ length: Math.ceil(MAX_BODY_BYTES / chunk.length) + 1 }, () => chunk)
    const { fetch } = recordingFetch(() => streamResponse(chunks))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("too_large")
  })

  it("rejects an interrupted stream", async () => {
    const { fetch } = recordingFetch(() => streamResponse([new TextEncoder().encode("{\"data\":{\"height\":")], { error: true }))
    expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("stream")
  })

  it("does not present frozen Explorer data as live", async () => {
    let t = Date.parse("2026-12-23T12:00:00Z")
    let current = true
    const service = createNetworkStatsService({
      env: () => ({}),
      now: () => t,
      log: () => undefined,
      fetch: async () => jsonResponse({
        status: "success",
        data: { status: current, current, height: 380903, hash_rate: 45695, target: 60 },
      }),
    })
    expect((await service.get()).live).toBe(true)
    current = false // daemon of the Explorer unreachable, snapshot repeated
    t += 10 * 60_000
    const stale = await service.get()
    expect(stale).toMatchObject({ live: false, blockHeight: "380,903", updatedAt: "2026-12-23T12:00:00.000Z" })
    t += 6 * 60 * 60_000
    expect(await service.get()).toMatchObject({ live: false, blockHeight: "\u2014", updatedAt: null })
  })

  it("rejects an upstream error status in the JSON envelope", async () => {
    for (const status of ["error", "fail", false]) {
      const { fetch } = recordingFetch(() => jsonResponse({ ...explorerBody, status }))
      expect(await failure(fetchUpstreamStats(statsUrl, fetch))).toBe("upstream_status")
    }
  })

  it("dates the data by the Age header of a shared cache", async () => {
    const { fetch } = recordingFetch(() => jsonResponse(explorerBody, { headers: { age: "780" } }))
    const result = await fetchUpstreamStats(statsUrl, fetch, { now: () => 10_000_000 })
    expect(result.generatedAt).toBe(10_000_000 - 780_000)
  })

  it("ignores an invalid Age header", async () => {
    for (const age of ["-5", "abc", "1.5", "99999999999"]) {
      const { fetch } = recordingFetch(() => jsonResponse(explorerBody, { headers: { age } }))
      expect((await fetchUpstreamStats(statsUrl, fetch, { now: () => 5 })).generatedAt).toBe(5)
    }
  })
})

describe("parsing and formatting", () => {
  it("formats valid block height and hashrate", () => {
    expect(formatInteger(353390)).toBe("353,390")
    expect(formatInteger("353390")).toBe("353,390")
    expect(formatHashrate(16110)).toBe("16.11 KH/s")
    expect(formatHashrate(999)).toBe("999 H/s")
    expect(formatHashrate(0)).toBe("0 H/s")
    expect(formatHashrate(2_500_000)).toBe("2.5 MH/s")
    expect(formatHashrate("16.11 KH/s")).toBe("16.11 KH/s")
  })

  it("does not reproduce the Explorer EMA: hash_rate is used as delivered", () => {
    // difficulty / target = 966602 / 60 = 16110.03; the website shows the API value.
    expect(parseStats(JSON.stringify(explorerBody)).hashrate).toBe("16.11 KH/s")
  })

  it("keeps the node count unknown when no network-wide count exists", () => {
    const stats = parseStats(JSON.stringify(explorerBody))
    expect(stats.nodes).toBe("Unknown")
    expect(stats.blockHeight).toBe("353,390")
    expect(stats.hashrate).toBe("16.11 KH/s")
  })

  it("never uses peer connection counts as a node count", () => {
    const stats = parseStats(JSON.stringify({ data: { height: 5, incoming_connections_count: 15, outgoing_connections_count: 1, white_peerlist_size: 44 } }))
    expect(stats.nodes).toBe("Unknown")
  })

  it("shows an explicit network-wide node count", () => {
    expect(parseStats(JSON.stringify({ data: { height: 5, running_nodes: 12 } })).nodes).toBe("12")
  })

  it("ignores visible_nodes (the Explorer's local peer count plus one)", () => {
    expect(parseStats(JSON.stringify({ data: { height: 5, visible_nodes: 16 } })).nodes).toBe("Unknown")
  })

  it("shows Unknown for an invalid node count", () => {
    expect(parseStats(JSON.stringify({ data: { height: 5, running_nodes: -3 } })).nodes).toBe("Unknown")
    expect(parseStats(JSON.stringify({ data: { height: 5, node_count: "many" } })).nodes).toBe("Unknown")
  })

  it.each([
    -1, 1.5, Number.MAX_SAFE_INTEGER + 2, "1e5", "abc", "-3", "", true, {}, [], "12345678901234567",
  ])("rejects invalid block height %j", (height) => {
    expect(formatInteger(height)).toBe("—")
  })

  it.each([-1, Infinity, NaN, 1e25, "fast", "-5 KH/s", true, {}])("rejects invalid hashrate %j", (rate) => {
    expect(formatHashrate(rate)).toBe("—")
  })

  it("treats 1e400 (parsed as Infinity) as invalid", () => {
    const stats = parseStats("{\"data\":{\"height\":3,\"hash_rate\":1e400}}")
    expect(stats).toEqual({ blockHeight: "3", hashrate: "—", nodes: "Unknown" })
  })

  it("rejects a response with neither block height nor hashrate", () => {
    expect(() => parseStats(JSON.stringify({ data: { height: -1, hash_rate: "x", running_nodes: 4 } }))).toThrow(StatsError)
    expect(() => parseStats(JSON.stringify({ status: "success" }))).toThrow(StatsError)
  })

  it("keeps a valid block height when hashrate is invalid (no invented values)", () => {
    expect(parseStats(JSON.stringify({ data: { height: 9, hash_rate: -1 } }))).toEqual({ blockHeight: "9", hashrate: "—", nodes: "Unknown" })
  })

  it("ignores inherited properties", () => {
    expect(() => parseStats(JSON.stringify({ data: { ["__proto__"]: { height: 5 } } }))).toThrow(StatsError)
  })
})

describe("upstream URL configuration", () => {
  it("defaults to the Mainnet Explorer JSON API", () => {
    expect(resolveStatsUrl({}).href).toBe("https://explorer.myt-coin.com/api/networkinfo")
  })

  it("uses MYT_MAINNET_EXPLORER_STATS_URL as a complete URL", () => {
    expect(resolveStatsUrl({ MYT_MAINNET_EXPLORER_STATS_URL: "https://stats.example/v1/info" }).href).toBe("https://stats.example/v1/info")
  })

  it("treats MYT_MAINNET_EXPLORER_URL as the Explorer base URL, never the HTML page", () => {
    expect(resolveStatsUrl({ MYT_MAINNET_EXPLORER_URL: "https://explorer.myt-coin.com/" }).href).toBe("https://explorer.myt-coin.com/api/networkinfo")
    expect(resolveStatsUrl({ MYT_MAINNET_EXPLORER_URL: "https://explorer.myt-coin.com" }).href).toBe("https://explorer.myt-coin.com/api/networkinfo")
    expect(resolveStatsUrl({ MYT_MAINNET_EXPLORER_URL: "https://host.example/mainnet" }).href).toBe("https://host.example/mainnet/api/networkinfo")
    expect(resolveStatsUrl({ MYT_MAINNET_EXPLORER_URL: "https://explorer.myt-coin.com/api/networkinfo" }).href).toBe("https://explorer.myt-coin.com/api/networkinfo")
  })

  it("prefers MYT_MAINNET_EXPLORER_STATS_URL and ignores blank values", () => {
    expect(resolveStatsUrl({ MYT_MAINNET_EXPLORER_STATS_URL: "https://a.example/x", MYT_MAINNET_EXPLORER_URL: "https://b.example/" }).href).toBe("https://a.example/x")
    expect(resolveStatsUrl({ MYT_MAINNET_EXPLORER_STATS_URL: "  ", MYT_MAINNET_EXPLORER_URL: "" }).href).toBe("https://explorer.myt-coin.com/api/networkinfo")
  })

  it.each([
    "http://explorer.myt-coin.com/api/networkinfo",
    "https://user:pass@explorer.myt-coin.com/api/networkinfo",
    "https://user@explorer.myt-coin.com/api/networkinfo",
    "https://explorer.myt-coin.com/api/networkinfo?x=1",
    "https://explorer.myt-coin.com/api/networkinfo#frag",
    "ftp://explorer.myt-coin.com/",
    "javascript:alert(1)",
    "not a url",
  ])("rejects %s", (value) => {
    expect(() => resolveStatsUrl({ MYT_MAINNET_EXPLORER_STATS_URL: value })).toThrow(StatsError)
    expect(() => resolveStatsUrl({ MYT_MAINNET_EXPLORER_URL: value })).toThrow(StatsError)
  })
})

describe("statistics service", () => {
  function clock(start = 1_700_000_000_000) {
    const state = { t: start }
    return {
      state,
      now: () => state.t,
      sleep: async (ms: number) => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        state.t += ms
      },
    }
  }

  it("returns live statistics with a truthful timestamp", async () => {
    const c = clock()
    const { fetch } = recordingFetch(() => jsonResponse(explorerBody))
    const service = createNetworkStatsService({ fetch, env: () => ({}), now: c.now, sleep: c.sleep, log: () => undefined })
    expect(await service.get()).toEqual({
      blockHeight: "353,390",
      hashrate: "16.11 KH/s",
      nodes: "Unknown",
      updatedAt: new Date(c.state.t).toISOString(),
      live: true,
    })
  })

  it("serves concurrent requests with one upstream request and no shared promise", async () => {
    let calls = 0
    const fetch: FetchLike = async () => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 60))
      return jsonResponse(explorerBody)
    }
    const service = createNetworkStatsService({ fetch, env: () => ({}), log: () => undefined })
    const results = await Promise.all(Array.from({ length: 20 }, () => service.get()))
    expect(calls).toBe(1)
    for (const result of results) {
      expect(result).toMatchObject({ blockHeight: "353,390", hashrate: "16.11 KH/s", live: true })
    }
  })

  it("answers concurrent requests from the snapshot while a refresh runs", async () => {
    const c = clock()
    const gate = deferred<Response>()
    let calls = 0
    const fetch: FetchLike = async () => (++calls === 1 ? jsonResponse(explorerBody) : gate.promise)
    const service = createNetworkStatsService({ fetch, env: () => ({}), now: c.now, sleep: c.sleep, log: () => undefined })
    await service.get()
    c.state.t += REFRESH_INTERVAL_MS
    const refreshing = service.get()
    const other = await service.get()
    expect(other.blockHeight).toBe("353,390")
    expect(calls).toBe(2)
    gate.resolve(jsonResponse({ data: { height: 353391, hash_rate: 16200 }, status: "success" }))
    expect((await refreshing).blockHeight).toBe("353,391")
  })

  it("does not refresh more than once per interval", async () => {
    const c = clock()
    const { fetch, calls } = recordingFetch(() => jsonResponse(explorerBody))
    const service = createNetworkStatsService({ fetch, env: () => ({}), now: c.now, sleep: c.sleep, log: () => undefined })
    await service.get()
    c.state.t += REFRESH_INTERVAL_MS - 1
    await service.get()
    expect(calls).toHaveLength(1)
    c.state.t += 1
    await service.get()
    expect(calls).toHaveLength(2)
  })

  it("keeps last known values after a failure, marks them not live, and recovers", async () => {
    const c = clock()
    let mode: "ok" | "fail" = "ok"
    const logged: string[] = []
    const fetch: FetchLike = async () => (mode === "ok" ? jsonResponse(explorerBody) : jsonResponse("", { status: 500 }))
    const service = createNetworkStatsService({ fetch, env: () => ({}), now: c.now, sleep: c.sleep, log: (cat) => logged.push(cat) })
    const first = await service.get()
    expect(first.live).toBe(true)

    mode = "fail"
    c.state.t += REFRESH_INTERVAL_MS
    const failed = await service.get()
    expect(failed).toMatchObject({ blockHeight: "353,390", hashrate: "16.11 KH/s", live: false, updatedAt: first.updatedAt })
    expect(logged).toEqual(["http_status"])

    mode = "ok"
    c.state.t += REFRESH_INTERVAL_MS
    const recovered = await service.get()
    expect(recovered.live).toBe(true)
    expect(recovered.updatedAt).toBe(new Date(c.state.t).toISOString())
  })

  it("recovers automatically when the first request ever failed", async () => {
    const c = clock()
    let fail = true
    const fetch: FetchLike = async () => {
      if (fail) throw new TypeError("network down")
      return jsonResponse(explorerBody)
    }
    const service = createNetworkStatsService({ fetch, env: () => ({}), now: c.now, sleep: c.sleep, log: () => undefined })
    expect(await service.get()).toEqual({ blockHeight: "—", hashrate: "—", nodes: "Unknown", updatedAt: null, live: false })
    fail = false
    c.state.t += REFRESH_INTERVAL_MS
    expect((await service.get()).live).toBe(true)
  })

  it("expires a stale snapshot instead of showing it indefinitely", async () => {
    const c = clock()
    let fail = false
    const fetch: FetchLike = async () => {
      if (fail) throw new TypeError("network down")
      return jsonResponse(explorerBody)
    }
    const service = createNetworkStatsService({ fetch, env: () => ({}), now: c.now, sleep: c.sleep, log: () => undefined })
    const first = await service.get()
    fail = true
    c.state.t += MAX_STALE_MS
    expect(await service.get()).toMatchObject({ blockHeight: "353,390", live: false, updatedAt: first.updatedAt })
    c.state.t += 1
    expect(await service.get()).toEqual({ blockHeight: "—", hashrate: "—", nodes: "Unknown", updatedAt: null, live: false })
  })

  it("does not mark cache-aged upstream data as live", async () => {
    const c = clock()
    const ageSeconds = MAX_LIVE_AGE_MS / 1000 + 60
    const { fetch } = recordingFetch(() => jsonResponse(explorerBody, { headers: { age: String(ageSeconds) } }))
    const service = createNetworkStatsService({ fetch, env: () => ({}), now: c.now, sleep: c.sleep, log: () => undefined })
    const result = await service.get()
    expect(result).toMatchObject({ blockHeight: "353,390", live: false })
    expect(result.updatedAt).toBe(new Date(c.state.t - ageSeconds * 1000).toISOString())
  })

  it("takes over after a refresh whose request was cancelled (never settles)", async () => {
    const c = clock()
    let calls = 0
    const fetch: FetchLike = async () => (++calls === 1 ? new Promise<Response>(() => undefined) : jsonResponse(explorerBody))
    const service = createNetworkStatsService({ fetch, env: () => ({}), now: c.now, sleep: c.sleep, log: () => undefined, timeoutMs: 50 })
    void service.get() // simulates a request whose continuation never runs again
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = await service.get()
    expect(second).toMatchObject({ blockHeight: "353,390", live: true })
    expect(calls).toBe(2)
  })

  it("logs only the failure category, never URLs or exception text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const fetch: FetchLike = async () => {
        throw new TypeError("connect ECONNREFUSED 10.0.0.5:443 secret-token")
      }
      const service = createNetworkStatsService({ fetch, env: () => ({ MYT_MAINNET_EXPLORER_STATS_URL: "https://internal.example/private" }) })
      await service.get()
      expect(warn).toHaveBeenCalledTimes(1)
      const line = warn.mock.calls[0].join(" ")
      expect(line).toBe("[network-stats] upstream refresh failed: network")
    } finally {
      warn.mockRestore()
    }
  })

  it("reports a configuration error without contacting anything", async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(explorerBody))
    const logged: string[] = []
    const service = createNetworkStatsService({ fetch, env: () => ({ MYT_MAINNET_EXPLORER_STATS_URL: "http://explorer.myt-coin.com/api/networkinfo" }), log: (cat) => logged.push(cat) })
    expect((await service.get()).live).toBe(false)
    expect(calls).toHaveLength(0)
    expect(logged).toEqual(["config"])
  })
})

describe("route handler", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it("returns the public JSON shape and cache header", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(explorerBody)))
    const { GET } = await import("@/app/api/network-stats/route")
    const response = await GET()
    expect(response.headers.get("cache-control")).toBe("public, s-maxage=30")
    const body = await response.json()
    expect(Object.keys(body).sort()).toEqual(["blockHeight", "hashrate", "live", "nodes", "updatedAt"])
    expect(body).toMatchObject({ blockHeight: "353,390", hashrate: "16.11 KH/s", nodes: "Unknown", live: true })
  })

  it("does not expose environment values or error details", async () => {
    vi.stubEnv("MYT_MAINNET_EXPLORER_STATS_URL", "https://internal-host.example/private-path")
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("internal-host.example refused token=abc")
    }))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const { GET } = await import("@/app/api/network-stats/route")
    const text = await (await GET()).text()
    warn.mockRestore()
    expect(JSON.parse(text)).toEqual({ blockHeight: "—", hashrate: "—", nodes: "Unknown", updatedAt: null, live: false })
    expect(text).not.toMatch(/internal-host|private-path|token|refused/)
  })
})
