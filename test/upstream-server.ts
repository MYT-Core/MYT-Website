// Local HTTP upstream used by the Node.js and Workers runtime tests. Each path
// produces one upstream behaviour; hits are counted per path so a test can
// prove that a redirect target was never requested.
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { explorerBody } from "./helpers"

export type Upstream = { origin: string; hits: Map<string, number>; close: () => Promise<void> }

export async function startUpstream(): Promise<Upstream> {
  const hits = new Map<string, number>()
  const sockets = new Set<import("node:net").Socket>()
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname
    hits.set(path, (hits.get(path) ?? 0) + 1)
    const redirect = /^\/redirect\/(\d{3})$/.exec(path)
    if (redirect) {
      res.writeHead(Number(redirect[1]), { location: "/redirect-target" })
      return res.end()
    }
    switch (path) {
      case "/ok":
      case "/redirect-target":
        res.writeHead(200, { "content-type": "application/json" })
        return res.end(JSON.stringify(explorerBody))
      case "/slow-ok":
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify(explorerBody))
        }, 150)
        return
      case "/status/403":
      case "/status/429":
      case "/status/500":
        res.writeHead(Number(path.slice(-3)), { "content-type": "application/json" })
        return res.end("{}")
      case "/stall-headers":
        return // never answers
      case "/stall-once":
        if (hits.get(path) === 1) return // first request never answers
        res.writeHead(200, { "content-type": "application/json" })
        return res.end(JSON.stringify(explorerBody))
      case "/stall-body":
        res.writeHead(200, { "content-type": "application/json" })
        res.write("{\"data\":{")
        return // never finishes
      case "/interrupt":
        res.writeHead(200, { "content-type": "application/json", "content-length": "4096" })
        res.write("{\"data\":{\"height\":353390,")
        setTimeout(() => res.socket?.destroy(), 20)
        return
      case "/oversized": {
        res.writeHead(200, { "content-type": "application/json" })
        const chunk = " ".repeat(64 * 1024)
        for (let i = 0; i < 10; i++) res.write(chunk)
        return res.end("{}")
      }
      case "/invalid-utf8":
        res.writeHead(200, { "content-type": "application/json" })
        return res.end(Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]))
      case "/html":
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        return res.end("<div class=\"stat-card\"><div class=\"stat-title\">Block</div><div class=\"stat-value\">1</div></div>")
      case "/malformed":
        res.writeHead(200, { "content-type": "application/json" })
        return res.end("{\"data\":")
      case "/invalid-numbers":
        res.writeHead(200, { "content-type": "application/json" })
        return res.end("{\"data\":{\"height\":-5,\"hash_rate\":\"fast\"},\"status\":\"success\"}")
      case "/no-nodes":
        res.writeHead(200, { "content-type": "application/json" })
        return res.end(JSON.stringify({ data: { height: 1234, hash_rate: 16110 }, status: "success" }))
      default:
        res.writeHead(404)
        return res.end()
    }
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    origin: "http://127.0.0.1:" + port,
    hits,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resolve())
    }),
  }
}
