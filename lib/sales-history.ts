// All the shop's sales from the site and Telegram since the first order, from
// KeyCRM's order history, for /admin/assistant and /admin/telegram. The
// pages' own daily counters (lib/assistant/stats.ts, lib/telegram-stats.ts)
// only start in October 2026; KeyCRM has every order before that.
//
// Counted by the order's KeyCRM source, so no order is counted twice:
//   site      «yarnpremium» (8): orders placed on this site; of them, `telegram` came by a
//             link from the channel or the bot (utm_source=telegram, tagged from 4.11.2026)
//   chat      «Телеграм номерний» (5): orders the managers took in Telegram chats
//   oldSite   «Сайт» (4): the shop's previous site, until September 2025
// By the month the order was created (Kyiv time), at its total; cancelled and
// returned orders (KeyCRM status group 6) apart.
//
// Redis key: sales:history  JSON SalesHistory, rebuilt by app/api/cron/sales-history
// once a day (about a dozen KeyCRM pages) and kept until the next build.

import { after } from "next/server"
import { keycrmBackground, keycrmGetPages } from "@/lib/keycrm"
import { redis } from "@/lib/redis"

const KEY = "sales:history"
const SOURCES = { site: 8, chat: 5, oldSite: 4 } as const
/** A KeyCRM source, or `telegram`: the site orders that came by a Telegram link. */
export type SalesSource = keyof typeof SOURCES | "telegram"
const CANCELLED_GROUP = 6
/** 50 orders a page: room for 5,000 orders of a source. */
const MAX_PAGES = 100

export interface MonthSales {
  orders: number
  revenue: number
  cancelled: number
  cancelledValue: number
}

export interface SourceSales extends MonthSales {
  firstDay: string | null
  /** Placed, not cancelled, and not yet paid in full. */
  unpaid: number
  /** YYYY-MM → that month's figures. */
  months: Record<string, MonthSales>
}

export interface SalesHistory {
  builtAt: string
  site: SourceSales
  chat: SourceSales
  oldSite: SourceSales
  /** Site orders that came by a Telegram link. */
  telegram: SourceSales
}

interface Order {
  id: number
  grand_total?: number | null
  status_group_id?: number | null
  payment_status?: string | null
  created_at?: string | null
  marketing?: { utm_source?: string | null } | null
}

const kyivMonthDay = (iso: string) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Kyiv" }).format(new Date(iso))

function emptySource(): SourceSales {
  return { orders: 0, revenue: 0, cancelled: 0, cancelledValue: 0, firstDay: null, unpaid: 0, months: {} }
}

function add(s: SourceSales, o: Order) {
  if (!o.created_at) return
  const day = kyivMonthDay(o.created_at)
  const month = (s.months[day.slice(0, 7)] ??= { orders: 0, revenue: 0, cancelled: 0, cancelledValue: 0 })
  const total = Number(o.grand_total) || 0
  if (!s.firstDay || day < s.firstDay) s.firstDay = day
  if (o.status_group_id === CANCELLED_GROUP) {
    s.cancelled++
    s.cancelledValue += total
    month.cancelled++
    month.cancelledValue += total
    return
  }
  s.orders++
  s.revenue += total
  month.orders++
  month.revenue += total
  if (o.payment_status !== "paid" && o.payment_status !== "overpaid") s.unpaid++
}

async function sourceOrders(source: number): Promise<Order[]> {
  const { items } = await keycrmGetPages<Order>(
    "/order",
    { "filter[source_id]": source, include: "marketing" },
    MAX_PAGES,
  )
  return items
}

/** Reads every order of the three sources from KeyCRM and stores the totals. */
export async function buildSalesHistory(): Promise<SalesHistory> {
  const history: SalesHistory = {
    builtAt: new Date().toISOString(),
    site: emptySource(),
    chat: emptySource(),
    oldSite: emptySource(),
    telegram: emptySource(),
  }
  for (const name of Object.keys(SOURCES) as (keyof typeof SOURCES)[]) {
    for (const o of await sourceOrders(SOURCES[name])) {
      add(history[name], o)
      if (name === "site" && o.marketing?.utm_source?.toLowerCase() === "telegram") add(history.telegram, o)
    }
  }
  await (await redis()).set(KEY, JSON.stringify(history))
  return history
}

/** The last built history, or null before the first build. */
export async function readSalesHistory(): Promise<SalesHistory | null> {
  const raw = await (await redis()).get(KEY)
  return raw ? (JSON.parse(raw) as SalesHistory) : null
}

/** The sum of the given sources' months, chronological, empty months between included. */
export function monthlyRows(h: SalesHistory, sources: SalesSource[]) {
  const months = new Set<string>()
  for (const s of sources) for (const m of Object.keys(h[s].months)) months.add(m)
  if (months.size === 0) return []
  const sorted = [...months].sort()
  const all: string[] = []
  for (let m = sorted[0]; m <= sorted[sorted.length - 1]; ) {
    all.push(m)
    const [y, mo] = m.split("-").map(Number)
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`
  }
  return all.map((m) => ({
    month: m,
    bySource: sources.map((s) => h[s].months[m] ?? { orders: 0, revenue: 0, cancelled: 0, cancelledValue: 0 }),
  }))
}

const BUILDING_KEY = "sales:history:building"
const STALE_MS = 26 * 3600_000

/**
 * For the statistics pages: the stored history, and if there is none yet or
 * the nightly build was missed, a fresh build after the response (one at a time).
 */
export async function salesHistoryForPage(): Promise<SalesHistory | null> {
  const history = await readSalesHistory().catch(() => null)
  if (!history || Date.now() - new Date(history.builtAt).getTime() > STALE_MS) {
    const r = await redis()
    if (await r.set(BUILDING_KEY, "1", { NX: true, EX: 600 }).catch(() => null)) {
      after(async () => {
        try {
          await keycrmBackground(buildSalesHistory)
        } catch (e) {
          console.error("[sales-history]", (e as Error).message)
        } finally {
          await r.del(BUILDING_KEY).catch(() => {})
        }
      })
    }
  }
  return history
}
