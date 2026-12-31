import { SITE_INDEXABLE, SITE_URL } from "@/lib/site"

// robots.txt is written by hand rather than with app/robots.ts: Next's
// MetadataRoute.Robots has no field for Content-Signal (contentsignals.org).
// Content-Signal: search and AI answers may use the site, AI training may not
// (same rule as vjazhi.com.ua). Before the move to the shop's own domain
// nothing is crawled (see lib/site.ts).
export const dynamic = "force-static"

const DISALLOW = ["/api/", "/admin", "/checkout", "/wishlist", "/kanal/", "/nadislaty/"]

export function GET() {
  const body = SITE_INDEXABLE
    ? [
        "User-Agent: *",
        "Allow: /",
        ...DISALLOW.map((path) => `Disallow: ${path}`),
        "Content-Signal: ai-train=no, search=yes, ai-input=yes",
        "",
        `Host: ${SITE_URL}`,
        `Sitemap: ${SITE_URL}/sitemap.xml`,
        "",
      ]
    : ["User-Agent: *", "Disallow: /", ""]
  return new Response(body.join("\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  })
}
