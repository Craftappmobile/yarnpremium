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
// Alongside, not added to them (they are already among the orders above, or
// say so):
//   addOns     site orders added on the «Дякуємо» page (ADD_ON), from 27.10.2026
//   abandoned  checkouts left unfinished (the «Кинуті кошики» pipeline, from 19.10.2026)
//              and the buyers' orders of any source in the RECOVERY_DAYS after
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
  /** Site orders added on the «Дякуємо» page: already among the site's orders. */
  addOns: SourceSales
  abandoned: AbandonedSales
}

export interface AbandonedSales {
  firstDay: string | null
  carts: number
  value: number
  /** Carts whose buyer ordered within RECOVERY_DAYS (their first such order, not cancelled). */
  recovered: number
  recoveredValue: number
  /** Of them, ordered on the site: already among the site's orders. */
  recoveredSite: number
  recoveredSiteValue: number
  /** Managers' marks on the cards: «Купили» and «Відмова». */
  markedBought: number
  markedRefused: number
  /** Carts still waiting for the RECOVERY_DAYS to pass. */
  open: number
  months: Record<string, { carts: number; value: number; recovered: number; recoveredValue: number }>
}

interface Order {
  id: number
  grand_total?: number | null
  status_group_id?: number | null
  payment_status?: string | null
  created_at?: string | null
  manager_comment?: string | null
  client_id?: number | null
  source_id?: number | null
  buyer?: { phone?: string | null } | null
  marketing?: { utm_source?: string | null } | null
}

/** The manager comment of an add-on order (lib/keycrm-order.ts). */
const ADD_ON_MARK = "ДОПОВНЕННЯ до замовлення"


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
    addOns: emptySource(),
    abandoned: await abandonedSales(),
  }
  for (const name of Object.keys(SOURCES) as (keyof typeof SOURCES)[]) {
    for (const o of await sourceOrders(SOURCES[name])) {
      add(history[name], o)
      if (name === "site" && o.marketing?.utm_source?.toLowerCase() === "telegram") add(history.telegram, o)
      if (name === "site" && o.manager_comment?.includes(ADD_ON_MARK)) add(history.addOns, o)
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

// Abandoned checkouts. A card of the «Кинуті кошики» pipeline is «recovered»
// when an order of the same phone or KeyCRM client, of any source and not
// cancelled, was created from an hour before the card (the checkout itself was
// an hour earlier) to RECOVERY_DAYS after it. Whether a manager's message or
// the buyer alone brought them back, KeyCRM cannot tell.
//
// Redis key: sales:abandoned:<card id>  JSON CardOutcome, once the card's RECOVERY_DAYS
// are over (kept for good), so a nightly build only reads the last weeks' orders.

const ABANDONED_PIPELINE = 5
const STATUS_BOUGHT = 97
const STATUS_REFUSED = 98
const RECOVERY_DAYS = 14
/** Orders of all sources: about 2,500 a month, so the first build (every card unsettled) needs room. */
const ORDER_PAGES = 1000
const OUTCOME_KEY = (card: number) => `sales:abandoned:${card}`

interface Card {
  id: number
  products_total?: number | null
  status_id?: number | null
  created_at?: string | null
  contact?: { phone?: string | null; client_id?: number | null } | null
}
interface CardOutcome {
  order: number | null
  total: number
  site: boolean
}

const phoneKey = (p: string | null | undefined) => (p ?? "").replace(/\D/g, "").slice(-9) || null

async function abandonedSales(): Promise<AbandonedSales> {
  const r = await redis()
  const { items: cards } = await keycrmGetPages<Card>(
    "/pipelines/cards",
    { "filter[pipeline_id]": ABANDONED_PIPELINE, include: "contact" },
    MAX_PAGES,
  )
  const dated = cards.filter((c) => c.created_at)
  const known = dated.length
    ? ((await r.mGet(dated.map((c) => OUTCOME_KEY(c.id)))) as (string | null)[])
    : []
  const outcomes = new Map<number, CardOutcome>()
  dated.forEach((c, i) => known[i] && outcomes.set(c.id, JSON.parse(known[i]!) as CardOutcome))

  // Orders for the cards not settled yet: from an hour before the oldest of them.
  const unsettled = dated.filter((c) => !outcomes.has(c.id))
  let orders: Order[] = []
  if (unsettled.length) {
    const from = Math.min(...unsettled.map((c) => Date.parse(c.created_at!))) - 3600_000
    const day = (t: number) => new Date(t).toISOString().slice(0, 10)
    // Up to tomorrow: the upper date may be read as its midnight.
    orders = (
      await keycrmGetPages<Order>(
        "/order",
        { include: "buyer", "filter[created_between]": `${day(from)},${day(Date.now() + 86400_000)}` },
        ORDER_PAGES,
      )
    ).items
  }
  const now = Date.now()
  for (const c of unsettled) {
    const t = Date.parse(c.created_at!)
    const phone = phoneKey(c.contact?.phone)
    const client = c.contact?.client_id ?? null
    const match = orders
      .filter((o) => {
        if (!o.created_at || o.status_group_id === CANCELLED_GROUP) return false
        const at = Date.parse(o.created_at)
        if (at < t - 3600_000 || at > t + RECOVERY_DAYS * 86400_000) return false
        return (phone !== null && phoneKey(o.buyer?.phone) === phone) || (client !== null && o.client_id === client)
      })
      .sort((a, b) => Date.parse(a.created_at!) - Date.parse(b.created_at!))[0]
    const outcome: CardOutcome = match
      ? { order: match.id, total: Number(match.grand_total) || 0, site: match.source_id === SOURCES.site }
      : { order: null, total: 0, site: false }
    outcomes.set(c.id, outcome)
    // Settled for good once an order is found or the days are over.
    if (match || now > t + (RECOVERY_DAYS + 1) * 86400_000) await r.set(OUTCOME_KEY(c.id), JSON.stringify(outcome))
  }

  const a: AbandonedSales = {
    firstDay: null,
    carts: 0,
    value: 0,
    recovered: 0,
    recoveredValue: 0,
    recoveredSite: 0,
    recoveredSiteValue: 0,
    markedBought: 0,
    markedRefused: 0,
    open: 0,
    months: {},
  }
  for (const c of dated) {
    const day = kyivMonthDay(c.created_at!)
    const value = Number(c.products_total) || 0
    const m = (a.months[day.slice(0, 7)] ??= { carts: 0, value: 0, recovered: 0, recoveredValue: 0 })
    if (!a.firstDay || day < a.firstDay) a.firstDay = day
    a.carts++
    a.value += value
    m.carts++
    m.value += value
    if (c.status_id === STATUS_BOUGHT) a.markedBought++
    if (c.status_id === STATUS_REFUSED) a.markedRefused++
    const o = outcomes.get(c.id)
    if (o?.order) {
      a.recovered++
      a.recoveredValue += o.total
      m.recovered++
      m.recoveredValue += o.total
      if (o.site) {
        a.recoveredSite++
        a.recoveredSiteValue += o.total
      }
    } else if (now < Date.parse(c.created_at!) + RECOVERY_DAYS * 86400_000) a.open++
  }
  return a
}
