// Server-only: after the day's news in the Telegram channel (lib/telegram-news.ts),
// one more post: what buyers say about the yarn those news carried, quoting
// the reviews from the site (lib/reviews.ts) as they are, without names.
//
// A new colour has no reviews yet, so a review of the same yarn in another
// colour or lot counts («Артикул»), and failing that one of the same
// category, which the post says. At most one such post a day, 1–3 reviews,
// those with photos of finished items first; a review is never posted twice,
// and with nothing that fits there is no post. It replies to the news post it
// is about, so the yarn is one tap away.
//
// Off until TELEGRAM_REVIEWS is "on" in Vercel: the founder approves the
// examples first (app/api/cron/telegram shows them on a preview deployment).
//
// Redis keys:
//   tg:rv:used   set  review ids already posted in the channel

import type { Product } from "@/components/shop/data"
import type { Utm } from "@/lib/buy-url"
import { categoryPath } from "@/lib/category-url"
import { redis } from "@/lib/redis"
import { type Review, type ReviewLevel, reviewsAbout } from "@/lib/reviews"
import { SITE_URL } from "@/lib/site"
import { type InlineButton, esc } from "@/lib/telegram"
import type { NewsItem, Rendered } from "@/lib/telegram-news"

const KEY_USED = "tg:rv:used"

export const reviewsPostEnabled = () => process.env.TELEGRAM_REVIEWS?.trim().toLowerCase() === "on"

/** Reviews in one post. */
const MAX_REVIEWS = 3
/** Photos in its picture. */
const MAX_PHOTOS = 4
/** A longer review isn't cut short (the text stays as the buyer wrote it): another one is taken. */
const MAX_TEXT = 320
/**
 * Words of a complaint, or of a review that is more about the parcel than the
 * yarn going wrong: fine on the site among the others, not as the channel's
 * «what buyers say».
 */
const COMPLAINT =
  /(^|[^\p{L}])(але|проте|однак|на жаль|шкода|проблем\p{L}*|не сподоба\p{L}*|зауваж\p{L}*|брак\p{L}*|розчар\p{L}*|поверн\p{L}*|погано|намок\p{L}*|помилк\p{L}*|не прийш\p{L}*|не той|не та|не такий|не така|затрим\p{L}*|довго|дорого)([^\p{L}]|$)/iu

/** Fit for the channel: short enough to quote whole, and not a complaint. */
export const quotable = (r: Review) => r.text.trim().length > 0 && r.text.trim().length <= MAX_TEXT && !COMPLAINT.test(r.text)

export interface ReviewPick {
  review: Review
  level: ReviewLevel
  /** The category of the day's news it goes with: the heading and the button. */
  category: string
}

/**
 * The day's news grouped by site category, in the order they were posted;
 * one review per category in turn, the best first (same yarn before the
 * category, with photos before without, newest first), up to MAX_REVIEWS.
 */
export async function pickReviews(items: NewsItem[], skip?: Set<string>): Promise<ReviewPick[]> {
  const used = skip ?? new Set(await (await redis()).sMembers(KEY_USED))
  const groups = new Map<string, Product[]>()
  for (const item of items) {
    for (const p of item.spools ?? [item.product]) {
      if (!p.category) continue
      groups.set(p.category, [...(groups.get(p.category) ?? []), p])
    }
  }
  const candidates = await Promise.all(
    [...groups.entries()].map(async ([category, products]) => {
      const found = (await reviewsAbout(products, used)).filter((c) => quotable(c.review))
      const rank = (c: (typeof found)[number]) => (c.level === "yarn" ? 0 : 2) + (c.review.photos.length ? 0 : 1)
      return { category, list: found.map((c, i) => ({ ...c, i })).sort((a, b) => rank(a) - rank(b) || a.i - b.i) }
    }),
  )
  const picks: ReviewPick[] = []
  const taken = new Set<string>()
  // First the best review of each category, then more of the same yarn while there is room:
  // a category's own reviews are only for when nothing closer is found.
  for (let round = 0; round < MAX_REVIEWS && picks.length < MAX_REVIEWS; round++) {
    for (const c of candidates) {
      if (picks.length >= MAX_REVIEWS) break
      const next = c.list.find((x) => !taken.has(x.review.id) && (round === 0 || x.level === "yarn"))
      if (!next) continue
      taken.add(next.review.id)
      picks.push({ review: next.review, level: next.level, category: c.category })
    }
  }
  return picks
}

/** Absolute, so Telegram and the collage can fetch it. */
const photoUrl = (p: Review["photos"][number]) => `${SITE_URL}${p.src ?? `/review-photo/${p.id}`}`

const withUtm = (path: string, utm: Utm) => `${SITE_URL}${path}?${new URLSearchParams(utm as Record<string, string>)}`

export function renderReviews(picks: ReviewPick[]): Rendered {
  const utm: Utm = { utm_source: "telegram", utm_medium: "channel", utm_campaign: "reviews" }
  const lines = ["💬 <b>Що кажуть покупниці про пряжу із сьогоднішніх новинок</b>"]
  const categories = [...new Set(picks.map((p) => p.category))]
  for (const category of categories) {
    lines.push("", `🧶 <b>${esc(category)}</b>`)
    picks.filter((p) => p.category === category).forEach((pick, i) => {
      if (i > 0) lines.push("")
      lines.push(`«${esc(pick.review.text.trim())}»`)
      if (pick.level === "category") {
        // The yarn it was about, when that is one short name and says more than the category.
        const about = pick.review.about.trim()
        const named = about && !about.includes(",") && about.length <= 60 && about.toLowerCase() !== category.toLowerCase()
        lines.push(`<i>Відгук про іншу пряжу цієї категорії${named ? `: ${esc(about)}` : ""}</i>`)
      }
    })
  }
  const photos = picks
    .flatMap((p) => p.review.photos.slice(0, 2))
    .slice(0, MAX_PHOTOS)
    .map(photoUrl)
  const buttons: InlineButton[] = categories.map((c) => ({ text: `🧶 ${c}`, url: withUtm(categoryPath(c), utm), style: "success" }))
  buttons.push({ text: "💬 Усі відгуки", url: withUtm("/vidguky", utm), style: "primary" })
  const perRow = buttons.every((b) => b.text.length <= 18) ? 2 : 1
  const rows: InlineButton[][] = []
  for (let i = 0; i < buttons.length; i += perRow) rows.push(buttons.slice(i, i + perRow))
  return { photos, caption: lines.join("\n"), buttons: rows }
}

export async function markReviewsPosted(picks: ReviewPick[]): Promise<void> {
  if (picks.length) await (await redis()).sAdd(KEY_USED, picks.map((p) => p.review.id))
}
