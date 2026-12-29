import { readCatalog } from "@/lib/catalog"
import { summarizeCatalog } from "@/components/shop/catalog-summary"
import { formatPriceShort } from "@/components/shop/data"
import { sitePages } from "@/components/shop/site-content"
import { categoryPath } from "@/lib/category-url"
import { italianMill } from "@/lib/meta-description"
import { COD_PREPAYMENT, PICKUP_POINT } from "@/lib/order"
import { BRAND, INSTAGRAM_DM_URL, SHOP_PHONE, SITE_URL, TELEGRAM_URL } from "@/lib/site"

/**
 * /llms.txt — a short description of the shop for AI assistants (llmstxt.org).
 * Built from the same catalog snapshot as the pages, so categories, prices and
 * mills need no editing here; rebuilt hourly like the catalog pages.
 */
export const revalidate = 3600

export async function GET() {
  const catalog = await readCatalog().catch(() => [])
  // What the catalog pages list: in stock and with a photo.
  const products = catalog.filter((p) => p.stock > 0 && p.image)
  const summary = summarizeCatalog(products)
  const groups = (summary.groups ?? []).filter((g) => g.category)

  const mills = new Map<string, number>()
  for (const p of products) {
    const mill = italianMill(p.brand)
    if (mill) mills.set(mill, (mills.get(mill) ?? 0) + 1)
  }
  const topMills = [...mills].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([m]) => m)

  const lines = [
    `# ${BRAND}`,
    "",
    `> Український інтернет-магазин пряжі для вʼязання. Фабрична пряжа зі стокових партій, значна частина — з італійських фабрик: меринос, кашемір, шовк, альпака, мохер, бавовна, льон, напіввовна. Пряжу продають на вагу, ціна вказана за 100 г; кожного кольору обмежена кількість, асортимент постійно оновлюється.`,
    "",
    "Мова сайту — українська, ціни в гривнях. Метраж товару вказано на 100 г пряжі.",
    "",
    `- Менеджерки магазину допомагають підібрати пряжу під виріб і порахувати, скільки її треба: у листуванні в [Instagram](${INSTAGRAM_DM_URL}) або за телефоном ${SHOP_PHONE}.`,
    `- Доставка Новою Поштою (відділення, поштомат, курʼєр) та Укрпоштою по Україні, відправка за 1–4 робочі дні. Самовивіз: ${PICKUP_POINT.address} (${PICKUP_POINT.hours}).`,
    `- Оплата карткою онлайн або накладеним платежем з передоплатою ${COD_PREPAYMENT} ₴.`,
    ...(topMills.length > 0 ? [`- Серед італійських фабрик у наявності: ${topMills.join(", ")}.`] : []),
    `- Нові партії й кольори спершу зʼявляються в [Telegram-каналі](${TELEGRAM_URL}).`,
    "",
    "## Категорії пряжі",
    "",
    `- [Увесь каталог](${SITE_URL}/): ${summary.total} товарів у наявності, пошук і фільтри за складом, кольором, метражем і ціною`,
    ...groups.map((g) => {
      const facts = [
        g.composition,
        `${g.count} у наявності`,
        g.from ? `від ${formatPriceShort(g.from.price)} за ${g.from.per}` : "",
      ].filter(Boolean)
      return `- [${g.category}](${SITE_URL}${categoryPath(g.category)}): ${facts.join(", ")}`
    }),
    "",
    "## Магазин",
    "",
    `- [Відгуки покупців](${SITE_URL}/vidguky): відгуки з фото готових робіт`,
    ...sitePages
      .filter((p) => p.slug !== "privacy")
      .map((p) => `- [${p.title}](${SITE_URL}/${p.slug}): ${p.metaDescription}`),
    "",
    "## Optional",
    "",
    `- [Журнал](${SITE_URL}/blog): поради з вʼязання й гайди по пряжі`,
    `- [Політика конфіденційності](${SITE_URL}/privacy)`,
    `- [Карта сайту](${SITE_URL}/sitemap.xml): усі товари з посиланнями`,
    "",
  ]

  return new Response(lines.join("\n"), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
    },
  })
}
