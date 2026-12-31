import { BarChart } from "@/components/admin/bar-chart"
import { formatPriceShort } from "@/components/shop/data"
import { type SalesHistory, type SalesSource, monthlyRows } from "@/lib/sales-history"
import { longDay, plural } from "@/lib/stats-period"

// All sales since the first order, from KeyCRM's order history
// (lib/sales-history.ts), for /admin/assistant and /admin/telegram: totals of
// each source and of them all, orders by month, and a month table.

const uah = (n: number) => formatPriceShort(Math.round(n))
/** Categorical slots 1–3 of the charts' palette, as on the rest of the page. */
const COLORS = ["#2a78d6", "#eb6834", "#1baf7a"]

export interface SalesLine {
  source: SalesSource
  name: string
  note: string
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-4">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className="mt-1 text-2xl font-semibold text-zinc-900">{value}</p>
      {note && <p className="mt-1 text-xs text-zinc-500">{note}</p>}
    </div>
  )
}

const orders = (n: number) => `${n} ${plural(n, "замовлення", "замовлення", "замовлень")}`
const monthName = (m: string) =>
  new Date(`${m}-15T12:00:00Z`).toLocaleDateString("uk-UA", { month: "long", year: "numeric", timeZone: "UTC" }).replace(/ р\.$/, "")

export function SalesHistorySection({
  history,
  lines,
  title,
  footnote,
}: {
  history: SalesHistory | null
  /** The sources to add up: none of them holds another's orders. */
  lines: SalesLine[]
  title: string
  footnote?: string
}) {
  if (!history) {
    return (
      <section className="rounded-2xl border border-zinc-200 bg-white p-5 text-sm text-zinc-600">
        <h2 className="text-lg font-semibold text-zinc-900">{title}</h2>
        <p className="mt-2">Історію замовлень із KeyCRM саме зчитуємо. Оновіть сторінку за кілька хвилин.</p>
      </section>
    )
  }
  const sources = lines.map((l) => l.source)
  const total = sources.reduce(
    (t, s) => ({
      orders: t.orders + history[s].orders,
      revenue: t.revenue + history[s].revenue,
      cancelled: t.cancelled + history[s].cancelled,
      unpaid: t.unpaid + history[s].unpaid,
    }),
    { orders: 0, revenue: 0, cancelled: 0, unpaid: 0 },
  )
  const firstDay = sources.map((s) => history[s].firstDay).filter((d): d is string => !!d).sort()[0] ?? null
  const rows = monthlyRows(history, sources)
  const built = new Date(history.builtAt).toLocaleString("uk-UA", {
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Kyiv",
  })

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{title}</h2>
        <p className="text-sm text-zinc-500">
          За історією замовлень KeyCRM{firstDay ? `, з ${longDay(firstDay)}` : ""}. Без скасованих і повернених. Оновлено{" "}
          {built}.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {lines.length > 1 && (
          <Tile
            label="Разом"
            value={uah(total.revenue)}
            note={`${orders(total.orders)} · середній чек ${total.orders ? uah(total.revenue / total.orders) : "—"}`}
          />
        )}
        {lines.map((l) => {
          const s = history[l.source]
          return (
            <Tile
              key={l.source}
              label={l.name}
              value={uah(s.revenue)}
              note={`${orders(s.orders)}${s.firstDay ? ` з ${s.firstDay.split("-").reverse().join(".")}` : ""} · ${l.note}`}
            />
          )
        })}
        <Tile
          label="Скасовано й повернено"
          value={String(total.cancelled)}
          note={`ще не оплачено повністю: ${total.unpaid}`}
        />
      </div>

      {rows.length > 0 && (
        <BarChart
          title="Замовлення за місяцями"
          unit="month"
          series={lines.map((l, i) => ({ name: l.name, color: COLORS[i % COLORS.length] }))}
          data={rows.map((r) => ({ day: `${r.month}-01`, values: r.bySource.map((m) => m.orders) }))}
        />
      )}

      <details className="rounded-2xl border border-zinc-200 bg-white">
        <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-zinc-900">Таблиця за місяцями</summary>
        <div className="overflow-x-auto border-t border-zinc-200">
          <table className="w-full text-sm tabular-nums">
            <thead>
              <tr className="text-left text-xs text-zinc-500">
                <th className="px-4 py-2 font-medium">Місяць</th>
                {lines.map((l) => (
                  <th key={l.source} className="whitespace-nowrap px-3 py-2 text-right font-medium">
                    {l.name}
                  </th>
                ))}
                {lines.length > 1 && <th className="whitespace-nowrap px-3 py-2 text-right font-medium">Разом</th>}
              </tr>
            </thead>
            <tbody>
              {[...rows].reverse().map((r) => {
                const sum = r.bySource.reduce((t, m) => ({ orders: t.orders + m.orders, revenue: t.revenue + m.revenue }), {
                  orders: 0,
                  revenue: 0,
                })
                return (
                  <tr key={r.month} className="border-t border-zinc-100 text-zinc-700">
                    <td className="whitespace-nowrap px-4 py-2">{monthName(r.month)}</td>
                    {r.bySource.map((m, i) => (
                      <td key={i} className="whitespace-nowrap px-3 py-2 text-right">
                        {m.orders ? `${m.orders} · ${uah(m.revenue)}` : "—"}
                      </td>
                    ))}
                    {lines.length > 1 && (
                      <td className="whitespace-nowrap px-3 py-2 text-right font-medium text-zinc-900">
                        {sum.orders ? `${sum.orders} · ${uah(sum.revenue)}` : "—"}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </details>

      {footnote && <p className="text-sm text-zinc-500">{footnote}</p>}
    </section>
  )
}
