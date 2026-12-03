// Test Worker for test/workers-runtime.test.ts. It runs lib/network-stats.ts
// inside workerd with the production compatibility date and flags.
import {
  StatsError,
  createNetworkStatsService,
  fetchUpstreamStats,
  formatHashrate,
  formatInteger,
} from "../../lib/network-stats"

type Env = Record<string, string | undefined>

const workerFetch = (input: string, init: RequestInit) => fetch(input, init)
let service: ReturnType<typeof createNetworkStatsService> | undefined

// Separate service instances with their own upstream URL, created on first use.
const services = new Map<string, ReturnType<typeof createNetworkStatsService>>()

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const target = url.searchParams.get("target") ?? ""
    switch (url.pathname) {
      case "/upstream": {
        try {
          const timeoutMs = Number(url.searchParams.get("timeout") ?? "4000")
          const result = await fetchUpstreamStats(new URL(target), workerFetch, { timeoutMs })
          return Response.json({ result: "ok", stats: result.stats })
        } catch (error) {
          return Response.json({ result: error instanceof StatsError ? error.category : "unexpected" })
        }
      }
      case "/raw": {
        const redirect = url.searchParams.get("redirect") as RequestRedirect
        try {
          const response = await fetch(target, { redirect })
          await response.arrayBuffer()
          return Response.json({ status: response.status, redirected: response.redirected })
        } catch (error) {
          return Response.json({ error: (error as Error).name, message: (error as Error).message })
        }
      }
      case "/stream-error": {
        // A body stream that fails inside workerd after the first chunk.
        let sent = false
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true
              controller.enqueue(new TextEncoder().encode("{\"data\":{\"height\":"))
            } else {
              controller.error(new Error("connection reset"))
            }
          },
        })
        const fetchImpl = async () => new Response(body, { headers: { "content-type": "application/json" } })
        try {
          await fetchUpstreamStats(new URL("https://upstream.test/ok"), fetchImpl)
          return Response.json({ result: "ok" })
        } catch (error) {
          return Response.json({ result: error instanceof StatsError ? error.category : "unexpected" })
        }
      }
      case "/format":
        return Response.json({ height: formatInteger(353390), hashrate: formatHashrate(16110) })
      case "/api/network-stats":
        service ??= createNetworkStatsService({ fetch: workerFetch, env: () => env })
        return Response.json(await service.get())
      case "/svc": {
        const name = url.searchParams.get("name") ?? ""
        let named = services.get(name)
        if (!named) {
          const statsUrl = "https://upstream.test" + (url.searchParams.get("upstream") ?? "/ok")
          named = createNetworkStatsService({ fetch: workerFetch, env: () => ({ MYT_MAINNET_EXPLORER_STATS_URL: statsUrl }) })
          services.set(name, named)
        }
        return Response.json(await named.get())
      }
      default:
        return new Response("not found", { status: 404 })
    }
  },
}
