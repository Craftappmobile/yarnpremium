import { type NextRequest, NextResponse } from "next/server"
import { keycrmBackground, keycrmConfigured } from "@/lib/keycrm"
import { redisConfigured } from "@/lib/redis"
import { buildSalesHistory } from "@/lib/sales-history"

// All sales from the site and Telegram since the first order, from KeyCRM's
// order history (lib/sales-history.ts), for the statistics pages. Runs once a
// day at night (vercel.json); a missed run only leaves yesterday's totals.
export const dynamic = "force-dynamic"
export const maxDuration = 300

export async function GET(req: NextRequest) {
  // Vercel Cron sends CRON_SECRET as a bearer token when the variable is set.
  const secret = process.env.CRON_SECRET
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }
  if (!keycrmConfigured() || !redisConfigured()) {
    return NextResponse.json({ error: "KEYCRM_API_KEY or REDIS_URL is not set" }, { status: 500 })
  }
  try {
    const { result, usage } = await keycrmBackground(buildSalesHistory)
    const report = {
      site: result.site.orders,
      chat: result.chat.orders,
      oldSite: result.oldSite.orders,
      telegram: result.telegram.orders,
      addOns: result.addOns.orders,
      abandoned: result.abandoned.carts,
      recovered: result.abandoned.recovered,
      keycrm: usage,
    }
    console.log("[sales-history]", JSON.stringify(report))
    return NextResponse.json(report)
  } catch (e) {
    console.error("[sales-history]", (e as Error).message)
    return NextResponse.json({ error: (e as Error).message }, { status: 502 })
  }
}
