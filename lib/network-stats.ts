// Mainnet statistics for /api/network-stats.
//
// The module runs unchanged under Node.js (next start) and under Cloudflare
// Workers (OpenNext). Two runtime differences shape it:
//
// * Workers reject the fetch redirect mode "error" with a TypeError unless the
//   fetch_redirect_error compatibility flag is set. The request therefore uses
//   redirect: "manual" and rejects every 3xx response (and opaque redirects)
//   itself. Redirects are never followed.
// * Workers bind promises and I/O objects to the request that created them.
//   A shared in-flight Promise awaited by other requests is not safe there: if
//   the request that started the refresh is cancelled, its continuations never
//   run and every request waiting on the shared promise hangs. Module state
//   therefore holds plain data only (snapshot, timestamps). Each request does
//   its own I/O; a request that finds a refresh in progress and has no data to
//   show polls the plain state with its own timers instead of awaiting another
//   request's promise.

import { mytConfig } from "./myt-config"

export const UNKNOWN = "—"
// Shown for the network-wide node count whenever no such count is available.
// A local peer count is never shown in its place.
export const NODES_UNKNOWN = "Unknown"
export const REFRESH_INTERVAL_MS = 30_000
export const UPSTREAM_TIMEOUT_MS = 4_000
export const MAX_BODY_BYTES = 512 * 1024
// Data older than this is shown as "last known values", not as live.
export const MAX_LIVE_AGE_MS = 5 * 60_000
// Data older than this is not shown at all.
export const MAX_STALE_MS = 6 * 60 * 60_000
const WAIT_STEP_MS = 25
const STATS_PATH = "/api/networkinfo"

export type Stats = { blockHeight: string; hashrate: string; nodes: string }
export type NetworkStatsPayload = Stats & { updatedAt: string | null; live: boolean }
export type Env = Readonly<Record<string, string | undefined>>
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>
export type UpstreamResult = { stats: Stats; generatedAt: number }

export const EMPTY_STATS: Stats = Object.freeze({ blockHeight: UNKNOWN, hashrate: UNKNOWN, nodes: NODES_UNKNOWN })

export type FailureCategory =
  | "config"
  | "redirect"
  | "http_status"
  | "timeout"
  | "network"
  | "too_large"
  | "stream"
  | "encoding"
  | "content_type"
  | "json"
  | "upstream_status"
  | "no_values"

// Carries only a category. No URL, header, body or runtime message is kept, so
// nothing internal can leak into logs or responses.
export class StatsError extends Error {
  readonly category: FailureCategory
  constructor(category: FailureCategory) {
    super("network-stats: " + category)
    this.name = "StatsError"
    this.category = category
  }
}

function checkUrl(url: URL) {
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new StatsError("config")
  }
  return url
}

// MYT_MAINNET_EXPLORER_STATS_URL: complete HTTPS URL of the JSON endpoint.
// MYT_MAINNET_EXPLORER_URL: Explorer base URL; /api/networkinfo is appended
// unless the URL already ends with it. The Explorer HTML page is never used,
// because its hashrate card can show a historical estimate.
export function resolveStatsUrl(env: Env): URL {
  const explicit = env.MYT_MAINNET_EXPLORER_STATS_URL?.trim()
  const explorer = env.MYT_MAINNET_EXPLORER_URL?.trim() || mytConfig.links.explorerMainnet
  try {
    if (explicit) return checkUrl(new URL(explicit))
    const base = checkUrl(new URL(explorer))
    if (base.pathname.replace(/\/+$/, "").endsWith(STATS_PATH)) return base
    const dir = base.pathname.endsWith("/") ? base : new URL(base.pathname + "/", base)
    return checkUrl(new URL(STATS_PATH.slice(1), dir))
  } catch {
    throw new StatsError("config")
  }
}

export function formatNodes(value: unknown): string {
  const formatted = formatInteger(value)
  return formatted === UNKNOWN ? NODES_UNKNOWN : formatted
}

export function formatInteger(value: unknown): string {
  if (typeof value === "string") {
    const text = value.trim().replace(/^#/, "").replaceAll(",", "")
    if (!/^\d{1,16}$/.test(text)) return UNKNOWN
    value = Number(text)
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value.toLocaleString("en-US")
    : UNKNOWN
}

const HASHRATE_UNITS = ["H/s", "KH/s", "MH/s", "GH/s", "TH/s", "PH/s", "EH/s"]

export function formatHashrate(value: unknown): string {
  if (typeof value === "string") {
    const normalized = value.trim().replaceAll(",", "")
    const match = /^(\d{1,16}(?:\.\d{1,8})?)\s*([KMGTPE]?H\/?S)?$/i.exec(normalized)
    if (!match) return UNKNOWN
    if (match[2]) {
      return Number(match[1]).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " "
        + match[2].toUpperCase().replace(/\/?S$/, "/s")
    }
    value = Number(match[1])
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1e24) return UNKNOWN
  let scaled = value
  let index = 0
  while (scaled >= 1000 && index < HASHRATE_UNITS.length - 1) {
    scaled /= 1000
    index++
  }
  return scaled.toLocaleString("en-US", { maximumFractionDigits: 2 }) + " " + HASHRATE_UNITS[index]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function pick(data: Record<string, unknown>, keys: readonly string[]) {
  for (const key of keys) {
    if (Object.hasOwn(data, key) && data[key] !== undefined && data[key] !== null) return data[key]
  }
  return undefined
}

export function parseStats(text: string): Stats {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new StatsError("json")
  }
  if (!isRecord(parsed)) throw new StatsError("json")
  const status = parsed.status
  if (status === false || (typeof status === "string" && status !== "success" && status !== "OK")) {
    throw new StatsError("upstream_status")
  }
  const data = isRecord(parsed.data) ? parsed.data : parsed
  // The Explorer answers 200 / "success" even when its daemon is unreachable and
  // then repeats its last snapshot with data.current = false. Treat that as a
  // failed refresh, so the page falls back to "Last known values" and later to
  // "Stats unavailable" instead of showing frozen numbers as live.
  if (data !== parsed && (data.current === false || data.status === false)) {
    throw new StatsError("upstream_status")
  }
  const stats: Stats = {
    blockHeight: formatInteger(pick(data, ["height", "block_height", "blockHeight"])),
    hashrate: formatHashrate(pick(data, ["hash_rate", "hashrate", "network_hashrate"])),
    // Only an explicit network-wide count is accepted. Peer connection counts
    // (incoming/outgoing_connections_count) describe one node, not the network;
    // "visible_nodes" is not accepted because the Explorer used that name for
    // its local peer count plus one. Without a network-wide count the value is
    // "Unknown".
    nodes: formatNodes(pick(data, ["running_nodes", "node_count", "nodes"])),
  }
  // A node count alone is not a usable snapshot; block height or hashrate is required.
  if (stats.blockHeight === UNKNOWN && stats.hashrate === UNKNOWN) throw new StatsError("no_values")
  return stats
}

function isRedirect(response: Response) {
  return response.type === "opaqueredirect" || response.redirected || (response.status >= 300 && response.status <= 399)
}

async function discard(response: Response) {
  try {
    await response.body?.cancel()
  } catch {
    // The body is not needed; a failed cancel changes nothing.
  }
}

async function readBounded(response: Response, signal: AbortSignal): Promise<string> {
  const declared = response.headers.get("content-length")
  if (declared !== null && (!/^\d{1,15}$/.test(declared.trim()) || Number(declared) > MAX_BODY_BYTES)) {
    await discard(response)
    throw new StatsError("too_large")
  }
  if (!response.body) throw new StatsError("stream")

  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let onAbort = () => undefined as void
  // The fetch signal also aborts the body in both runtimes; racing each read
  // against it keeps the deadline even for a body source that ignores it.
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new StatsError("timeout"))
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  aborted.catch(() => undefined)

  let total = 0
  let text = ""
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await Promise.race([reader.read(), aborted])
      } catch (error) {
        throw error instanceof StatsError ? error : new StatsError(signal.aborted ? "timeout" : "stream")
      }
      if (chunk.done) break
      if (!(chunk.value instanceof Uint8Array)) throw new StatsError("stream")
      total += chunk.value.byteLength
      if (total > MAX_BODY_BYTES) throw new StatsError("too_large")
      try {
        text += decoder.decode(chunk.value, { stream: true })
      } catch {
        throw new StatsError("encoding")
      }
    }
    try {
      return text + decoder.decode()
    } catch {
      throw new StatsError("encoding")
    }
  } finally {
    signal.removeEventListener("abort", onAbort)
    reader.cancel().catch(() => undefined)
    try {
      reader.releaseLock()
    } catch {
      // Already released.
    }
  }
}

function ageMs(header: string | null) {
  if (header === null || !/^\d{1,10}$/.test(header.trim())) return 0
  return Math.min(Number(header.trim()) * 1000, MAX_STALE_MS + 1)
}

// One upstream request. The caller passes a URL that resolveStatsUrl accepted.
export async function fetchUpstreamStats(
  url: URL,
  fetchImpl: FetchLike,
  options: { now?: () => number; timeoutMs?: number } = {},
): Promise<UpstreamResult> {
  const now = options.now ?? Date.now
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? UPSTREAM_TIMEOUT_MS)
  try {
    let response: Response
    try {
      response = await fetchImpl(url.href, {
        method: "GET",
        cache: "no-store",
        redirect: "manual",
        signal: controller.signal,
        headers: { Accept: "application/json" },
      })
    } catch {
      throw new StatsError(controller.signal.aborted ? "timeout" : "network")
    }
    if (isRedirect(response)) {
      await discard(response)
      throw new StatsError("redirect")
    }
    if (!response.ok) {
      await discard(response)
      throw new StatsError("http_status")
    }
    const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() ?? ""
    if (type !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/.test(type)) {
      await discard(response)
      throw new StatsError("content_type")
    }
    const stats = parseStats(await readBounded(response, controller.signal))
    // A shared cache in front of the Explorer reports how old its copy is.
    // The timestamp shown to visitors is when the data was produced, not when
    // this request happened to read it.
    return { stats, generatedAt: now() - ageMs(response.headers.get("age")) }
  } finally {
    clearTimeout(timer)
  }
}

export type ServiceDeps = {
  fetch: FetchLike
  env: () => Env
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (category: FailureCategory | "unexpected") => void
  timeoutMs?: number
}

function defaultLog(category: string) {
  // Category only: no URL, header, body, visitor data or exception text.
  console.warn("[network-stats] upstream refresh failed: " + category)
}

export function createNetworkStatsService(deps: ServiceDeps) {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const log = deps.log ?? defaultLog
  const timeoutMs = deps.timeoutMs ?? UPSTREAM_TIMEOUT_MS
  // A claim older than this belongs to a request that was cancelled.
  const claimTimeoutMs = timeoutMs + 1_000

  // Plain data only. No promise, stream or Response is shared between requests.
  let snapshot: UpstreamResult | undefined
  let nextRefreshAt = 0
  let refreshStartedAt: number | undefined
  let lastOutcome: { ok: boolean; startedAt: number } | undefined

  function record(ok: boolean, startedAt: number) {
    if (!lastOutcome || startedAt >= lastOutcome.startedAt) lastOutcome = { ok, startedAt }
  }

  async function refresh(startedAt: number) {
    refreshStartedAt = startedAt
    try {
      const url = resolveStatsUrl(deps.env())
      const result = await fetchUpstreamStats(url, deps.fetch, { now, timeoutMs })
      if (!snapshot || result.generatedAt >= snapshot.generatedAt) snapshot = result
      record(true, startedAt)
    } catch (error) {
      record(false, startedAt)
      log(error instanceof StatsError ? error.category : "unexpected")
    } finally {
      if (refreshStartedAt === startedAt) refreshStartedAt = undefined
    }
  }

  function visibleSnapshot(at: number) {
    return snapshot && at - snapshot.generatedAt <= MAX_STALE_MS ? snapshot : undefined
  }

  function payload(at: number): NetworkStatsPayload {
    const current = visibleSnapshot(at)
    return {
      ...(current?.stats ?? EMPTY_STATS),
      updatedAt: current ? new Date(current.generatedAt).toISOString() : null,
      live: Boolean(current && lastOutcome?.ok && at - current.generatedAt <= MAX_LIVE_AGE_MS),
    }
  }

  async function get(): Promise<NetworkStatsPayload> {
    for (let pass = 0; pass < 2; pass++) {
      const at = now()
      if (refreshStartedAt !== undefined && at - refreshStartedAt > claimTimeoutMs) {
        refreshStartedAt = undefined
        nextRefreshAt = 0
      }
      if (refreshStartedAt === undefined) {
        if (at >= nextRefreshAt) {
          nextRefreshAt = at + REFRESH_INTERVAL_MS
          await refresh(at)
        }
        break
      }
      // Another request in this isolate is refreshing. With data to show,
      // answer at once; without, wait for its result by polling plain state.
      if (visibleSnapshot(at)) break
      const claim = refreshStartedAt
      while (refreshStartedAt === claim && now() - claim <= claimTimeoutMs) await sleep(WAIT_STEP_MS)
    }
    return payload(now())
  }

  return { get }
}
