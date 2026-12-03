# MYT website

Use Node.js 22 or newer and the pnpm version declared in package.json.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm dev
```

Run pnpm build for a production build and pnpm start for a Node deployment.
Run pnpm test for the regression tests (Node.js and Cloudflare workerd).

Production runs on Cloudflare Workers via OpenNext. Build, deploy, routing
and rollback are described in docs/cloudflare-deployment.md.

The downloads in lib/myt-config.ts bind each binary to the exact Mainnet tag
and SHA-256 digest. Update the tag, both asset names, and both verified digests
together when publishing new Core binaries.

The statistics route (lib/network-stats.ts) reads the Mainnet Explorer JSON
endpoint https://explorer.myt-coin.com/api/networkinfo. The server-side
MYT_MAINNET_EXPLORER_STATS_URL can replace it with another complete HTTPS URL;
MYT_MAINNET_EXPLORER_URL is treated as the Explorer base URL and
/api/networkinfo is appended. The Explorer HTML page is not used. Accepted JSON
fields include height, hash_rate and running_nodes, optionally under data.
Redirects are rejected, never followed. Upstream data is refreshed at most every
30 seconds, shown as live only when it is at most five minutes old (a shared
cache's Age header counts), and dropped after six hours.
If the upstream does not provide a node count, the UI leaves that value unknown;
peer counts are not presented as a network-wide node count.
