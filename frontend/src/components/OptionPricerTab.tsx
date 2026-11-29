import { useMemo } from 'react'
import { Calculator, TrendingUp } from 'lucide-react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import {
  NSE_LOT_SIZES,
  STRIKE_INTERVALS,
  formatINR,
  type GreeksPricingResponse,
  type IndexSymbol,
  type OptionType,
} from '../api/client'

export interface PricerFormState {
  spot: number
  strike: number
  days_to_expiry: number
  volatility: number
  risk_free_rate: number
  option_type: OptionType
  market_price: string
}

interface OptionPricerTabProps {
  symbol: IndexSymbol
  form: PricerFormState
  onChange: (patch: Partial<PricerFormState>) => void
  greeks: GreeksPricingResponse | null
  loading: boolean
}

export function OptionPricerTab({
  symbol,
  form,
  onChange,
  greeks,
  loading,
}: OptionPricerTabProps) {
  const step = STRIKE_INTERVALS[symbol]
  const lotSize = NSE_LOT_SIZES[symbol]
  const premium = greeks?.price ?? 0

  const payoffSeries = useMemo(() => {
    const center = form.spot > 0 ? form.spot : 24200
    const minSpot = Math.max(50, Math.round(center - 1000))
    const maxSpot = Math.round(center + 1000)
    const gridStep = 25
    const points: Array<{
      underlying: number
      intrinsicPayoff: number
      netPnlUnit: number
      netPnlLotInr: number
    }> = []

    for (let s = minSpot; s <= maxSpot; s += gridStep) {
      const intrinsic =
        form.option_type === 'CE'
          ? Math.max(s - form.strike, 0)
          : Math.max(form.strike - s, 0)
      const netUnit = intrinsic - premium
      points.push({
        underlying: s,
        intrinsicPayoff: Number(intrinsic.toFixed(2)),
        netPnlUnit: Number(netUnit.toFixed(2)),
        netPnlLotInr: Number((netUnit * lotSize).toFixed(2)),
      })
    }
    return points
  }, [form.spot, form.strike, form.option_type, premium, lotSize])

  const gradientOffset = useMemo(() => {
    if (payoffSeries.length === 0) return 0.5
    const values = payoffSeries.map((d) => d.netPnlUnit)
    const dataMax = Math.max(...values)
    const dataMin = Math.min(...values)
    if (dataMax <= 0) return 0
    if (dataMin >= 0) return 1
    return dataMax / (dataMax - dataMin)
  }, [payoffSeries])

  const breakeven = useMemo(() => {
    if (!greeks) return null
    return form.option_type === 'CE' ? form.strike + greeks.price : form.strike - greeks.price
  }, [form.option_type, form.strike, greeks])

  const kpiCards = [
    {
      label: 'Theoretical Price',
      value: greeks ? `₹${greeks.price.toFixed(2)}` : '—',
      sub: greeks ? `1 Lot (${lotSize}u): ${formatINR(greeks.price * lotSize)}` : 'Black-Scholes-Merton',
      accent: 'text-cyan-300',
    },
    {
      label: 'Delta',
      value: greeks ? greeks.delta.toFixed(4) : '—',
      sub: greeks ? `Lot Δ: ${(greeks.delta * lotSize).toFixed(2)}` : '∂V / ∂S',
      accent: (greeks?.delta ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400',
    },
    {
      label: 'Gamma',
      value: greeks ? greeks.gamma.toFixed(5) : '—',
      sub: '∂²V / ∂S² convexity',
      accent: 'text-sky-300',
    },
    {
      label: 'Theta/Day',
      value: greeks ? `₹${greeks.theta.toFixed(2)}` : '—',
      sub: greeks ? `1 Lot/d: ${formatINR(greeks.theta * lotSize)}` : 'Annualized / 365',
      accent: 'text-rose-400',
    },
    {
      label: 'Vega 1%',
      value: greeks ? `₹${greeks.vega.toFixed(2)}` : '—',
      sub: greeks ? `1 Lot/+1% IV: ${formatINR(greeks.vega * lotSize)}` : 'Per +1% σ change',
      accent: 'text-emerald-300',
    },
    {
      label: 'Rho 1%',
      value: greeks ? `₹${greeks.rho.toFixed(2)}` : '—',
      sub: `RBI Benchmark r = ${(form.risk_free_rate * 100).toFixed(2)}%`,
      accent: 'text-amber-300',
    },
  ]

  return (
    <div className="space-y-4">
      {/* 6 KPI Sensitivity Strip */}
      <section className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-3">
        {kpiCards.map((card) => (
          <div
            key={card.label}
            className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-3.5 flex flex-col justify-between"
          >
            <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
              {card.label}
            </div>
            <div className={`mt-2 font-mono text-2xl font-bold tabular-nums ${card.accent}`}>
              {card.value}
            </div>
            <div className="mt-1.5 font-mono text-[11px] text-slate-500 tabular-nums">
              {card.sub}
            </div>
          </div>
        ))}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left 4 Cols: Interactive BSM Input Form */}
        <section className="lg:col-span-4 rounded-xl border border-slate-800/90 bg-[#0b1120] p-4 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
            <div className="flex items-center gap-2">
              <Calculator className="h-4 w-4 text-cyan-400" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                Contract Parameters ({symbol})
              </h2>
            </div>
            {loading && (
              <span className="font-mono text-[10px] text-cyan-400 animate-pulse">PRICING...</span>
            )}
          </div>

          {/* Option Type Toggle */}
          <div className="space-y-1.5">
            <span className="block text-[11px] uppercase tracking-wider text-slate-400">
              Option Type
            </span>
            <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-800 bg-slate-950 p-1 font-mono text-xs">
              {(['CE', 'PE'] as const).map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => onChange({ option_type: opt })}
                  className={`rounded-md py-2 font-semibold transition cursor-pointer ${
                    form.option_type === opt
                      ? opt === 'CE'
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                        : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt === 'CE' ? 'CE · European Call' : 'PE · European Put'}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-[11px] uppercase tracking-wider text-slate-400">Spot (S)</span>
              <input
                type="number"
                step={step}
                value={form.spot}
                onChange={(e) => onChange({ spot: Math.max(1, Number(e.target.value) || 0) })}
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 tabular-nums focus:border-cyan-500 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] uppercase tracking-wider text-slate-400">Strike (K)</span>
              <input
                type="number"
                step={step}
                value={form.strike}
                onChange={(e) => onChange({ strike: Math.max(1, Number(e.target.value) || 0) })}
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 tabular-nums focus:border-cyan-500 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] uppercase tracking-wider text-slate-400">
                Days to Expiry
              </span>
              <input
                type="number"
                min={0}
                max={365}
                value={form.days_to_expiry}
                onChange={(e) =>
                  onChange({ days_to_expiry: Math.max(0, Number(e.target.value) || 0) })
                }
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 tabular-nums focus:border-cyan-500 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] uppercase tracking-wider text-slate-400">
                Volatility (σ)
              </span>
              <input
                type="number"
                step="0.005"
                min={0}
                max={5}
                disabled={form.market_price.trim() !== ''}
                value={form.volatility}
                onChange={(e) =>
                  onChange({ volatility: Math.max(0, Number(e.target.value) || 0) })
                }
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 tabular-nums disabled:opacity-40 focus:border-cyan-500 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] uppercase tracking-wider text-slate-400">
                Risk-Free Rate
              </span>
              <input
                type="number"
                step="0.001"
                value={form.risk_free_rate}
                onChange={(e) => onChange({ risk_free_rate: Number(e.target.value) || 0 })}
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-sm text-slate-100 tabular-nums focus:border-cyan-500 focus:outline-none"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] uppercase tracking-wider text-cyan-400">
                Market LTP (Brent IV)
              </span>
              <input
                type="number"
                step="1"
                placeholder="Optional ₹"
                value={form.market_price}
                onChange={(e) => onChange({ market_price: e.target.value })}
                className="w-full rounded-lg border border-cyan-500/30 bg-slate-950 px-3 py-2 font-mono text-sm text-cyan-200 placeholder:text-slate-600 tabular-nums focus:border-cyan-400 focus:outline-none"
              />
            </label>
          </div>

          {/* Summary Diagnostics Box */}
          <div className="rounded-lg border border-slate-800/80 bg-slate-950/70 p-3 font-mono text-xs space-y-1.5">
            <div className="flex justify-between">
              <span className="text-slate-400">Solved / Input IV:</span>
              <span className="text-cyan-300 font-semibold tabular-nums">
                {greeks ? `${(greeks.implied_volatility * 100).toFixed(2)}%` : '—'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">Expiry Breakeven:</span>
              <span className="text-slate-100 font-semibold tabular-nums">
                {breakeven !== null ? breakeven.toFixed(2) : '—'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">Moneyness (S / K):</span>
              <span className="text-slate-300 tabular-nums">
                {form.strike > 0 ? ((form.spot / form.strike - 1) * 100).toFixed(2) : '0.00'}%
              </span>
            </div>
          </div>
        </section>

        {/* Right 8 Cols: Recharts AreaChart across Spot +/- 1,000 Points */}
        <section className="lg:col-span-8 rounded-xl border border-slate-800/90 bg-[#0b1120] p-4 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
            <div className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-emerald-400" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                Long {form.option_type} Expiry Payoff Profile (Spot ± 1,000 pts)
              </h2>
            </div>
            <div className="flex items-center gap-4 font-mono text-[11px] text-slate-400">
              <span>
                Spot: <strong className="text-cyan-300">{form.spot.toFixed(2)}</strong>
              </span>
              <span>
                Strike: <strong className="text-amber-300">{form.strike}</strong>
              </span>
              {breakeven !== null && (
                <span>
                  BEP: <strong className="text-emerald-300">{breakeven.toFixed(1)}</strong>
                </span>
              )}
            </div>
          </div>

          <div className="mt-4 h-[360px] w-full flex-1">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={payoffSeries} margin={{ top: 12, right: 20, left: 8, bottom: 8 }}>
                <defs>
                  <linearGradient id="payoffSplitFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset={0} stopColor="#10b981" stopOpacity={0.4} />
                    <stop offset={gradientOffset} stopColor="#10b981" stopOpacity={0.05} />
                    <stop offset={gradientOffset} stopColor="#f43f5e" stopOpacity={0.05} />
                    <stop offset={1} stopColor="#f43f5e" stopOpacity={0.35} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis
                  dataKey="underlying"
                  type="number"
                  domain={['dataMin', 'dataMax']}
                  stroke="#64748b"
                  tick={{ fill: '#94a3b8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                />
                <YAxis
                  stroke="#64748b"
                  tickFormatter={(v: number) => `₹${v}`}
                  tick={{ fill: '#94a3b8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#090e1a',
                    borderColor: '#1e293b',
                    borderRadius: '0.5rem',
                    fontSize: '12px',
                    fontFamily: 'JetBrains Mono',
                  }}
                  formatter={(val, name) => {
                    const num = Number(val)
                    if (name === 'netPnlUnit') {
                      return [
                        `₹${num.toFixed(2)} / unit (${formatINR(num * lotSize)} / lot)`,
                        'Net Expiry P&L',
                      ]
                    }
                    return [`₹${num.toFixed(2)}`, String(name)]
                  }}
                  labelFormatter={(lbl) => `Terminal Spot: ${lbl}`}
                />
                <ReferenceLine y={0} stroke="#475569" strokeWidth={1.5} />
                <ReferenceLine
                  x={form.spot}
                  stroke="#22d3ee"
                  strokeDasharray="4 4"
                  label={{ value: 'SPOT', fill: '#22d3ee', fontSize: 10, position: 'top' }}
                />
                <ReferenceLine
                  x={form.strike}
                  stroke="#fbbf24"
                  strokeDasharray="3 3"
                  label={{ value: 'STRIKE', fill: '#fbbf24', fontSize: 10, position: 'insideTopRight' }}
                />
                <Area
                  type="monotone"
                  dataKey="netPnlUnit"
                  stroke="#22d3ee"
                  strokeWidth={2}
                  fill="url(#payoffSplitFill)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </section>
      </div>
    </div>
  )
}
