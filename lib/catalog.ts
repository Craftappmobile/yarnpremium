// Server-only catalog: a snapshot of the KeyCRM catalog kept in Redis.
//
// KeyCRM is the source of truth. `syncCatalog()` (run by the cron route) reads
// every non-archived offer from KeyCRM and replaces the snapshot; pages read the
// snapshot, never KeyCRM itself, because a full read (~110 requests) takes a
// couple of minutes under KeyCRM's rate limit (lib/keycrm.ts).
//
// Redis keys:
//   catalog:products   hash  sku -> Product JSON (stock as of the last sync)
//   catalog:stock      hash  sku -> available quantity (live; stock webhooks update it)
//   catalog:stock_at   hash  sku -> ms timestamp of the last webhook stock update
//   catalog:offer_sku  hash  KeyCRM offer id -> sku (webhooks may name offers by id only)
//   catalog:image_color hash photo URL -> yarn colour worked out from it (kept across syncs)
//   catalog:videos     hash  sku -> videos from Google Drive (lib/product-videos.ts)
//   catalog:photos     hash  sku -> JSON list of photo URLs sent through the Telegram photo
//                      channel (lib/telegram-photos.ts); shown instead of KeyCRM's, kept across syncs
//   catalog:sku_product hash sku -> JSON {offerId, productId, offers}: every non-archived
//                      KeyCRM offer, sold here or not, and how many offers its product has
//   catalog:meta       JSON  report of the last sync
//   catalog:lock       lock  held while a sync runs

import type { Product } from "@/components/shop/data"
import type { YarnColor } from "@/lib/image-color"
import { familyFromName } from "@/components/shop/yarn-colors"
import { type KeycrmUsage, keycrmBackground, keycrmGetAll, keycrmGetPages } from "@/lib/keycrm"
import { redis, redisConfigured } from "@/lib/redis"
import { type DriveVideoReport, KEY_VIDEOS, driveVideosConfigured, matchDriveVideos } from "@/lib/product-videos"
import { runningPromosKey, withPromo } from "@/lib/promo"

const KEY_PRODUCTS = "catalog:products"
const KEY_STOCK = "catalog:stock"
const KEY_STOCK_AT = "catalog:stock_at"
const KEY_OFFER_SKU = "catalog:offer_sku"
const KEY_META = "catalog:meta"
const KEY_LOCK = "catalog:lock"
const KEY_IMAGE_COLOR = "catalog:image_color"
const KEY_PHOTOS = "catalog:photos"
const KEY_SKU_PRODUCT = "catalog:sku_product"
/** KeyCRM keeps at most 6 photos per product, the first one being the main one. */
export const MAX_PHOTOS = 6

/** Photo colours are worked out after KeyCRM is read, until this long after the sync started. */
const COLOR_DEADLINE_MS = 200_000
const COLOR_CONCURRENCY = 8
/** A photo that couldn't be read is tried again after a day. */
const COLOR_RETRY_MS = 24 * 3600_000
/** Names and categories that mean a multicoloured yarn, whatever the photo shows. */
const MULTI_NAME = /мульти|секційн|принт|омбре|градієнт|шкарпетков/i

/** KeyCRM categories that are not sold on the site (compared case-insensitively). */
const EXCLUDED_CATEGORIES = ["стікери", "палітри", "подарунковий сертифікат", "спиці", "засоби для прання"]
const SALE_CATEGORY = "акційний товар"
/** Grams: the minimum is 100 g for every yarn, cashmere too (it was 50 g until 10.12.2026), then ±50 g. */
const GRAM_MIN = 100
const GRAM_STEP = 50
/**
 * A spool end under the minimum (someone sold too much of it) is sold whole,
 * from 50 g (39 g for cashmere); less is taken for a warehouse mistake and
 * stays off the site.
 */
const GRAM_REMNANT_MIN = 50
const CASHMERE_GRAM_REMNANT_MIN = 39
const DESCRIPTION_MAX = 1000
/**
 * KeyCRM custom fields shown on the product page, when filled in. Only these:
 * other fields may be internal. The first is about the yarn, the rest describe
 * the knitted sample (the sample video's card shows them).
 */
export const SPEC_FIELDS = ["Склад", "Складання", "Спиці", "Щільність", "Візерунок"]

/** Cashmere (its spool ends are sold from 39 g): its category says so, or for sale items its name starts with it. */
function isCashmere(name: string, category: string): boolean {
  const cat = category.toLowerCase()
  if (cat.includes("кашемір")) return true
  const n = name.trim().toLowerCase()
  return cat === SALE_CATEGORY && (n.startsWith("кашемір") || n.includes("кашемір шовк"))
}

/** KeyCRM sometimes serves images through a "/remote?url=" proxy; use the original URL. */
function imageUrl(url: unknown): string {
  if (typeof url !== "string" || !url) return ""
  const i = url.indexOf("/remote?url=")
  if (i === -1) return url
  return decodeURIComponent(url.slice(i + "/remote?url=".length).split("&")[0])
}

function customFields(product: any): Record<string, string> {
  const out: Record<string, string> = {}
  for (const cf of product?.custom_fields ?? []) {
    const value = Array.isArray(cf.value) ? cf.value.join(", ") : cf.value
    if (cf.name && value !== null && value !== undefined && String(value).trim()) out[cf.name] = String(value).trim()
  }
  return out
}

function toProduct(offer: any, product: any, fields: Record<string, string>, category: string): Product {
  const name = String(product.name ?? "").trim()
  // "Г" now and then in KeyCRM: still grams.
  const rawUnit = String(product.unit_type ?? "").trim() || "шт"
  const unit = rawUnit.toLowerCase() === "г" ? "г" : rawUnit
  const images = [offer.thumbnail_url, product.thumbnail_url, ...(product.attachments_data ?? [])]
    .map(imageUrl)
    .filter((u, i, all) => u && all.indexOf(u) === i)
  return {
    id: offer.sku,
    offerId: offer.id,
    name,
    description: String(product.description ?? "").trim().slice(0, DESCRIPTION_MAX),
    price: Number(offer.price ?? product.price ?? 0),
    priceUnit: unit,
    image: images[0] ?? "",
    images: images.slice(0, 6),
    category,
    sku: offer.sku,
    // quantity is the total over all warehouses; in_reserve is held by open orders.
    stock: Math.max(0, Math.floor(Number(offer.quantity ?? 0) - Math.max(0, Number(offer.in_reserve ?? 0)))),
    color: fields["Колір"] ?? "",
    length: Number.parseInt(fields["Метраж"] ?? "", 10) || 0,
    brand: fields["Виробник"] ?? "",
    article: fields["Артикул"] ?? "",
    specs: SPEC_FIELDS.flatMap((field) => {
      // Matched whatever the case, so «щільність» in KeyCRM counts too.
      const value = Object.entries(fields).find(([k]) => k.trim().toLowerCase() === field.toLowerCase())?.[1]
      return value ? [{ name: field, value: value.slice(0, 200) }] : []
    }),
    ...quantityLimits(name, category, unit),
  }
}

/** Minimum and step, from the selling rules in this file. */
function quantityLimits(name: string, category: string, unit: string): Pick<Product, "minQty" | "step"> {
  if (unit !== "г") return { minQty: 1, step: 1 }
  return { minQty: GRAM_MIN, step: GRAM_STEP }
}

export interface SyncReport {
  ran: boolean
  reason?: string
  startedAt?: string
  seconds?: number
  products?: number
  inStock?: number
  skipped?: { noSku: string[]; excludedCategory: number; archived: number; noProduct: number }
  /** Offers' quantity/in_reserve compared with /offers/stocks for one page, to confirm their meaning. */
  stockCheck?: { compared: number; quantityMismatches: number; reserveMismatches: number; examples: unknown[] }
  /** Photo colours: known after this sync, worked out now, unreadable, left for the next sync. */
  colors?: { known: number; computed: number; failed: number; pending: number }
  /** Product videos found in Google Drive, or why they couldn't be read (the previous ones are kept then). */
  videos?: DriveVideoReport | { error: string }
  /** KeyCRM requests made and how long reading took; 429s and KeyCRM's rate-limit headers, if any. */
  keycrm?: KeycrmUsage
  /** Products whose data, stock or videos this sync changed (added and removed ones included). */
  changed?: number
  /** The promotions running at this sync (lib/promo.ts), and whether that differs from the last sync. */
  promos?: string
  promosChanged?: boolean
}

/**
 * Replaces the Redis snapshot with the current KeyCRM catalog. Skips when another
 * sync holds the lock or the last one finished less than `minIntervalMs` ago.
 */
type StoredColor = YarnColor | { failedAt: number }

/**
 * Yarn colour for each photo URL: from the cache, or worked out now for new
 * photos while time allows (the rest are picked up by the next sync).
 */
async function photoColors(urls: string[], deadline: number) {
  const r = await redis()
  const unique = [...new Set(urls.filter(Boolean))]
  const cached = unique.length ? await r.hmGet(KEY_IMAGE_COLOR, unique) : []
  const colors = new Map<string, YarnColor>()
  const todo: string[] = []
  unique.forEach((url, i) => {
    const stored = cached[i] ? (JSON.parse(cached[i]!) as StoredColor) : null
    if (stored && "hex" in stored) colors.set(url, stored)
    else if (!stored || Date.now() - stored.failedAt > COLOR_RETRY_MS) todo.push(url)
  })

  const { yarnColorFromUrl } = await import("@/lib/image-color")
  let computed = 0
  let failed = 0
  const queue = [...todo]
  await Promise.all(
    Array.from({ length: COLOR_CONCURRENCY }, async () => {
      for (let url = queue.shift(); url && Date.now() < deadline; url = queue.shift()) {
        let stored: StoredColor
        try {
          const color = await yarnColorFromUrl(url, AbortSignal.timeout(10_000))
          stored = color ?? { failedAt: Date.now() }
        } catch {
          stored = { failedAt: Date.now() }
        }
        if ("hex" in stored) {
          colors.set(url, stored)
          computed++
        } else failed++
        await r.hSet(KEY_IMAGE_COLOR, url, JSON.stringify(stored))
      }
    }),
  )
  return { colors, report: { known: colors.size, computed, failed, pending: queue.length } }
}

export async function syncCatalog({ minIntervalMs = 0 } = {}): Promise<SyncReport & { changedSkus?: string[] }> {
  const r = await redis()
  const meta = JSON.parse((await r.get(KEY_META)) ?? "null")
  if (minIntervalMs > 0) {
    const last = meta?.finishedAt ? Date.parse(meta.finishedAt) : 0
    if (Date.now() - last < minIntervalMs) return { ran: false, reason: "synced recently" }
  }
  const token = String(Math.random())
  if (!(await r.set(KEY_LOCK, token, { NX: true, EX: 600 }))) return { ran: false, reason: "sync already running" }

  const started = Date.now()
  try {
    const {
      result: [categories, offers, products, stocksPage],
      usage: keycrm,
    } = await keycrmBackground(() =>
      Promise.all([
        keycrmGetAll("/products/categories"),
        keycrmGetAll("/offers", { include: "product", "filter[is_archived]": "false" }).then(async (offers) => {
          // Saved at once: should the sync run out of time on what follows, the photo
          // channel (lib/telegram-photos.ts) still finds spools KeyCRM got since the last one.
          await saveSkuProducts(r, skuProducts(offers, new Map()))
          return offers
        }),
        keycrmGetAll("/products", { include: "custom_fields", "filter[is_archived]": "false" }),
        keycrmGetPages("/offers/stocks", {}, 1),
      ]),
    )

    // Spaces squeezed: KeyCRM has «Сток Травка» and «Сток  Травка» (two spaces) as two
    // categories, which would be two catalog sections with one address.
    const categoryName = new Map<number, string>(
      categories.map((c: any) => [c.id, String(c.name ?? "").replace(/\s+/g, " ").trim()]),
    )
    const productById = new Map<number, any>(products.map((p: any) => [p.id, p]))

    const skuProduct = skuProducts(offers, productById)

    const skipped = { noSku: [] as string[], excludedCategory: 0, archived: 0, noProduct: 0 }
    const catalog: Product[] = []
    const seen = new Set<string>()
    for (const offer of offers) {
      const product = productById.get(offer.product_id) ?? offer.product
      if (!product) {
        skipped.noProduct++
        continue
      }
      if (offer.is_archived || product.is_archived) {
        skipped.archived++
        continue
      }
      const category = categoryName.get(product.category_id) ?? ""
      if (EXCLUDED_CATEGORIES.includes(category.toLowerCase())) {
        skipped.excludedCategory++
        continue
      }
      // Orders reach KeyCRM stock by SKU, so an offer without one can't be sold here.
      const sku = String(offer.sku ?? "").trim()
      if (!sku || seen.has(sku)) {
        if (!sku) skipped.noSku.push(String(product.name ?? offer.id))
        continue
      }
      seen.add(sku)
      catalog.push(toProduct({ ...offer, sku }, product, customFields(productById.get(offer.product_id)), category))
    }

    // Read alongside the photo colours below. Videos are optional: if Drive can't
    // be read, the ones found by the last sync stay.
    const videosRead = driveVideosConfigured()
      ? matchDriveVideos(catalog.map((p) => p.sku)).catch((e: Error) => ({ error: e.message }))
      : Promise.resolve(null)

    const offerById = new Map<number, any>(offers.map((o: any) => [o.id, o]))
    const compared = stocksPage.items.filter((s: any) => offerById.has(s.id))
    const quantityOff = compared.filter((s: any) => Number(s.quantity) !== Number(offerById.get(s.id).quantity))
    const reserveOff = compared.filter((s: any) => Number(s.reserve) !== Number(offerById.get(s.id).in_reserve))
    const stockCheck = {
      compared: compared.length,
      quantityMismatches: quantityOff.length,
      reserveMismatches: reserveOff.length,
      examples: [...quantityOff, ...reserveOff].slice(0, 3).map((s: any) => ({
        sku: s.sku,
        stocks: { quantity: s.quantity, reserve: s.reserve },
        offer: { quantity: offerById.get(s.id).quantity, in_reserve: offerById.get(s.id).in_reserve },
      })),
    }

    // Photos sent through Telegram take the place of KeyCRM's: KeyCRM keeps one
    // photo per offer, so a colour's own gallery lives only here.
    const telegramPhotos = await r.hGetAll(KEY_PHOTOS)
    for (const p of catalog) {
      const photos = telegramPhotos[p.sku] ? (JSON.parse(telegramPhotos[p.sku]) as string[]) : []
      if (photos.length) Object.assign(p, { image: photos[0], images: photos.slice(0, MAX_PHOTOS) })
    }

    // Colour of each yarn on sale, from its photo. The group comes from the colour's
    // name in KeyCRM where it's recognised (photos come out darker and greyer than
    // the yarn), else from the photo; the product's name can mark it multicoloured.
    const { colors, report: colorReport } = await photoColors(
      catalog.filter((p) => p.stock > 0).map((p) => p.image),
      started + COLOR_DEADLINE_MS,
    )
    for (const p of catalog) {
      const color = colors.get(p.image)
      if (color) p.colorHex = color.hex
      if (MULTI_NAME.test(`${p.name} ${p.category}`)) p.colorFamily = "multi"
      else p.colorFamily = familyFromName(p.color) ?? color?.family
    }

    const videos = await videosRead

    // A stock webhook that landed while we were reading KeyCRM is newer than our data: keep it.
    const stockAt = await r.hGetAll(KEY_STOCK_AT)
    const newer = catalog.filter((p) => Number(stockAt[p.sku] ?? 0) > started).map((p) => p.sku)
    const live = newer.length ? await r.hmGet(KEY_STOCK, newer) : []
    const liveStock = new Map(newer.map((sku, i) => [sku, live[i]]))

    const productsNow = Object.fromEntries(catalog.map((p) => [p.sku, JSON.stringify(p)]))
    const stockNow = Object.fromEntries(catalog.map((p) => [p.sku, liveStock.get(p.sku) ?? String(p.stock)]))
    // Videos that couldn't be read stay as they were.
    const [productsBefore, stockBefore, videosBefore] = await Promise.all([
      r.hGetAll(KEY_PRODUCTS),
      r.hGetAll(KEY_STOCK),
      r.hGetAll(KEY_VIDEOS),
    ])
    const videosNow = !videos
      ? {}
      : "videos" in videos
        ? Object.fromEntries([...videos.videos].map(([sku, v]) => [sku, JSON.stringify(v)]))
        : videosBefore

    // Only the pages of what changed are rebuilt (app/api/cron/catalog-sync): Vercel
    // bills every rebuilt page, and most syncs change a few products or none.
    const everySku = new Set([...Object.keys(productsBefore), ...Object.keys(productsNow), ...Object.keys(videosNow)])
    const changedSkus = [...everySku].filter(
      (sku) =>
        productsBefore[sku] !== productsNow[sku] || stockBefore[sku] !== stockNow[sku] || videosBefore[sku] !== videosNow[sku],
    )
    const promos = runningPromosKey()

    const tx = r.multi().del(KEY_PRODUCTS).del(KEY_STOCK).del(KEY_OFFER_SKU).del(KEY_SKU_PRODUCT)
    if (Object.keys(skuProduct).length) tx.hSet(KEY_SKU_PRODUCT, skuProduct)
    if (catalog.length) {
      tx.hSet(KEY_OFFER_SKU, Object.fromEntries(catalog.map((p) => [String(p.offerId), p.sku])))
      tx.hSet(KEY_PRODUCTS, productsNow)
      tx.hSet(KEY_STOCK, stockNow)
    }
    if (!videos || "videos" in videos) {
      tx.del(KEY_VIDEOS)
      if (Object.keys(videosNow).length) tx.hSet(KEY_VIDEOS, videosNow)
    }
    const report: SyncReport = {
      ran: true,
      startedAt: new Date(started).toISOString(),
      seconds: Math.round((Date.now() - started) / 1000),
      products: catalog.length,
      inStock: catalog.filter((p) => Number(liveStock.get(p.sku) ?? p.stock) > 0).length,
      skipped: { ...skipped, noSku: skipped.noSku.slice(0, 100) },
      stockCheck,
      colors: colorReport,
      videos: videos ? ("videos" in videos ? videos.report : videos) : undefined,
      keycrm,
      changed: changedSkus.length,
      promos,
      promosChanged: promos !== meta?.promos,
    }
    tx.set(KEY_META, JSON.stringify({ ...report, finishedAt: new Date().toISOString() }))
    await tx.exec()
    return { ...report, changedSkus }
  } finally {
    if ((await r.get(KEY_LOCK)) === token) await r.del(KEY_LOCK)
  }
}

/**
 * Which KeyCRM product each SKU belongs to, and whether that product has other
 * offers (colours): photos sent through Telegram go to the product then, or to
 * the offer. `productById` may be empty: the offers' own `product` is used.
 */
function skuProducts(offers: any[], productById: Map<number, any>): Record<string, string> {
  const activeOffers = offers.filter((o: any) => !o.is_archived && !(productById.get(o.product_id) ?? o.product)?.is_archived)
  const offersOf = new Map<number, number>()
  for (const o of activeOffers) offersOf.set(o.product_id, (offersOf.get(o.product_id) ?? 0) + 1)
  const skuProduct: Record<string, string> = {}
  for (const o of activeOffers) {
    const sku = String(o.sku ?? "").trim()
    if (sku && !skuProduct[sku])
      skuProduct[sku] = JSON.stringify({ offerId: o.id, productId: o.product_id, offers: offersOf.get(o.product_id) })
  }
  return skuProduct
}

async function saveSkuProducts(r: Awaited<ReturnType<typeof redis>>, skuProduct: Record<string, string>) {
  // An empty answer from KeyCRM never wipes the spools the photo channel knows.
  if (Object.keys(skuProduct).length === 0) return
  await r.multi().del(KEY_SKU_PRODUCT).hSet(KEY_SKU_PRODUCT, skuProduct).exec()
}

/**
 * Live stock and the price of the day. Yarn by weight with less than its
 * minimum left is sold whole (components/shop/data.ts), but under
 * GRAM_REMNANT_MIN (a mistake in the warehouse, or crumbs after reserves)
 * it isn't sold: it counts as sold out.
 */
function withLiveStock(p: Product, stock: string | null | undefined): Product {
  const live = liveStock(p, stock)
  // Recomputed on read, so a change to the rules, or a promotion starting or
  // ending, applies at once, not after the next sync.
  const limits = quantityLimits(p.name, p.category, p.priceUnit)
  const remnantMin = isCashmere(p.name, p.category) ? CASHMERE_GRAM_REMNANT_MIN : GRAM_REMNANT_MIN
  return withPromo({ ...p, ...limits, stock: p.priceUnit === "г" && live < remnantMin ? 0 : live })
}

const liveStock = (p: Product, stock: string | null | undefined) =>
  stock === null || stock === undefined ? p.stock : Number(stock)

/** Every non-archived product, sold-out ones included, newest first. Empty until the first sync. */
export async function readCatalog(): Promise<Product[]> {
  if (!redisConfigured()) return []
  const r = await redis()
  const [raw, stock] = await Promise.all([r.hVals(KEY_PRODUCTS), r.hGetAll(KEY_STOCK)])
  return raw
    .map((json) => {
      const p = JSON.parse(json) as Product
      return withLiveStock(p, stock[p.sku])
    })
    .sort((a, b) => b.offerId - a.offerId)
}

/** Current data for the given SKUs (unknown ones are left out). */
export async function readProducts(skus: string[]): Promise<Product[]> {
  if (!redisConfigured() || skus.length === 0) return []
  const r = await redis()
  const [raw, stock] = await Promise.all([r.hmGet(KEY_PRODUCTS, skus), r.hmGet(KEY_STOCK, skus)])
  return raw.flatMap((json, i) => (json ? [withLiveStock(JSON.parse(json) as Product, stock[i])] : []))
}

/** What is left of a SKU in KeyCRM, crumbs included, and the minimum it sells by. */
export interface StockLevel {
  sku: string
  name: string
  unit: string
  minQty: number
  /** Available (stock minus reserves), even when too little to sell on the site. */
  stock: number
}

/** Stock levels of the given SKUs the site lists (others are left out), for checking sales made in KeyCRM. */
export async function readStockLevels(skus: string[]): Promise<StockLevel[]> {
  if (!redisConfigured() || skus.length === 0) return []
  const r = await redis()
  const [raw, stock] = await Promise.all([r.hmGet(KEY_PRODUCTS, skus), r.hmGet(KEY_STOCK, skus)])
  return raw.flatMap((json, i) => {
    if (!json) return []
    const p = JSON.parse(json) as Product
    const { minQty } = quantityLimits(p.name, p.category, p.priceUnit)
    return [{ sku: p.sku, name: p.name, unit: p.priceUnit, minQty, stock: liveStock(p, stock[i]) }]
  })
}

export interface PhotoTarget {
  /** As KeyCRM spells it. */
  sku: string
  offerId: number
  productId: number
  /** Offers (colours) of the product, this one included. */
  offers: number
}

/** Every non-archived KeyCRM offer as of the last sync, sold here or not (for the photo channel's spools). */
export async function readPhotoTargets(): Promise<PhotoTarget[]> {
  const all = await (await redis()).hGetAll(KEY_SKU_PRODUCT)
  return Object.entries(all).map(([sku, json]) => ({ sku, ...JSON.parse(json) }))
}

/** A SKU's photos as the site shows them, and whether they came through Telegram (else they're KeyCRM's). */
export interface ShownPhotos {
  photos: string[]
  sent: boolean
}

/** The SKU's photos as the site shows them: those sent through Telegram, else KeyCRM's. */
export async function readProductPhotos(sku: string): Promise<ShownPhotos> {
  const r = await redis()
  const sent = await r.hGet(KEY_PHOTOS, sku)
  if (sent) return { photos: JSON.parse(sent), sent: true }
  const json = await r.hGet(KEY_PRODUCTS, sku)
  return { photos: json ? ((JSON.parse(json) as Product).images ?? []) : [], sent: false }
}

/**
 * Puts a SKU's photos back as `readProductPhotos` read them: KeyCRM's own ones
 * come back from KeyCRM at the next sync, and show till then. Returns whether
 * the site lists the SKU.
 */
export async function restoreProductPhotos(sku: string, before: ShownPhotos): Promise<boolean> {
  if (before.sent && before.photos.length) return saveProductPhotos(sku, before.photos)
  const r = await redis()
  await r.hDel(KEY_PHOTOS, sku)
  const json = await r.hGet(KEY_PRODUCTS, sku)
  if (!json) return false
  await r.hSet(KEY_PRODUCTS, sku, JSON.stringify({ ...JSON.parse(json), image: before.photos[0] ?? "", images: before.photos }))
  return true
}

/**
 * Makes these photos the SKU's gallery on the site at once (and at every later
 * sync). Returns whether the site lists the SKU.
 */
export async function saveProductPhotos(sku: string, urls: string[]): Promise<boolean> {
  const r = await redis()
  const photos = urls.slice(0, MAX_PHOTOS)
  await r.hSet(KEY_PHOTOS, sku, JSON.stringify(photos))
  const json = await r.hGet(KEY_PRODUCTS, sku)
  if (!json) return false
  await r.hSet(KEY_PRODUCTS, sku, JSON.stringify({ ...JSON.parse(json), image: photos[0], images: photos }))
  return true
}

export async function readCatalogMeta(): Promise<(SyncReport & { finishedAt?: string }) | null> {
  if (!redisConfigured()) return null
  return JSON.parse((await (await redis()).get(KEY_META)) ?? "null")
}

/**
 * Takes sold quantities off the live stock right away, so the site stops offering
 * them before KeyCRM's reservation comes back through the next sync or webhook.
 */
export async function reserveStock(items: { sku: string; quantity: number }[]): Promise<void> {
  if (!redisConfigured() || items.length === 0) return
  const r = await redis()
  const now = String(Date.now())
  const tx = r.multi()
  for (const { sku, quantity } of items) {
    tx.hIncrBy(KEY_STOCK, sku, -Math.round(quantity))
    tx.hSet(KEY_STOCK_AT, sku, now)
  }
  await tx.exec()
}

export interface StockUpdate {
  sku?: string
  offerId?: number
  /** Total over all warehouses. */
  inStock: number
  inReserve: number
}

/**
 * Applies stock levels pushed by the KeyCRM webhook. Returns the SKUs that were
 * updated; products the site doesn't list yet arrive with the next sync.
 */
export async function applyStockUpdates(updates: StockUpdate[]): Promise<string[]> {
  if (!redisConfigured() || updates.length === 0) return []
  const r = await redis()
  const byId = updates.filter((u) => !u.sku && u.offerId).map((u) => String(u.offerId))
  const idSkus = byId.length ? await r.hmGet(KEY_OFFER_SKU, byId) : []
  const skuOf = new Map(byId.map((id, i) => [id, idSkus[i]]))

  const resolved = updates.flatMap((u) => {
    const sku = u.sku || skuOf.get(String(u.offerId))
    // KeyCRM sometimes reports a negative reserve for a moment while an order is edited: none, not extra stock.
    return sku ? [{ sku, stock: Math.max(0, Math.floor(u.inStock - Math.max(0, u.inReserve))) }] : []
  })
  if (resolved.length === 0) return []
  const known = await r.hmGet(KEY_PRODUCTS, resolved.map((u) => u.sku))
  const toApply = resolved.filter((_, i) => known[i])
  if (toApply.length === 0) return []

  const now = String(Date.now())
  const tx = r.multi()
  for (const { sku, stock } of toApply) {
    tx.hSet(KEY_STOCK, sku, String(stock))
    tx.hSet(KEY_STOCK_AT, sku, now)
  }
  await tx.exec()
  return toApply.map((u) => u.sku)
}
