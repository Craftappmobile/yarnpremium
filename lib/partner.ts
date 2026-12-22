import { timingSafeEqual } from "node:crypto"

// Orders from the master-class site «Розрахуй і В'яжи» (yarnmk.com.ua): it sends the
// buyer's cart and delivery from its own checkout, the shop places the order as usual
// (KeyCRM, WayForPay, stock), and after paying the buyer goes back to that site.

export const PARTNER_SITE = "yarnmk.com.ua"

/** `ref`: the order's id on the master-class site; `returnUrl`: where the buyer lands after paying. */
export interface PartnerOrder {
  site: string
  ref: string
  returnUrl: string
  /** The site's gift (PARTNER_GIFT): the yarn costs nothing, the buyer pays only the carrier. */
  gift?: boolean
}

/**
 * Gift for buying the «Рік спокою» package on the master-class site: 250 g of
 * half-wool, any colour, free. That site decides who gets it and gives it once;
 * here only what may be given away is checked (`giftError`).
 */
export const PARTNER_GIFT = { grams: 250, yarn: /напіввовн/i, name: "Подарунок до «Року спокою»" }

/** What a cut must leave on the spool, so that the rest can still be sold (GRAM_MIN in lib/catalog.ts). */
const GIFT_LEFTOVER_MIN = 100

/** Why this can't be the gift: "bad" when it isn't one line of 250 g of half-wool, "stock" when the spool is too small. */
export function giftError(
  lines: { sku: string; quantity: number }[],
  products: Map<string, { name: string; category: string; priceUnit: string; stock: number }>,
): "bad" | "stock" | null {
  const [line] = lines
  if (lines.length !== 1 || line.quantity !== PARTNER_GIFT.grams) return "bad"
  const p = products.get(line.sku)
  if (!p) return "stock"
  if (p.priceUnit !== "г" || !(PARTNER_GIFT.yarn.test(p.category) || PARTNER_GIFT.yarn.test(p.name))) return "bad"
  return p.stock === PARTNER_GIFT.grams || p.stock >= PARTNER_GIFT.grams + GIFT_LEFTOVER_MIN ? null : "stock"
}

/** The master-class site's server signs its calls with the shared MK_PARTNER_SECRET. */
export function partnerAuthorized(authorization: string | null): boolean {
  const secret = process.env.MK_PARTNER_SECRET ?? ""
  if (secret.length < 24) return false
  const got = Buffer.from((authorization ?? "").replace(/^Bearer\s+/i, ""))
  const want = Buffer.from(secret)
  return got.length === want.length && timingSafeEqual(got, want)
}

/** Only addresses on the master-class site are allowed as the return page. */
export function partnerReturnUrl(raw: unknown): string | null {
  const allowed = (process.env.MK_PARTNER_RETURN_ORIGINS ?? "https://yarnmk.com.ua")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean)
  try {
    const url = new URL(String(raw))
    return allowed.includes(url.origin) ? url.toString() : null
  } catch {
    return null
  }
}
