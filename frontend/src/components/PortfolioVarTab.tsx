import { useMemo } from 'react'
import { Layers, Plus, ShieldAlert, Trash2 } from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import {
  NSE_LOT_SIZES,
  STRIKE_INTERVALS,
  formatINR,
  snapStrikeToAtm,
  type IndexSymbol,
  type OptionType,
  type PortfolioPositionLeg,
  type PortfolioVaRResponse,
} from '../api/client'

interface PortfolioVarTabProps {
  symbol: IndexSymbol
  portfolioSpot: number
  onSpotChange: (spot: number) => void
  annualVol: number
  onAnnualVolChange: (vol: number) => void
  legs: PortfolioPositionLeg[]
  onLegsChange: (legs: PortfolioPositionLeg[]) => void
  varResult: PortfolioVaRResponse | null
  loading: boolean
}

export function PortfolioVarTab({
  symbol,
  portfolioSpot,
  onSpotChange,
  annualVol,
  onAnnualVolChange,
  legs,
  onLegsChange,
  varResult,
  loading,
}: PortfolioVarTabProps) {
  const lotSize = NSE_LOT_SIZES[symbol]
  const strikeStep = STRIKE_INTERVALS[symbol]

  const applyPreset = (preset: 'short_2lot_straddle' | 'short_iron_condor' | 'long_straddle') => {
    const atm = snapStrikeToAtm(portfolioSpot, symbol)
    const wing = strikeStep * 6
    const twoLots = lotSize * 2

    if (preset === 'short_2lot_straddle') {
      onLegsChange([
        {
          id: crypto.randomUUID(),
          strike: atm,
          days_to_expiry: 7,
          option_type: 'CE',
          quantity: -twoLots,
          iv: annualVol,
        },
        {
          id: crypto.randomUUID(),
          strike: atm,
          days_to_expiry: 7,
          option_type: 'PE',
          quantity: -twoLots,
          iv: annualVol,
        },
      ])
    } else if (preset === 'short_iron_condor') {
      onLegsChange([
        {
          id: crypto.randomUUID(),
          strike: atm + wing,
          days_to_expiry: 7,
          option_type: 'CE',
          quantity: -twoLots,
          iv: Number((annualVol * 0.94).toFixed(4)),
        },
        {
          id: crypto.randomUUID(),
          strike: atm + wing * 2,
          days_to_expiry: 7,
          option_type: 'CE',
          quantity: twoLots,
          iv: Number((annualVol * 0.91).toFixed(4)),
        },
        {
          id: crypto.randomUUID(),
          strike: atm - wing,
          days_to_expiry: 7,
          option_type: 'PE',
          quantity: -twoLots,
          iv: Number((annualVol * 1.08).toFixed(4)),
        },
        {
          id: crypto.randomUUID(),
          strike: atm - wing * 2,
          days_to_expiry: 7,
          option_type: 'PE',
          quantity: twoLots,
          iv: Number((annualVol * 1.15).toFixed(4)),
        },
      ])
    } else {
      onLegsChange([
        {
          id: crypto.randomUUID(),
          strike: atm,
          days_to_expiry: 7,
          option_type: 'CE',
          quantity: twoLots,
          iv: annualVol,
        },
        {
          id: crypto.randomUUID(),
          strike: atm,
          days_to_expiry: 7,
          option_type: 'PE',
          quantity: twoLots,
          iv: annualVol,
        },
      ])
    }
  }

  const addLeg = () => {
    const atm = snapStrikeToAtm(portfolioSpot, symbol)
    onLegsChange([
      ...legs,
      {
        id: crypto.randomUUID(),
        strike: atm,
        days_to_expiry: 7,
        option_type: 'CE',
        quantity: -lotSize * 2,
        iv: annualVol,
      },
    ])
  }

  const updateLeg = (id: string, patch: Partial<PortfolioPositionLeg>) => {
    onLegsChange(legs.map((leg) => (leg.id === id ? { ...leg, ...patch } : leg)))
  }

  const removeLeg = (id: string) => {
    onLegsChange(legs.filter((leg) => leg.id !== id))
  }

  const varComparisonData = useMemo(() => {
    if (!varResult) return []
    return [
      {
        model: 'Delta-Normal VaR',
        varInr: Number(varResult.delta_normal_var_inr.toFixed(2)),
        color: '#38bdf8',
      },
      {
        model: 'Delta-Gamma VaR',
        varInr: Number(varResult.delta_gamma_var_inr.toFixed(2)),
        color: '#f43f5e',
      },
    ]
  }, [varResult])

  const tailAmplification = useMemo(() => {
    if (!varResult || varResult.delta_normal_var_inr <= 0) return null
    return varResult.delta_gamma_var_inr / varResult.delta_normal_var_inr
  }, [varResult])

  return (
    <div className="space-y-4">
      {/* Net Portfolio Greeks & VaR Summary Cards */}
      <section className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-3">
        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-3.5">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Net MTM (INR)</div>
          <div className="mt-2 font-mono text-xl font-bold text-slate-100 tabular-nums">
            {varResult ? formatINR(varResult.mtm_value_inr) : '—'}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            {legs.length} active leg{legs.length === 1 ? '' : 's'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-3.5">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Net Delta (Δ)</div>
          <div className="mt-2 font-mono text-xl font-bold text-cyan-300 tabular-nums">
            {varResult ? varResult.delta.toFixed(2) : '—'}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">Index equivalent units</div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-3.5">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Net Gamma (Γ)</div>
          <div
            className={`mt-2 font-mono text-xl font-bold tabular-nums ${
              (varResult?.gamma ?? 0) < 0 ? 'text-rose-400' : 'text-emerald-400'
            }`}
          >
            {varResult ? varResult.gamma.toFixed(4) : '—'}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            {(varResult?.gamma ?? 0) < 0 ? 'Short convexity exposure' : 'Long convexity cushion'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-3.5">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Theta / Day</div>
          <div
            className={`mt-2 font-mono text-xl font-bold tabular-nums ${
              (varResult?.theta_daily_inr ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {varResult ? formatINR(varResult.theta_daily_inr) : '—'}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">Daily carry (INR / 365)</div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-3.5">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">Vega 1% (INR)</div>
          <div className="mt-2 font-mono text-xl font-bold text-slate-100 tabular-nums">
            {varResult ? formatINR(varResult.vega_1pct_inr) : '—'}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">Per +1% IV parallel shift</div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-3.5">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">99% 1D Shock</div>
          <div className="mt-2 font-mono text-xl font-bold text-amber-300 tabular-nums">
            {varResult ? `±${varResult.expected_shock.toFixed(1)} pts` : '—'}
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-500">
            σ₁d = {varResult ? `${(varResult.daily_vol * 100).toFixed(2)}%` : '—'}
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left 7 Cols: Multi-Leg Position Builder */}
        <section className="lg:col-span-7 rounded-xl border border-slate-800/90 bg-[#0b1120] p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-cyan-400" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                Multi-Leg Position Book ({symbol} · 1 Lot = {lotSize}u)
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => applyPreset('short_2lot_straddle')}
                className="rounded border border-slate-700 bg-slate-900 hover:border-cyan-500/50 px-2.5 py-1 text-xs text-slate-200 transition cursor-pointer"
              >
                Short 2-Lot Straddle (-{lotSize * 2})
              </button>
              <button
                type="button"
                onClick={() => applyPreset('short_iron_condor')}
                className="rounded border border-slate-700 bg-slate-900 hover:border-cyan-500/50 px-2.5 py-1 text-xs text-slate-200 transition cursor-pointer"
              >
                Iron Condor
              </button>
              <button
                type="button"
                onClick={() => applyPreset('long_straddle')}
                className="rounded border border-slate-700 bg-slate-900 hover:border-cyan-500/50 px-2.5 py-1 text-xs text-slate-200 transition cursor-pointer"
              >
                Long Straddle
              </button>
              <button
                type="button"
                onClick={addLeg}
                className="flex items-center gap-1 rounded bg-cyan-600 hover:bg-cyan-500 px-2.5 py-1 text-xs font-semibold text-slate-950 transition cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" /> Add Leg
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs">
            <label className="flex items-center gap-2">
              <span className="text-slate-400">Underlying Spot:</span>
              <input
                type="number"
                step={strikeStep}
                value={portfolioSpot}
                onChange={(e) => onSpotChange(Math.max(1, Number(e.target.value) || 0))}
                className="w-28 rounded-md border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 tabular-nums focus:border-cyan-500 focus:outline-none"
              />
            </label>
            <label className="flex items-center gap-2">
              <span className="text-slate-400">Annualized Vol (σ):</span>
              <input
                type="number"
                step="0.005"
                value={annualVol}
                onChange={(e) => onAnnualVolChange(Math.max(0.01, Number(e.target.value) || 0.145))}
                className="w-24 rounded-md border border-slate-800 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 tabular-nums focus:border-cyan-500 focus:outline-none"
              />
            </label>
            {loading && (
              <span className="font-mono text-[11px] text-cyan-400 animate-pulse">
                EVALUATING...
              </span>
            )}
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-800/80">
            <table className="w-full text-left font-mono text-xs tabular-nums">
              <thead className="bg-slate-900/90 text-[10px] uppercase text-slate-400">
                <tr>
                  <th className="px-3 py-2.5">Side</th>
                  <th className="px-3 py-2.5">Option</th>
                  <th className="px-3 py-2.5">Strike</th>
                  <th className="px-3 py-2.5">DTE</th>
                  <th className="px-3 py-2.5">Quantity</th>
                  <th className="px-3 py-2.5">IV (σ)</th>
                  <th className="px-3 py-2.5 text-right">Remove</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {legs.map((leg) => {
                  const isShort = leg.quantity < 0
                  return (
                    <tr key={leg.id} className="bg-slate-950/50 hover:bg-slate-900/50">
                      <td className="px-3 py-2">
                        <span
                          className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            isShort
                              ? 'border border-rose-500/30 bg-rose-500/15 text-rose-300'
                              : 'border border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                          }`}
                        >
                          {isShort ? 'SHORT' : 'LONG'}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        <select
                          value={leg.option_type}
                          onChange={(e) =>
                            updateLeg(leg.id, { option_type: e.target.value as OptionType })
                          }
                          className="rounded border border-slate-800 bg-slate-900 px-2 py-1 text-xs text-slate-100"
                        >
                          <option value="CE">CE</option>
                          <option value="PE">PE</option>
                        </select>
                      </td>
                      <td className="px-3 py-2">
                        <input
                          type="number"
                          step={strikeStep}
                          value={leg.strike}
                          onChange={(e) =>
                            updateLeg(leg.id, { strike: Math.max(1, Number(e.target.value) || 0) })
                          }
                          className="w-24 rounded border border-slate-800 bg-slate-900 px-2 py-1 text-slate-100 tabular-nums"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          type="number"
                          min={0}
                          value={leg.days_to_expiry}
                          onChange={(e) =>
                            updateLeg(leg.id, {
                              days_to_expiry: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          className="w-16 rounded border border-slate-800 bg-slate-900 px-2 py-1 text-slate-100 tabular-nums"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          type="number"
                          step={lotSize}
                          value={leg.quantity}
                          onChange={(e) =>
                            updateLeg(leg.id, { quantity: Number(e.target.value) || 0 })
                          }
                          className="w-20 rounded border border-slate-800 bg-slate-900 px-2 py-1 text-slate-100 tabular-nums"
                        />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          type="number"
                          step="0.005"
                          value={leg.iv ?? annualVol}
                          onChange={(e) =>
                            updateLeg(leg.id, { iv: Math.max(0, Number(e.target.value) || 0) })
                          }
                          className="w-20 rounded border border-slate-800 bg-slate-900 px-2 py-1 text-slate-100 tabular-nums"
                        />
                      </td>
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => removeLeg(leg.id)}
                          className="text-slate-500 hover:text-rose-400 transition cursor-pointer"
                          title="Delete position leg"
                        >
                          <Trash2 className="h-4 w-4 inline" />
                        </button>
                      </td>
                    </tr>
                  )
                })}
                {legs.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                      No active legs. Click &ldquo;Add Leg&rdquo; or select a strategy preset above.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Right 5 Cols: Recharts BarChart Comparing Delta-Normal vs Delta-Gamma VaR */}
        <section className="lg:col-span-5 rounded-xl border border-slate-800/90 bg-[#0b1120] p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-rose-400" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                1-Day 99% VaR Comparison (INR)
              </h2>
            </div>
            {varResult && varResult.gamma < 0 && (
              <span className="rounded border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 font-mono text-[10px] text-rose-300">
                SHORT-GAMMA TAIL RISK
              </span>
            )}
          </div>

          <div className="my-3 h-[250px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={varComparisonData}
                margin={{ top: 16, right: 20, left: 12, bottom: 8 }}
                barSize={64}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                <XAxis
                  dataKey="model"
                  stroke="#64748b"
                  tick={{ fill: '#cbd5e1', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                />
                <YAxis
                  stroke="#64748b"
                  tickFormatter={(v: number) => formatINR(v)}
                  tick={{ fill: '#94a3b8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                />
                <Tooltip
                  cursor={{ fill: '#1e293b', opacity: 0.35 }}
                  contentStyle={{
                    backgroundColor: '#090e1a',
                    borderColor: '#1e293b',
                    borderRadius: '0.5rem',
                    fontSize: '12px',
                    fontFamily: 'JetBrains Mono',
                  }}
                  formatter={(value) => [formatINR(Number(value)), '1D 99% VaR']}
                />
                <Bar dataKey="varInr" radius={[6, 6, 0, 0]}>
                  {varComparisonData.map((entry) => (
                    <Cell key={entry.model} fill={entry.color} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div className="rounded-lg border border-slate-800/80 bg-slate-950/80 p-3 font-mono text-xs space-y-1.5">
            <div className="flex justify-between">
              <span className="text-sky-300">Delta-Normal VaR (Linear):</span>
              <span className="font-semibold text-slate-100 tabular-nums">
                {varResult ? formatINR(varResult.delta_normal_var_inr) : '—'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-rose-400">Delta-Gamma VaR (2nd-Order Taylor):</span>
              <span className="font-bold text-rose-300 tabular-nums">
                {varResult ? formatINR(varResult.delta_gamma_var_inr) : '—'}
              </span>
            </div>
            {tailAmplification !== null && tailAmplification > 1.05 && (
              <div className="pt-1 text-[11px] font-sans text-slate-400 border-t border-slate-800/80">
                Quadratic convexity (<code className="font-mono text-rose-300">0.5 · Γ · dS²</code>)
                increases worst-case 1-day 99% loss by{' '}
                <span className="font-mono font-semibold text-rose-400">
                  {tailAmplification.toFixed(2)}x
                </span>{' '}
                over linear Delta-Normal VaR.
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
