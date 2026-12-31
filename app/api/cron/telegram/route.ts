import { type NextRequest, NextResponse } from "next/server"
import { readCatalog, readCatalogMeta } from "@/lib/catalog"
import { redisConfigured } from "@/lib/redis"
import { botUsername, ensureWebhook, subscriberCounts } from "@/lib/telegram-bot"
import { setTelegram } from "@/lib/telegram-stats"
import { telegramChannel, telegramConfigured, tg } from "@/lib/telegram"
import { RUBRICS, rubricOf } from "@/lib/telegram-rubrics"
import { applyColorPhotos } from "@/lib/telegram-photos"
import { checkCatalogSync } from "@/lib/telegram-staff"
import { pickReviews, renderReviews, reviewsPostEnabled } from "@/lib/telegram-reviews"
import {
  POST_HOUR,
  announcedByDay,
  type Post,
  introPost,
  kyivHour,
  plannedPosts,
  publishDaily,
  renderDigest,
  renderPost,
  watchCatalog,
} from "@/lib/telegram-news"

// The Telegram channel (lib/telegram-news.ts): every half hour notes what's new
// in the catalog; in the hour of the daily post, posts it. Run by Vercel Cron
// (vercel.json), a few minutes after the catalog sync.
//
// Only production posts and keeps the queue: previews share its Redis. On a
// preview, opening this URL shows what the next post would say (?sample:
// the newest products, to see the format with an empty queue; ?reviews=7:
// the «what buyers say» post as it would have followed each of the last 7
// days' news, lib/telegram-reviews.ts).
export const dynamic = "force-dynamic"
export const maxDuration = 300

export async function GET(req: NextRequest) {
  // Vercel Cron sends CRON_SECRET as a bearer token when the variable is set.
  const secret = process.env.CRON_SECRET
  const production = process.env.VERCEL_ENV === "production"
  if (production && secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }
  if (!telegramConfigured() || !redisConfigured()) {
    return NextResponse.json({ error: "TELEGRAM_BOT_TOKEN or REDIS_URL is not set" }, { status: 500 })
  }

  const started = Date.now()
  try {
    const products = await readCatalog()
    if (!production) {
      const days = Number(req.nextUrl.searchParams.get("reviews"))
      if (days > 0) return NextResponse.json(await reviewsPreview(products, Math.min(days, 30)))
      return NextResponse.json(await preview(products, req.nextUrl.searchParams.has("sample")))
    }

    const webhook = await ensureWebhook().catch((e: Error) => ({ error: e.message }))
    // A sync that times out can't report itself: the staff group hears of it from here.
    const sync = await checkCatalogSync((await readCatalogMeta().catch(() => null))?.finishedAt)
    // Spools KeyCRM got since their colour's album: the catalog was synced at :00 and :30.
    const photos = await applyColorPhotos().catch((e: Error) => ({ error: e.message }))
    // Today's channel and bot audience, for the statistics.
    await recordAudience().catch((e: Error) => console.warn("[telegram] audience:", e.message))
    const watch = await watchCatalog(products)
    const publish = kyivHour() === POST_HOUR ? await publishDaily(products, started + 270_000) : undefined
    const report = { webhook, sync, photos, watch, publish }
    console.log("[telegram]", JSON.stringify(report))
    return NextResponse.json(report)
  } catch (e) {
    console.error("[telegram] failed:", (e as Error).message)
    return NextResponse.json({ error: (e as Error).message }, { status: 502 })
  }
}

async function preview(products: Awaited<ReturnType<typeof readCatalog>>, sample: boolean) {
  const bot = await botUsername().catch(() => null)
  let posts: Post[]
  if (sample) {
    // The newest products in stock, as if they had all come in today.
    const items = products
      .filter((p) => p.stock > 0)
      .slice(0, 12)
      .map((product, i) => ({ product, kind: i % 4 === 3 ? ("back" as const) : ("new" as const), rubric: rubricOf(product.category, product.name) }))
    posts = [{ type: "news", rubric: null, items }]
  } else posts = (await plannedPosts(products)).posts
  return {
    postHourKyiv: POST_HOUR,
    bot,
    intro: introPost(bot),
    posts: posts.map((post) => ({ rubric: post.rubric?.key ?? "mixed", type: post.type, ...renderPost(post, bot) })),
    digestForAllCategories: renderDigest(posts, RUBRICS.map((r) => r.key)),
    reviewsEnabled: reviewsPostEnabled(),
    reviews: await reviewsFor(posts),
  }
}

async function reviewsFor(posts: Post[], skip?: Set<string>) {
  const picks = await pickReviews(posts.flatMap((p) => (p.type === "news" ? p.items : [])), skip)
  return picks.length ? { picks: picks.map((p) => ({ id: p.review.id, level: p.level, category: p.category })), ...renderReviews(picks) } : null
}

/** Each of the last days' news and the reviews post after it; a review shown for one day isn't shown again, as in the channel. */
async function reviewsPreview(products: Awaited<ReturnType<typeof readCatalog>>, days: number) {
  const skip = new Set<string>()
  const out = []
  for (const { day, items } of (await announcedByDay(products, days)).reverse()) {
    const reviews = await reviewsFor([{ type: "news", rubric: null, items }], skip)
    for (const p of reviews?.picks ?? []) skip.add(p.id)
    out.push({ day, news: items.map((i) => `${i.product.category} · ${i.product.name}`), reviews })
  }
  return { reviewsEnabled: reviewsPostEnabled(), days: out.reverse() }
}

async function recordAudience() {
  const [members, subs] = await Promise.all([tg<number>("getChatMemberCount", { chat_id: telegramChannel() }), subscriberCounts()])
  await setTelegram({ members, subscribers: subs.total })
}
