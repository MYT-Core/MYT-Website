import { NextResponse } from "next/server"
import { createNetworkStatsService } from "@/lib/network-stats"

export const dynamic = "force-dynamic"

// The global fetch is looked up per call so Next.js (and OpenNext on
// Cloudflare Workers) can supply its runtime implementation.
const service = createNetworkStatsService({
  fetch: (input, init) => fetch(input, init),
  env: () => process.env,
})

export async function GET() {
  return NextResponse.json(await service.get(), {
    headers: { "Cache-Control": "public, s-maxage=30" },
  })
}
