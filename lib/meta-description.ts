import type { Product } from "@/components/shop/data"
import type { GroupSummary } from "@/components/shop/catalog-summary"
import { formatPriceShort } from "@/components/shop/data"
import { pluralUk } from "@/lib/utils"

// Meta descriptions (the line under the link in Google and Bing) of the home
// page, categories and products. Each one is put together from the page's own
// data — composition, metres per 100 g, colour, mill, price, article — so no
// two pages say the same, and nothing is claimed that the catalog doesn't say.
// The shop's main promise (approved by Denis on 29.12.2026) goes on the home
// page in full and, short, on categories and products: picking yarn and
// counting how much is needed is done by the managers in a chat, so it is
// worded as an offer to write to them, not as something the site does.

/** Longest description that Google and Bing show without cutting it. */
export const DESCRIPTION_MAX = 160

export const HOME_DESCRIPTION =
  "Підберемо італійську пряжу під ваш виріб і порахуємо, скільки треба: без зайвого й не впритик. Меринос, кашемір, шовк, альпака й мохер з доставкою по Україні."

/**
 * Italian mills, as they are spelled (and misspelled) in KeyCRM's «Виробник»,
 * with the name shown. Only mills known to be Italian: the rest (German,
 * Japanese, Chinese, unknown) are not called Italian.
 */
const ITALIAN_MILLS: [RegExp, string][] = [
  [/loro\s+piana/i, "Loro Piana"],
  [/zegna\s+baruffa/i, "Zegna Baruffa"],
  [/tollegno/i, "Tollegno"],
  [/cariaggi|gariaggi/i, "Cariaggi"],
  [/papi\s+fabio/i, "Papi Fabio"],
  [/botto\s+g(iu|ui)seppe/i, "Botto Giuseppe"],
  [/botto\s+poala/i, "Botto Poala"],
  [/filatura\s+di\s+trivero/i, "Filatura di Trivero"],
  [/miroglio/i, "Miroglio"],
  [/lineapi[uù]/i, "Lineapiù"],
  [/filp?ucci/i, "Filpucci"],
  [/g&g\s+filati/i, "G&G Filati"],
  [/lanecardate/i, "Lanecardate"],
  [/lanerossi/i, "Lanerossi"],
  [/biella\s+yarn/i, "Biella Yarn"],
  [/pecci\s+filat/i, "Pecci Filati"],
  [/\bcofil\b/i, "Cofil"],
  [/biag(i)?oli\s+modesto/i, "Biagioli Modesto"],
  [/millefili/i, "Millefili"],
  [/filitaly/i, "Filitaly Lab"],
  [/pinori/i, "Pinori Filati"],
  [/industria\s+italiana\s+filati/i, "Industria Italiana Filati"],
  [/torcitura\s+di\s+domaso/i, "Torcitura di Domaso"],
  [/lanificio\s+dell.?\s*olivo/i, "Lanificio dell'Olivo"],
  [/emilcotoni/i, "Emilcotoni"],
  [/filati\s+buratti/i, "Filati Buratti"],
  [/\bfilmar\b/i, "Filmar"],
]

/** The mill's name when it is an Italian one, else undefined. */
export function italianMill(brand: string): string | undefined {
  // «Chanel stock / Cariaggi»: the mill is the part after the slash.
  const mill = brand.includes("/") ? brand.slice(brand.lastIndexOf("/") + 1) : brand
  return ITALIAN_MILLS.find(([re]) => re.test(mill))?.[1]
}

/**
 * The composition as a shopper reads it, from «Склад» or, where that isn't
 * filled in, the description (most products keep it there):
 * «Склад: 63% кід мохер 7 %меринос 30%поліамід, 900м» → «63% кід мохер, 7% меринос, 30% поліамід».
 * A description that isn't a composition (no per cent, no number) gives nothing.
 */
export function cleanComposition(raw: string): string | undefined {
  let s = raw.replace(/\\n/g, "\n").split("\n")[0].trim()
  s = s.replace(/^склад\s*[:\-–—]?\s*/i, "")
  // The length, which goes into the description on its own.
  s = s.replace(/[,;\s]*\d[\d\s]*\s*м\.?\s*$/i, "").trim()
  if (!/\d/.test(s) || s.length > 90) return undefined
  // «70 віскоза 30 люрекс»: the per cent signs left out.
  if (!s.includes("%")) s = s.replace(/\b(\d{1,3})\s+(?=\p{L})/gu, "$1% ")
  s = s
    .replace(/\s*%\s*/g, "% ")
    .replace(/(\d)\s+%/g, "$1%")
    // «ПА», «па»: поліамід (\b doesn't see Cyrillic letters).
    .replace(/(?<!\p{L})па(?!\p{L})/giu, "поліамід")
    // «… мохер 7% меринос»: a comma before each new share.
    .replace(/(\p{L})\s+(?=\d{1,3}%)/gu, "$1, ")
    .replace(/\s+,/g, ",")
    .replace(/\s{2,}/g, " ")
    .trim()
  return s
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)
const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/**
 * Sentences in reading order, each with a rank: while the whole is longer than
 * DESCRIPTION_MAX the lowest-ranked one goes. Rank 0 is never dropped.
 */
function fit(parts: { text: string | undefined | false; rank: number }[]): string {
  let kept = parts.filter((p): p is { text: string; rank: number } => Boolean(p.text))
  const joined = () => kept.map((p) => p.text).join(" ")
  while (joined().length > DESCRIPTION_MAX) {
    const droppable = kept.filter((p) => p.rank > 0)
    if (droppable.length === 0) break
    const lowest = droppable.reduce((a, b) => (b.rank < a.rank ? b : a))
    kept = kept.filter((p) => p !== lowest)
  }
  const text = joined()
  return text.length <= DESCRIPTION_MAX ? text : `${text.slice(0, DESCRIPTION_MAX - 1).replace(/[\s,.;:]+\S*$/, "")}…`
}

/** «Чорний, 100% меринос, 2400 м на 100 г. Італійська фабрика Tollegno. 165 ₴ за 100 г, арт. MER2758-1. Напишіть нам: порахуємо, скільки треба на ваш виріб.» */
export function productMetaDescription(product: Product): string {
  const byWeight = product.priceUnit === "г"
  const composition = cleanComposition(product.specs?.find((s) => s.name === "Склад")?.value ?? "") ??
    cleanComposition(product.description)
  const length = product.length > 0 ? `${product.length} м${byWeight ? " на 100 г" : ""}` : ""
  const needles = product.specs?.find((s) => s.name === "Спиці")?.value.trim()
  const lead = upper(
    [product.color && lower(product.color), lower(composition ?? product.category), length].filter(Boolean).join(", "),
  )
  const mill = italianMill(product.brand)
  const price = product.price > 0 ? `${formatPriceShort(product.price * (byWeight ? 100 : 1))} за ${byWeight ? "100 г" : "шт"}` : ""
  if (product.stock <= 0) {
    return fit([
      { text: `${lead}.`, rank: 0 },
      { text: mill && `Італійська фабрика ${mill}.`, rank: 2 },
      { text: `Цієї партії вже немає, арт. ${product.sku}.`, rank: 1 },
    ])
  }
  return fit([
    { text: `${lead}.`, rank: 0 },
    { text: mill && `Італійська фабрика ${mill}.`, rank: 4 },
    { text: needles && `Спиці ${needles.replace(/^№\s*/, "")}.`, rank: 2 },
    { text: [price, `арт. ${product.sku}`].filter(Boolean).join(", ") + ".", rank: 5 },
    { text: "Напишіть нам: порахуємо, скільки треба на ваш виріб.", rank: 3 },
  ])
}

/** «Кашемір: 100% кашемір, 2600–4000 м на 100 г. 377 товарів у наявності, від 520 ₴ за 100 г. Серед фабрик: Loro Piana і Cariaggi (Італія). Підберемо під ваш виріб і порахуємо, скільки треба.» */
export function categoryMetaDescription(category: string, products: Product[], group?: GroupSummary): string {
  const inCategory = products.filter((p) => p.category === category)
  const byWeight = inCategory.some((p) => p.priceUnit === "г")
  const lengths = inCategory.filter((p) => p.length > 0 && (!byWeight || p.priceUnit === "г")).map((p) => p.length)
  const [min, max] = [Math.min(...lengths), Math.max(...lengths)]
  const length = lengths.length
    ? `${min === max ? min : `${min}–${max}`} м${byWeight ? " на 100 г" : ""}`
    : ""
  // The two Italian mills with the most colours in the category.
  const mills = new Map<string, number>()
  for (const p of inCategory) {
    const mill = italianMill(p.brand)
    if (mill) mills.set(mill, (mills.get(mill) ?? 0) + 1)
  }
  const top = [...mills].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([m]) => m)
  const count = group?.count ?? inCategory.length
  const stock = `${count} ${pluralUk(count, ["товар", "товари", "товарів"])} у наявності${
    group?.from ? `, від ${formatPriceShort(group.from.price)} за ${group.from.per}` : ""
  }.`
  const lead = [group?.composition && lower(group.composition), length].filter(Boolean).join(", ")
  return fit([
    { text: lead ? `${category}: ${lead}.` : `${category} в магазині пряжі SINCERITA.`, rank: 0 },
    { text: stock, rank: 4 },
    {
      // Not every colour of a category need be from them: «among».
      text:
        top.length > 1
          ? `Серед фабрик: ${top.join(" і ")} (Італія).`
          : top.length === 1 && `Є пряжа італійської фабрики ${top[0]}.`,
      rank: 2,
    },
    { text: "Підберемо під ваш виріб і порахуємо, скільки треба.", rank: 3 },
  ])
}
