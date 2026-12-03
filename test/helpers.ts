import type { FetchLike } from "@/lib/network-stats"

// Response captured from https://explorer.myt-coin.com/api/networkinfo.
// Example values only; the code never hardcodes them.
export const explorerBody = {
  data: {
    alt_blocks_count: 1,
    cumulative_difficulty: "4532353641693",
    current: true,
    current_hf_version: 17,
    difficulty: "966602",
    hash_rate: 16110,
    height: 353390,
    incoming_connections_count: 15,
    outgoing_connections_count: 1,
    status: true,
    target: 60,
    testnet: false,
  },
  status: "success",
}

export function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) },
  })
}

export type Call = { input: string; init: RequestInit }

export function recordingFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetch: FetchLike = async (input, init) => {
    const call = { input, init }
    calls.push(call)
    return handler(call)
  }
  return { fetch, calls }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
