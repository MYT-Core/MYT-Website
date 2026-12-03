// Real Node.js fetch (undici) against a local upstream. Proves the redirect
// handling, deadlines and stream checks with the runtime used by `next start`.
import { createServer } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { StatsError, fetchUpstreamStats, type FailureCategory } from "@/lib/network-stats"
import { startUpstream, type Upstream } from "./upstream-server"

let upstream: Upstream
beforeAll(async () => {
  upstream = await startUpstream()
})
afterAll(async () => {
  await upstream.close()
})

const nodeFetch = (input: string, init: RequestInit) => fetch(input, init)

async function category(path: string, timeoutMs = 4_000): Promise<FailureCategory | "ok"> {
  try {
    await fetchUpstreamStats(new URL(upstream.origin + path), nodeFetch, { timeoutMs })
    return "ok"
  } catch (error) {
    if (error instanceof StatsError) return error.category
    throw error
  }
}

describe("Node.js runtime fetch", () => {
  it("reads a successful response", async () => {
    const result = await fetchUpstreamStats(new URL(upstream.origin + "/ok"), nodeFetch)
    expect(result.stats).toEqual({ blockHeight: "353,390", hashrate: "16.11 KH/s", nodes: "Unknown" })
  })

  it.each([301, 302, 303, 307, 308])("rejects HTTP %i and never requests the Location", async (status) => {
    upstream.hits.delete("/redirect-target")
    expect(await category("/redirect/" + status)).toBe("redirect")
    expect(upstream.hits.get("/redirect/" + status)).toBeGreaterThanOrEqual(1)
    expect(upstream.hits.get("/redirect-target") ?? 0).toBe(0)
  })

  it("control: redirect follow would have requested the Location (the check above is meaningful)", async () => {
    upstream.hits.delete("/redirect-target")
    const response = await fetch(upstream.origin + "/redirect/302", { redirect: "follow" })
    await response.arrayBuffer()
    expect(upstream.hits.get("/redirect-target")).toBe(1)
  })

  it("documents the runtime difference: Node accepts redirect: error, Workers do not", async () => {
    await expect(fetch(upstream.origin + "/redirect/301", { redirect: "error" })).rejects.toThrow(TypeError)
  })

  it.each(["403", "429", "500"])("rejects HTTP %s", async (status) => {
    expect(await category("/status/" + status)).toBe("http_status")
  })

  it("times out when the upstream never answers", async () => {
    expect(await category("/stall-headers", 200)).toBe("timeout")
  })

  it("times out when the body stalls", async () => {
    expect(await category("/stall-body", 200)).toBe("timeout")
  })

  it("detects an interrupted stream", async () => {
    expect(await category("/interrupt")).toBe("stream")
  })

  it("rejects an oversized body", async () => {
    expect(await category("/oversized")).toBe("too_large")
  })

  it("rejects invalid UTF-8", async () => {
    expect(await category("/invalid-utf8")).toBe("encoding")
  })

  it("rejects HTML (the Explorer page is not a statistics source)", async () => {
    expect(await category("/html")).toBe("content_type")
  })

  it("rejects malformed JSON and invalid numbers", async () => {
    expect(await category("/malformed")).toBe("json")
    expect(await category("/invalid-numbers")).toBe("no_values")
  })

  it("accepts a response without a node count", async () => {
    const result = await fetchUpstreamStats(new URL(upstream.origin + "/no-nodes"), nodeFetch)
    expect(result.stats).toEqual({ blockHeight: "1,234", hashrate: "16.11 KH/s", nodes: "Unknown" })
  })

  it("maps a refused connection to network", async () => {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve))
    const { port } = probe.address() as import("node:net").AddressInfo
    await new Promise((resolve) => probe.close(resolve))
    await expect(fetchUpstreamStats(new URL("http://127.0.0.1:" + port + "/"), nodeFetch)).rejects.toMatchObject({ category: "network" })
  })

  it("maps a DNS failure to network", async () => {
    // .invalid is reserved (RFC 2606) and never resolves.
    await expect(fetchUpstreamStats(new URL("https://myt-stats.invalid/api/networkinfo"), nodeFetch)).rejects.toMatchObject({ category: "network" })
  })
})
