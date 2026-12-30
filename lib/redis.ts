// Server-only Redis connection (REDIS_URL comes from the Vercel Redis integration).
// One client per function instance, reused across invocations.
//
// Between invocations Vercel freezes the instance, and the connection can die
// without either side noticing. A command written to such a connection waits
// for a reply that never comes: a page render hung until the 300 s function
// limit (/product/МО383-2, 30.12.2026). So a connection that sat unused is
// pinged first and replaced if it doesn't answer, and a socket that hears
// nothing for SOCKET_TIMEOUT_MS is closed, failing its commands, as a backstop.

import { createClient } from "redis"

type Client = ReturnType<typeof createClient>

/** A connection unused for this long is checked before it is used again. */
const STALE_MS = 20_000
const PING_TIMEOUT_MS = 1500
/** Pings keep a live connection busy, so only a dead one goes this long without data. */
const PING_INTERVAL_MS = 10_000
const SOCKET_TIMEOUT_MS = 30_000

let client: Promise<Client> | null = null
let lastUsed = 0
let checking: Promise<void> | null = null

export function redisConfigured(): boolean {
  return Boolean(process.env.REDIS_URL)
}

function connect(): Promise<Client> {
  const c = createClient({
    url: process.env.REDIS_URL,
    pingInterval: PING_INTERVAL_MS,
    socket: {
      // Fail fast instead of retrying forever, so a Redis outage can't hang a page render.
      connectTimeout: 5000,
      socketTimeout: SOCKET_TIMEOUT_MS,
      reconnectStrategy: (retries) => (retries > 3 ? new Error("Redis unreachable") : Math.min(retries * 200, 1000)),
    },
  })
  // A dropped connection reconnects by itself; log instead of crashing the function.
  c.on("error", (e) => console.error("[redis]", e.message))
  const connecting: Promise<Client> = c.connect().catch((e) => {
    if (client === connecting) client = null
    throw e
  })
  return connecting
}

/** Drops the connection if it doesn't answer a PING in time; the next call opens a new one. */
async function checkStale(stale: Promise<Client>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const alive = await Promise.race([
    stale.then((c) => c.ping()).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), PING_TIMEOUT_MS)
    }),
  ]).catch(() => false)
  clearTimeout(timer)
  if (alive || client !== stale) return
  console.warn("[redis] idle connection did not answer, reconnecting")
  client = null
  stale.then((c) => c.destroy()).catch(() => {})
}

export async function redis(): Promise<Client> {
  if (client && Date.now() - lastUsed > STALE_MS) {
    // Concurrent calls share one check.
    checking ??= checkStale(client).finally(() => {
      checking = null
    })
    await checking
  }
  lastUsed = Date.now()
  client ??= connect()
  return client
}
