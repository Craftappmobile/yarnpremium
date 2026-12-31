// The periods of the statistics pages (/admin/assistant, /admin/telegram):
// 7, 30 and 90 days, half a year, a year and all the time there is data for.
// Longer presets show up once the data reaches back that far.

/** The first Kyiv day any daily counter can hold: the assistant's from 3.10.2026, the channel's later. */
export const FIRST_DAY = "2026-10-01"

export const kyivDay = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Kyiv" }).format(d)

const asDate = (day: string) => new Date(`${day}T12:00:00Z`)
const dayDiff = (from: string, to: string) => Math.round((asDate(to).getTime() - asDate(from).getTime()) / 86400_000)

export const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10
  const m100 = n % 100
  if (m10 === 1 && m100 !== 11) return one
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few
  return many
}

/** «3 жовтня 2026 року» */
export const longDay = (day: string) =>
  `${asDate(day).toLocaleDateString("uk-UA", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}`.replace(
    / р\.$/,
    " року",
  )

const PRESETS: { days: number; label: string }[] = [
  { days: 7, label: "7 днів" },
  { days: 30, label: "30 днів" },
  { days: 90, label: "90 днів" },
  { days: 182, label: "Пів року" },
  { days: 365, label: "Рік" },
]

export interface PeriodChoice {
  /** The value of ?days= */
  value: string
  label: string
}

export interface Period {
  /** The value of ?days= */
  value: string
  /** How many days to read, today included. */
  days: number
  all: boolean
}

/** Days from FIRST_DAY to today, both included. */
export function daysSinceStart(now = new Date()): number {
  return dayDiff(FIRST_DAY, kyivDay(now)) + 1
}

/** The presets the data already covers, then «Весь час». */
export function periodChoices(now = new Date()): PeriodChoice[] {
  const since = daysSinceStart(now)
  return [
    ...PRESETS.filter((p) => p.days < since).map((p) => ({ value: String(p.days), label: p.label })),
    { value: "all", label: "Весь час" },
  ]
}

/** The period of ?days=, 30 days if it is missing or unknown. */
export function readPeriod(param: string | string[] | undefined, now = new Date()): Period {
  const since = daysSinceStart(now)
  if (param === "all") return { value: "all", days: since, all: true }
  const preset = PRESETS.find((p) => String(p.days) === param)
  const days = preset?.days ?? 30
  return { value: String(days), days: Math.min(days, since), all: false }
}

/**
 * The period in words, to open a sentence: «За 30 днів», or for all the time
 * «З 3 жовтня 2026 року» (the first day with data).
 */
export function periodText(p: Period, firstDay: string | null): string {
  if (p.all) return firstDay ? `З ${longDay(firstDay)}` : "За весь час"
  return `За ${p.days} ${plural(p.days, "день", "дні", "днів")}`
}

/** Days newest first: drops the days before the first one holding any data (for «Весь час»). */
export function trimEmptyStart<T>(newestFirst: T[], hasData: (d: T) => boolean): T[] {
  let last = newestFirst.length - 1
  while (last > 0 && !hasData(newestFirst[last])) last--
  return newestFirst.slice(0, last + 1)
}

export type ChartUnit = "day" | "week" | "month"

/** Bars by day up to 3 months, by week up to about a year, by month beyond. */
export function chartUnit(days: number): ChartUnit {
  if (days <= 92) return "day"
  if (days <= 400) return "week"
  return "month"
}

export const unitTitle: Record<ChartUnit, string> = { day: "за днями", week: "за тижнями", month: "за місяцями" }

/** The day a bar of the given unit starts on: the day itself, its week's Monday, its month's 1st. */
export function bucketStart(day: string, unit: ChartUnit): string {
  if (unit === "day") return day
  if (unit === "month") return `${day.slice(0, 7)}-01`
  const d = asDate(day)
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}

/** Chart rows (chronological) summed into bars of the unit, each labelled by its first day. */
export function bucketize<R extends { day: string; values: number[] }>(rows: R[], unit: ChartUnit) {
  if (unit === "day") return rows.map((r) => ({ day: r.day, values: r.values }))
  const out: { day: string; values: number[] }[] = []
  for (const r of rows) {
    const start = bucketStart(r.day, unit)
    const last = out[out.length - 1]
    if (last?.day === start) last.values = last.values.map((v, k) => v + (r.values[k] ?? 0))
    else out.push({ day: start, values: [...r.values] })
  }
  return out
}
