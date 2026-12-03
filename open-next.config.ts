import { defineCloudflareConfig } from "@opennextjs/cloudflare"
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache"

// The site has no ISR or on-demand revalidation: pages are prerendered at
// build time and /api/network-stats is dynamic. Prerendered pages are read from
// the Workers static assets of the same deployment, so no R2 bucket, KV
// namespace, Durable Object or queue is needed (Workers Free compatible).
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
})
