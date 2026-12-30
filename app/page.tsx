import type { Metadata } from "next"
import MinimalShop from "@/components/shop/minimal-shop"
import { packCatalog } from "@/components/shop/catalog-pack"
import { FIRST_SCREEN } from "@/components/shop/catalog-summary"
import { bySaleOrder } from "@/components/shop/data"
import { catalogPageData } from "@/lib/catalog-page"
import { openGraph } from "@/lib/og"
import { BRAND, HOME_TITLE, INSTAGRAM_URL, SHOP_PHONE_HREF, SITE_URL, TELEGRAM_URL } from "@/lib/site"

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  openGraph: openGraph({ url: "/" }),
}

/**
 * schema.org Organization and WebSite: the shop's name for search results
 * («SINCERITA», the same as in the titles and og:site_name, not the domain),
 * its logo and its own pages elsewhere (sameAs). Google reads them from the
 * home page.
 */
const SITE_JSON_LD = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": `${SITE_URL}/#organization`,
      name: BRAND,
      url: `${SITE_URL}/`,
      logo: `${SITE_URL}/apple-icon.png`,
      telephone: SHOP_PHONE_HREF,
      sameAs: [INSTAGRAM_URL, TELEGRAM_URL],
    },
    {
      "@type": "WebSite",
      "@id": `${SITE_URL}/#website`,
      name: BRAND,
      url: `${SITE_URL}/`,
      description: HOME_TITLE,
      inLanguage: "uk",
      publisher: { "@id": `${SITE_URL}/#organization` },
    },
  ],
}).replace(/</g, "\\u003c")

// Rebuilt when stock or the catalog changes (webhook, order, catalog sync:
// revalidatePath) and at least every hour. Every rebuild is billed by Vercel.
export const revalidate = 3600

export default async function Home() {
  // The page carries the first screen of products and a summary of the rest;
  // the browser loads the full catalog (/api/catalog/packed) right after the page shows.
  const { products, summary } = await catalogPageData("home")
  // The first screen shows the products of the sale's banner, or of the promotion's block, first, as the full list does.
  const campaign = summary.campaign?.name
  const promoCategory = summary.promos?.[0]?.category
  const featured = campaign
    ? (p: (typeof products)[number]) => p.promo?.campaign === campaign
    : promoCategory
      ? (p: (typeof products)[number]) => p.category === promoCategory
      : null
  const firstScreen = featured
    ? [
        ...(campaign ? products.filter(featured).sort(bySaleOrder) : products.filter(featured)),
        ...products.filter((p) => !featured(p)),
      ]
    : products
  return (
    <main className="min-h-screen">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: SITE_JSON_LD }} />
      <MinimalShop
        initial={packCatalog(firstScreen.slice(0, FIRST_SCREEN))}
        summary={summary}
        catalogVersion={Date.now().toString(36)}
      />
    </main>
  )
}
