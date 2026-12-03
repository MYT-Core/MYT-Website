// Guards for the deployment configuration. These protect production routing
// and the dependency build policy against accidental edits.
import { readFileSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { parseJsonc } from "./jsonc"

const root = fileURLToPath(new URL("..", import.meta.url))
const read = (path: string) => readFileSync(root + path, "utf8")
const wrangler = parseJsonc(read("wrangler.jsonc")) as Record<string, unknown>
const pkg = JSON.parse(read("package.json")) as {
  packageManager: string
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
  scripts: Record<string, string>
}

describe("wrangler.jsonc", () => {
  it("deploys to the existing production Worker only", () => {
    expect(wrangler.name).toBe("myt-website")
    // Named environments deploy to separate Workers ("myt-website-<env>").
    expect(wrangler).not.toHaveProperty("env")
    expect(wrangler).not.toHaveProperty("account_id")
  })

  it("does not manage routes or custom domains (dashboard routes stay untouched)", () => {
    expect(wrangler).not.toHaveProperty("routes")
    expect(wrangler).not.toHaveProperty("route")
    expect(read("wrangler.jsonc")).not.toMatch(/"custom_domain"\s*:/)
    expect(read("wrangler.jsonc")).not.toMatch(/"zone_(name|id)"\s*:/)
  })

  it("keeps workers.dev, preview URLs and dashboard variables explicit", () => {
    expect(wrangler.workers_dev).toBe(true)
    expect(wrangler.preview_urls).toBe(true)
    expect(wrangler.keep_vars).toBe(true)
    expect(wrangler).not.toHaveProperty("vars")
  })

  it("uses the OpenNext output and the production compatibility settings", () => {
    expect(wrangler.main).toBe(".open-next/worker.js")
    expect(wrangler.assets).toEqual({ directory: ".open-next/assets", binding: "ASSETS" })
    expect(wrangler.compatibility_date).toBe("2026-11-29")
    expect(wrangler.compatibility_flags).toEqual(["nodejs_compat", "global_fetch_strictly_public"])
  })

  it("needs no paid or stateful resources", () => {
    for (const key of ["r2_buckets", "kv_namespaces", "durable_objects", "d1_databases", "queues", "images", "services"]) {
      expect(wrangler).not.toHaveProperty(key)
    }
  })
})

describe("dependency policy", () => {
  it("approves install scripts for esbuild and workerd only", () => {
    const workspace = read("pnpm-workspace.yaml")
    const block = /^allowBuilds:\n((?:[ \t]+.*\n?)+)/m.exec(workspace.replace(/\r\n/g, "\n"))
    expect(block).not.toBeNull()
    const entries = block![1].split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
    expect(entries).toEqual(["esbuild: true", "workerd: true"])
    expect(workspace).not.toMatch(/dangerouslyAllowAllBuilds|onlyBuiltDependencies|neverBuiltDependencies/)
  })

  it("pins deployment and runtime dependencies exactly", () => {
    const pinned = {
      ...pkg.dependencies,
      wrangler: pkg.devDependencies.wrangler,
      "@opennextjs/cloudflare": pkg.devDependencies["@opennextjs/cloudflare"],
      esbuild: pkg.devDependencies.esbuild,
      miniflare: pkg.devDependencies.miniflare,
      vitest: pkg.devDependencies.vitest,
      vite: pkg.devDependencies.vite,
    }
    for (const [name, version] of Object.entries(pinned)) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+(-[\w.]+)?$/)
    }
    expect(pkg.devDependencies.wrangler).toBe("4.170.0")
    expect(pkg.devDependencies["@opennextjs/cloudflare"]).toBe("1.20.19")
    expect(pkg.dependencies.next).toBe("16.4.6")
    expect(pkg.dependencies.react).toBe("19.3.1")
    expect(pkg.packageManager).toBe("pnpm@11.25.0")
    expect(read("pnpm-lock.yaml")).toMatch(/'@opennextjs\/aws@4\.2\.1'/)
  })

  it("contains no analytics or tracking package", () => {
    const all = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
    expect(all.filter((name) => /analytics|tracking|gtag|segment|posthog|plausible|sentry/i.test(name))).toEqual([])
    expect(read("app/layout.tsx")).not.toMatch(/@vercel\/analytics|<Analytics/)
  })

  it("keeps the Node.js build path", () => {
    expect(pkg.scripts.build).toBe("next build")
    expect(pkg.scripts.start).toBe("next start")
    expect(pkg.scripts["cf:build"]).toBe("opennextjs-cloudflare build")
    expect(pkg.scripts["cf:deploy"]).toBe("opennextjs-cloudflare deploy")
    expect(pkg.scripts["cf:upload"]).toBe("opennextjs-cloudflare upload")
    expect(read(".node-version").trim()).toBe("24.22.1")
  })
})

describe("statistics fetch policy", () => {
  it("uses redirect: manual and never follow or error", () => {
    const source = read("lib/network-stats.ts")
    expect(source).toMatch(/redirect: "manual"/)
    expect(source).not.toMatch(/redirect:\s*"(follow|error)"/)
    expect(read("app/api/network-stats/route.ts")).not.toMatch(/redirect:/)
  })
})

describe("security headers", () => {
  it("applies the next.config.mjs headers to static assets via public/_headers", async () => {
    const config = (await import(pathToFileURL(root + "next.config.mjs").href)).default
    const rules = await config.headers() as { source: string; headers: { key: string; value: string }[] }[]
    const common = rules.find((rule) => rule.source === "/:path*")!.headers
    const csp = rules.find((rule) => rule.headers.some((h) => h.key === "Content-Security-Policy"))!.headers[0].value

    const text = read("public/_headers").replace(/\r\n/g, "\n")
    const sections = new Map<string, string[]>()
    let current = ""
    for (const line of text.split("\n")) {
      if (!line.trim() || line.startsWith("#")) continue
      if (!/^\s/.test(line)) sections.set((current = line.trim()), [])
      else sections.get(current)!.push(line.trim())
    }
    const all = sections.get("/*")!
    for (const { key, value } of common) expect(all).toContain(key + ": " + value)
    expect(all).toContain("Content-Security-Policy: " + csp)
    expect(sections.get("/*.pdf")).toEqual(["! Content-Security-Policy"])
    expect(sections.get("/_next/static/*")).toEqual(["Cache-Control: public,max-age=31536000,immutable"])
  })
})
