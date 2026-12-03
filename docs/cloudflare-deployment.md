# Cloudflare Workers deployment

The website runs on Cloudflare Workers (Free plan) as the Worker
`myt-website`, built with [OpenNext](https://opennext.js.org/cloudflare).
Node.js hosting (`pnpm build` + `pnpm start`) keeps working unchanged.

## Pinned toolchain

| Tool | Version | Where |
| --- | --- | --- |
| Node.js | 24.22.1 | `.node-version` (Workers Builds reads it) |
| pnpm | 11.25.0 | `packageManager` in `package.json` |
| Next.js / React | 16.4.6 / 19.3.1 | `dependencies` |
| wrangler | 4.170.0 | `devDependencies` |
| @opennextjs/cloudflare | 1.20.19 (brings @opennextjs/aws 4.2.1) | `devDependencies` |
| compatibility date | 2026-11-29 | `wrangler.jsonc` |

All versions are exact; `pnpm-lock.yaml` is authoritative.

## Dependency install scripts

pnpm 11 blocks install scripts of dependencies unless they are approved.
`pnpm-workspace.yaml` approves exactly two packages:

- `esbuild`: installs its platform binary (bundler used by OpenNext and wrangler)
- `workerd`: installs the Workers runtime binary (wrangler, miniflare)

No other package may run install scripts. `test/cloudflare-config.test.ts`
fails if the list changes. This replaces the temporary dashboard workaround
that appended `allowBuilds` to `pnpm-workspace.yaml` during the build.

## Workers Builds (dashboard) settings

Workers & Pages → `myt-website` → Settings → Build:

| Setting | Value |
| --- | --- |
| Root directory | `/` |
| Build command | `pnpm run cf:build` |
| Deploy command | `pnpm run cf:deploy` |
| Non-production branch deploy command (if enabled) | `pnpm run cf:upload` |

Workers Builds runs `pnpm install --frozen-lockfile` itself before the build
command.

**Remove the temporary workaround** from the build command:
`printf '\nallowBuilds:\n  esbuild: true\n  workerd: true\n' >> pnpm-workspace.yaml && ...`.
With the repository configuration it would append a second `allowBuilds` key
and the YAML file would no longer parse; the build fails (nothing is
deployed). Change the build command at the moment this configuration reaches
`main`, because a merge to `main` triggers a production build and deploy.

`cf:deploy` runs `opennextjs-cloudflare deploy`, which copies the prerendered
pages into the static assets (`cdn-cgi/_next_cache`) and then runs
`wrangler deploy`. A bare `npx wrangler deploy` detects OpenNext and delegates
to the same command.

Local equivalents:

```sh
pnpm install --frozen-lockfile
pnpm run cf:build      # OpenNext build into .open-next/
pnpm run cf:preview    # local Workers runtime (workerd) on http://localhost:8787
pnpm run cf:dry-run    # bundle and size check, no upload
```

OpenNext does not support native Windows builds (symlinks); use Linux, macOS
or WSL with Node.js 24.

## Production routing (do not change by accident)

Production uses **Worker Routes**, managed in the dashboard:

- `myt-coin.com/*` → `myt-website`
- `www.myt-coin.com/*` → `myt-website`

with proxied `AAAA 100::` placeholder records. `wrangler.jsonc` deliberately
contains no `routes`, `route` or custom domains. Behaviour of wrangler 4.170.0
(`triggersDeploy`):

- routes omitted: the routes API is not called; existing routes stay as they are.
- routes present: `PUT /workers/scripts/myt-website/routes` replaces **all**
  routes of the Worker with the listed ones; a `custom_domain: true` entry
  would create a Custom Domain and DNS record.
- `workers_dev` omitted: defaults to `true` without routes in the file and to
  `false` with routes, and wrangler then disables the workers.dev URL. It is set
  explicitly to `true` (current state:
  `myt-website.myt-infrastructure.workers.dev` is reachable).
- `preview_urls` omitted: wrangler sends no value and preview URLs follow
  `workers_dev`. It is set explicitly to `true`, the value the automatic
  deployment produced. Check Settings → Domains & Routes → Preview URLs before
  the first deploy; set it to `false` in `wrangler.jsonc` if they are disabled
  there today.
- `vars` omitted with `keep_vars: true`: plain-text and JSON variables set in
  the dashboard are kept. Without `keep_vars`, a deploy deletes them. Secrets
  are always kept.
- `name` must stay `myt-website`; another name, or a named `env` section,
  deploys a different Worker. `test/cloudflare-config.test.ts` guards all of
  the above.

Moving to Custom Domains is possible but is a separate migration that needs
explicit approval (it replaces the AAAA placeholder records and the routes).

## Bindings and storage

Only the static assets binding `ASSETS` is used. Prerendered pages are read
from the static assets of the same deployment
(`staticAssetsIncrementalCache`); there is no ISR or revalidation. No R2, KV,
D1, Durable Objects, Queues or Images bindings are needed. If the automatic
migration created an R2 bucket `myt-website-opennext-cache` or an Images
binding, the new configuration no longer binds them; the bucket itself is not
deleted.

Workers Logs (`observability`) is not set in `wrangler.jsonc`, so a deploy
does not change the dashboard setting.

## Runtime configuration

| Variable | Meaning |
| --- | --- |
| `MYT_MAINNET_EXPLORER_STATS_URL` | Complete HTTPS URL of the statistics JSON endpoint (optional) |
| `MYT_MAINNET_EXPLORER_URL` | Explorer base URL; `/api/networkinfo` is appended (optional) |

Default: `https://explorer.myt-coin.com/api/networkinfo`. URLs must be HTTPS
without credentials, query string or fragment. The Explorer HTML page is not
used. Variables are read at request time from the Worker's variables (OpenNext
exposes them as `process.env`).

## Security headers

`next.config.mjs` sets the headers for responses of the Next.js server.
Files served directly by Workers static assets (`/_next/static/*`, images,
PDFs) never reach that code, so `public/_headers` repeats the same headers for
them (PDFs without CSP, as in `next.config.mjs`). Keep both files in sync; a
test compares them. Under Node.js hosting `public/_headers` is only a static
file without effect.

## Verification after an approved deploy

```sh
curl -sS https://myt-coin.com/api/network-stats
curl -sS https://www.myt-coin.com/api/network-stats
curl -sS -D - -o /dev/null https://myt-coin.com/
curl -sS -D - -o /dev/null https://myt-coin.com/MYT_Whitepaper_v1.5.pdf
curl -sS -D - -o /dev/null https://myt-coin.com/myt_logo.png
curl -sS -D - -o /dev/null https://explorer.myt-coin.com/api/networkinfo
curl -sS -o /dev/null -w '%{http_code}\n' https://explorer.myt-coin.com/
curl -sS -o /dev/null -w '%{http_code}\n' https://testnet-explorer.myt-coin.com/
```

`/api/network-stats` must show the current block height and hashrate.
`live` is `true` only when the data is at most five minutes old. If the
Explorer response carries a large `Age` header (shared cache), the site shows
the values as "Last known values" with their real time.

## Rollback

1. Dashboard: Workers & Pages → `myt-website` → Deployments → select the
   previous version → Rollback (or `wrangler rollback <version-id>`).
   A rollback changes the Worker code only; routes, DNS and variables stay.
2. Revert the merge commit on `main` with a new commit (no force push). Before
   that, restore the previous dashboard build command, because the reverted
   tree has no `allowBuilds` entries.
