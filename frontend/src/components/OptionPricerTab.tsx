import { useMemo } from 'react'
import { Calculator, RotateCcw, Scale, TrendingUp } from 'lucide-react'
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import {
  formatINR,
  type GreeksPricingResponse,
  type IndexMetadata,
  type IndexSymbol,
  type OptionType,
  type PricingModelMode,
  type StrikeOIBreakdown,
} from '../api/client'

export interface PricerFormState {
  spot: number
  strike: number
  days_to_expiry: number
  volatility: number
  risk_free_rate: number
  pricing_model: PricingModelMode
  option_type: OptionType
  market_price: string
}

interface OptionPricerTabProps {
  symbol: IndexSymbol
  indexMeta: IndexMetadata
  form: PricerFormState
  syntheticFuture: number
  timeToExpiryYears: number
  atmIvDecimal: number
  strikesOi: StrikeOIBreakdown[]
  hasWhatIfOverrides: boolean
  onResetToLiveMarket: () => void
  dteLocked: boolean
  onChange: (
    patch: Partial<PricerFormState>,
    opts?: { manualSpotLock?: boolean; manualDteLock?: boolean; manualVolEdit?: boolean },
  ) => void
  spotLocked: boolean
  onToggleSpotLock: () => void
  greeks: GreeksPricingResponse | null
  loading: boolean
}

function normCdf(x: number): number {
  const a1 = 0.254829592
  const a2 = -0.284496736
  const a3 = 1.421413741
  const a4 = -1.453152027
  const a5 = 1.061405429
  const p = 0.3275911
  const sign = x < 0 ? -1 : 1
  const absX = Math.abs(x) / Math.sqrt(2)
  const t = 1.0 / (1.0 + p * absX)
  const y =
    1.0 -
    ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-absX * absX)
  return 0.5 * (1.0 + sign * y)
}

function black76TheoreticalPrice(
  f: number,
  k: number,
  tYears: number,
  sigma: number,
  optionType: OptionType,
): number {
  if (tYears <= 0 || sigma <= 0) {
    return optionType === 'CE' ? Math.max(f - k, 0) : Math.max(k - f, 0)
  }
  const sqrtT = Math.sqrt(tYears)
  const d1 = (Math.log(f / k) + 0.5 * sigma * sigma * tYears) / (sigma * sqrtT)
  const d2 = d1 - sigma * sqrtT
  if (optionType === 'CE') {
    return f * normCdf(d1) - k * normCdf(d2)
  }
  return k * normCdf(-d2) - f * normCdf(-d1)
}

function bsmTheoreticalPrice(
  s: number,
  k: number,
  tYears: number,
  r: number,
  sigma: number,
  optionType: OptionType,
): number {
  if (tYears <= 0 || sigma <= 0) {
    const df = tYears > 0 ? Math.exp(-r * tYears) : 1
    return optionType === 'CE' ? Math.max(s - k * df, 0) : Math.max(k * df - s, 0)
  }
  const sqrtT = Math.sqrt(tYears)
  const d1 = (Math.log(s / k) + (r + 0.5 * sigma * sigma) * tYears) / (sigma * sqrtT)
  const d2 = d1 - sigma * sqrtT
  const discK = k * Math.exp(-r * tYears)
  if (optionType === 'CE') {
    return s * normCdf(d1) - discK * normCdf(d2)
  }
  return discK * normCdf(-d2) - s * normCdf(-d1)
}

export function OptionPricerTab({
  symbol,
  indexMeta,
  form,
  syntheticFuture,
  timeToExpiryYears,
  atmIvDecimal,
  strikesOi,
  hasWhatIfOverrides,
  onResetToLiveMarket,
  dteLocked,
  onChange,
  spotLocked,
  onToggleSpotLock,
  greeks,
  loading,
}: OptionPricerTabProps) {
  const step = indexMeta.strike_step
  const lotSize = indexMeta.lot_size
  const chartSpan = indexMeta.chart_window
  const fairValue = greeks?.price ?? 0
  const effectiveSigma =
    greeks && greeks.implied_volatility > 0 ? greeks.implied_volatility : form.volatility
  const effectiveForward =
    spotLocked || syntheticFuture <= 0 ? form.spot : syntheticFuture
  const forwardBasis = effectiveForward - form.spot
  const tYears =
    !dteLocked && timeToExpiryYears > 0
      ? timeToExpiryYears
      : Math.max(form.days_to_expiry, 0) / 365

  // Live Chain Market LTP lookup for selected strike & option_type
  const matchedChainRow = useMemo(
    () => strikesOi.find((r) => r.strike_price === form.strike) ?? null,
    [strikesOi, form.strike],
  )
  const liveChainLtp = matchedChainRow
    ? form.option_type === 'CE'
      ? matchedChainRow.call_ltp
      : matchedChainRow.put_ltp
    : 0
  const customMktLtp =
    form.market_price.trim() !== '' && Number(form.market_price) > 0
      ? Number(form.market_price)
      : 0
  const referenceMarketLtp = customMktLtp > 0 ? customMktLtp : liveChainLtp
  const costBasis = referenceMarketLtp > 0 ? referenceMarketLtp : fairValue

  // Fair Value vs. Market LTP mispricing edge
  const mispricingDiff =
    greeks && referenceMarketLtp > 0 ? referenceMarketLtp - greeks.price : null

  // ±1σ Expected Move Range: Spot ± Spot * ATM_IV * sqrt(T)
  const coneVol = atmIvDecimal > 0 ? atmIvDecimal : effectiveSigma
  const expectedMovePts = form.spot * Math.max(coneVol, 0.01) * Math.sqrt(Math.max(tYears, 0))
  const lower1Sigma = Number((form.spot - expectedMovePts).toFixed(2))
  const upper1Sigma = Number((form.spot + expectedMovePts).toFixed(2))

  const payoffSeries = useMemo(() => {
    const center = form.spot > 0 ? form.spot : indexMeta.fallback_spot
    const minSpot = Math.max(50, Math.round(center - chartSpan))
    const maxSpot = Math.round(center + chartSpan)
    const gridStep = Math.max(10, Math.round((chartSpan * 2) / 88))
    const points: Array<{
      underlying: number
      intrinsicPayoff: number
      netPnlUnit: number
      t0PnlUnit: number
      netPnlLotInr: number
    }> = []

    for (let s = minSpot; s <= maxSpot; s += gridStep) {
      const intrinsic =
        form.option_type === 'CE'
          ? Math.max(s - form.strike, 0)
          : Math.max(form.strike - s, 0)
      const netUnit = intrinsic - costBasis
      const theoVal =
        form.pricing_model === 'bsm'
          ? bsmTheoreticalPrice(
              s,
              form.strike,
              tYears,
              form.risk_free_rate,
              effectiveSigma,
              form.option_type,
            )
          : black76TheoreticalPrice(
              Math.max(1, s + forwardBasis),
              form.strike,
              tYears,
              effectiveSigma,
              form.option_type,
            )
      const t0Unit = theoVal - costBasis
      points.push({
        underlying: s,
        intrinsicPayoff: Number(intrinsic.toFixed(2)),
        netPnlUnit: Number(netUnit.toFixed(2)),
        t0PnlUnit: Number(t0Unit.toFixed(2)),
        netPnlLotInr: Number((netUnit * lotSize).toFixed(2)),
      })
    }
    return points
  }, [
    form.spot,
    form.strike,
    form.option_type,
    form.pricing_model,
    form.risk_free_rate,
    forwardBasis,
    indexMeta.fallback_spot,
    chartSpan,
    costBasis,
    lotSize,
    tYears,
    effectiveSigma,
  ])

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
    if (costBasis <= 0) return null
    return form.option_type === 'CE' ? form.strike + costBasis : form.strike - costBasis
  }, [form.option_type, form.strike, costBasis])

  const spotSliderMin = Math.max(step, Math.round((form.spot * 0.92) / step) * step)
  const spotSliderMax = Math.round((form.spot * 1.08) / step) * step

  return (
    <div className="space-y-4 overflow-visible">
      {/* Top 6 KPI Strip: Fair Value vs Market LTP + 4 Primary Greeks + Syn Future / ±1σ Move */}
      <section className="overflow-visible grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3.5">
        {/* Card 1: Black-76 Theoretical Fair Value */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[118px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Fair Value ({form.pricing_model === 'bsm' ? 'BSM' : 'Black-76'})
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[#38BDF8]">
            {greeks ? `₹${greeks.price.toFixed(2)}` : '—'}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            {greeks
              ? `1 Lot (${lotSize}u): ${formatINR(greeks.price * lotSize)}`
              : 'Synthetic Forward Engine'}
          </div>
        </div>

        {/* Card 2: Fair Value vs. Market LTP Comparison Card */}
        <div className="overflow-visible rounded-xl border border-[#00B4D8]/35 bg-[#111520] p-4 min-h-[118px] flex flex-col justify-between">
          <div className="flex items-center justify-between gap-1 text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Fair Value vs Market LTP</span>
            <Scale className="h-3.5 w-3.5 shrink-0 text-[#38BDF8]" />
          </div>
          <div className="mt-2 font-mono text-xl font-bold tabular-nums text-[#F1F5F9]">
            {referenceMarketLtp > 0 ? `LTP ₹${referenceMarketLtp.toFixed(2)}` : 'No Chain Quote'}
          </div>
          <div className="mt-1.5">
            {mispricingDiff === null ? (
              <span className="inline-block rounded border border-[#1E2538] bg-[#171D2B] px-2 py-0.5 font-mono text-[10px] text-[#94A3B8]">
                Select active chain strike
              </span>
            ) : Math.abs(mispricingDiff) <= 0.05 ? (
              <span className="inline-block rounded border border-[#00B4D8]/45 bg-[#00B4D8]/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#38BDF8] tabular-nums">
                FAIRLY PRICED (±₹0.05)
              </span>
            ) : mispricingDiff > 0 ? (
              <span className="inline-block rounded border border-[#FF3B5C]/45 bg-[#FF3B5C]/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#FF3B5C] tabular-nums">
                OVERPRICED by ₹{mispricingDiff.toFixed(2)}
              </span>
            ) : (
              <span className="inline-block rounded border border-[#00E5A0]/45 bg-[#00E5A0]/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#00E5A0] tabular-nums">
                UNDERPRICED by ₹{Math.abs(mispricingDiff).toFixed(2)}
              </span>
            )}
          </div>
        </div>

        {/* Card 3: Delta */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[118px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Delta (Δ)
          </div>
          <div
            className={`mt-2 font-mono text-2xl font-bold tabular-nums ${
              (greeks?.delta ?? 0) >= 0 ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'
            }`}
          >
            {greeks ? greeks.delta.toFixed(2) : '—'}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            {greeks
              ? `Exact: ${greeks.delta.toFixed(4)} · Lot Δ: ${(greeks.delta * lotSize).toFixed(1)}`
              : 'N(d₁) Sensitivity'}
          </div>
        </div>

        {/* Card 4: Theta / Day */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[118px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Theta / Day (Θ)
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[#FF3B5C]">
            {greeks ? `₹${greeks.theta.toFixed(2)}` : '—'}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            {greeks ? `1 Lot/d: ${formatINR(greeks.theta * lotSize)}` : 'Calendar decay / 365'}
          </div>
        </div>

        {/* Card 5: Vega & Gamma */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[118px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Vega 1% (ν) &amp; Gamma (Γ)
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[#C084FC]">
            {greeks ? `₹${greeks.vega.toFixed(2)}` : '—'}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            {greeks
              ? `Γ: ${greeks.gamma.toFixed(5)} · Lot ν: ${formatINR(greeks.vega * lotSize)}`
              : 'Per +1% IV shift'}
          </div>
        </div>

        {/* Card 6: Synthetic Forward & ±1σ Expected Move */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[118px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Syn Future (F) &amp; ±1σ Cone
          </div>
          <div className="mt-2 font-mono text-xl font-bold tabular-nums text-[#F1F5F9]">
            ₹{effectiveForward.toFixed(2)}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#38BDF8] tabular-nums">
            ±1σ: ±{expectedMovePts.toFixed(0)} pts ({(tYears * 365).toFixed(2)}d)
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left 4 Cols: Black-76 / BSM What-If Simulator Controls */}
        <section className="lg:col-span-4 rounded-xl border border-[#1E2538] bg-[#111520] p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2538] pb-3">
            <div className="flex items-center gap-2">
              <Calculator className="h-4 w-4 text-[#38BDF8]" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F1F5F9]">
                {symbol} · {indexMeta.exchange} (Step {step} · Lot {lotSize})
              </h2>
            </div>
            <div className="flex items-center gap-2">
              {hasWhatIfOverrides && (
                <button
                  type="button"
                  onClick={onResetToLiveMarket}
                  className="inline-flex items-center gap-1 rounded-md border border-[#00B4D8]/60 bg-[#00B4D8]/15 px-2.5 py-1 font-mono text-[10px] font-semibold text-[#38BDF8] hover:bg-[#00B4D8] hover:text-[#090B10] cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  Reset to Live Market
                </button>
              )}
              {loading && (
                <span className="font-mono text-[10px] font-semibold text-[#A855F7]">
                  PRICING...
                </span>
              )}
            </div>
          </div>

          {/* Model & Option Type Segmented Controls */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <span className="block text-[10px] uppercase tracking-wider text-[#94A3B8]">
                Pricing Engine
              </span>
              <div className="grid grid-cols-2 gap-1 rounded-lg border border-[#1E2538] bg-[#090B10] p-0.5 font-mono text-[11px]">
                {(
                  [
                    { id: 'black76', label: 'Black-76 (F)' },
                    { id: 'bsm', label: 'BSM (5.5%)' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() =>
                      onChange({
                        pricing_model: m.id,
                        risk_free_rate: m.id === 'bsm' ? 0.055 : form.risk_free_rate,
                      })
                    }
                    className={`rounded py-1.5 font-semibold cursor-pointer ${
                      form.pricing_model === m.id
                        ? 'bg-[#00B4D8] text-[#090B10]'
                        : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <span className="block text-[10px] uppercase tracking-wider text-[#94A3B8]">
                Option Type
              </span>
              <div className="grid grid-cols-2 gap-1 rounded-lg border border-[#1E2538] bg-[#090B10] p-0.5 font-mono text-[11px]">
                {(['CE', 'PE'] as const).map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => onChange({ option_type: opt })}
                    className={`rounded py-1.5 font-semibold cursor-pointer ${
                      form.option_type === opt
                        ? opt === 'CE'
                          ? 'bg-[#00E5A0] text-[#090B10]'
                          : 'bg-[#FF3B5C] text-[#090B10]'
                        : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                    }`}
                  >
                    {opt === 'CE' ? 'CALL (CE)' : 'PUT (PE)'}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Interactive What-If Sliders + Exact Numeric Inputs */}
          <div className="space-y-3">
            {/* Spot Slider */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="uppercase tracking-wider text-[#94A3B8]">
                  What-If Spot (S)
                </span>
                <button
                  type="button"
                  onClick={onToggleSpotLock}
                  className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold cursor-pointer ${
                    spotLocked
                      ? 'bg-[#171D2B] text-[#F59E0B] border border-[#F59E0B]/40'
                      : 'bg-[#00B4D8]/20 text-[#38BDF8] border border-[#00B4D8]/50'
                  }`}
                >
                  {spotLocked ? 'WHAT-IF OVERRIDE' : 'LIVE STREAM'}
                </button>
              </div>
              <div className="flex items-center gap-2.5">
                <input
                  type="range"
                  min={spotSliderMin}
                  max={spotSliderMax}
                  step={Math.max(5, Math.round(step / 5))}
                  value={form.spot}
                  onChange={(e) =>
                    onChange(
                      { spot: Math.max(1, Number(e.target.value) || 0) },
                      { manualSpotLock: true },
                    )
                  }
                  className="w-full accent-[#00B4D8] cursor-pointer"
                />
                <input
                  type="number"
                  step={step}
                  value={form.spot}
                  onChange={(e) =>
                    onChange(
                      { spot: Math.max(1, Number(e.target.value) || 0) },
                      { manualSpotLock: true },
                    )
                  }
                  className="w-28 shrink-0 rounded-lg border border-[#1E2538] bg-[#090B10] px-2.5 py-1.5 font-mono text-xs text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-[11px] uppercase tracking-wider text-[#94A3B8]">
                  Strike (K)
                </span>
                <input
                  type="number"
                  step={step}
                  value={form.strike}
                  onChange={(e) => onChange({ strike: Math.max(1, Number(e.target.value) || 0) })}
                  className="w-full rounded-lg border border-[#1E2538] bg-[#090B10] px-3 py-1.5 font-mono text-sm text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] uppercase tracking-wider text-[#94A3B8]">
                  Days to Expiry
                </span>
                <input
                  type="number"
                  step="0.25"
                  min={0}
                  max={365}
                  value={form.days_to_expiry}
                  onChange={(e) =>
                    onChange(
                      { days_to_expiry: Math.max(0, Number(e.target.value) || 0) },
                      { manualDteLock: true },
                    )
                  }
                  className="w-full rounded-lg border border-[#1E2538] bg-[#090B10] px-3 py-1.5 font-mono text-sm text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
                />
              </label>
            </div>

            {/* IV Slider */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="uppercase tracking-wider text-[#94A3B8]">
                  Implied Volatility (σ)
                </span>
                <span className="font-mono text-xs font-semibold text-[#C084FC] tabular-nums">
                  {(form.volatility * 100).toFixed(2)}%
                </span>
              </div>
              <div className="flex items-center gap-2.5">
                <input
                  type="range"
                  min="0.05"
                  max="0.65"
                  step="0.0025"
                  disabled={form.market_price.trim() !== ''}
                  value={Math.min(0.65, Math.max(0.05, form.volatility))}
                  onChange={(e) =>
                    onChange(
                      { volatility: Math.max(0.01, Number(e.target.value) || 0.145) },
                      { manualVolEdit: true },
                    )
                  }
                  className="w-full accent-[#A855F7] disabled:opacity-40 cursor-pointer"
                />
                <input
                  type="number"
                  step="0.005"
                  min={0.01}
                  max={5}
                  disabled={form.market_price.trim() !== ''}
                  value={form.volatility}
                  onChange={(e) =>
                    onChange(
                      { volatility: Math.max(0.01, Number(e.target.value) || 0.145) },
                      { manualVolEdit: true },
                    )
                  }
                  className="w-24 shrink-0 rounded-lg border border-[#1E2538] bg-[#090B10] px-2.5 py-1.5 font-mono text-xs text-[#F1F5F9] tabular-nums disabled:opacity-40 focus:border-[#00B4D8] focus:outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-[11px] uppercase tracking-wider text-[#94A3B8]">
                  RBI Repo Ref (BSM)
                </span>
                <input
                  type="number"
                  step="0.0025"
                  disabled={form.pricing_model !== 'bsm'}
                  value={form.risk_free_rate}
                  onChange={(e) => onChange({ risk_free_rate: Number(e.target.value) || 0 })}
                  className="w-full rounded-lg border border-[#1E2538] bg-[#090B10] px-3 py-1.5 font-mono text-xs text-[#F1F5F9] tabular-nums disabled:opacity-45 focus:border-[#00B4D8] focus:outline-none"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] uppercase tracking-wider text-[#C084FC]">
                  Custom LTP (Solve IV)
                </span>
                <input
                  type="number"
                  step="1"
                  placeholder={liveChainLtp > 0 ? `Chain ₹${liveChainLtp.toFixed(2)}` : 'Optional ₹'}
                  value={form.market_price}
                  onChange={(e) => onChange({ market_price: e.target.value })}
                  className="w-full rounded-lg border border-[#A855F7]/45 bg-[#090B10] px-3 py-1.5 font-mono text-xs text-[#F1F5F9] placeholder:text-[#64748B] tabular-nums focus:border-[#A855F7] focus:outline-none"
                />
              </label>
            </div>
          </div>

          {/* Summary Diagnostics Box */}
          <div className="rounded-lg border border-[#1E2538] bg-[#171D2B] p-3 font-mono text-xs space-y-1.5 tabular-nums">
            <div className="flex justify-between">
              <span className="text-[#94A3B8]">Synthetic Forward (F):</span>
              <span className="text-[#38BDF8] font-semibold">₹{effectiveForward.toFixed(2)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#94A3B8]">Solved / Active IV:</span>
              <span className="text-[#C084FC] font-semibold">
                {greeks && greeks.implied_volatility > 0
                  ? `${(greeks.implied_volatility * 100).toFixed(2)}%`
                  : '—'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#94A3B8]">±1σ Expected Range:</span>
              <span className="text-[#F1F5F9] font-semibold">
                {lower1Sigma.toLocaleString('en-IN')} – {upper1Sigma.toLocaleString('en-IN')}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#94A3B8]">Expiry Breakeven:</span>
              <span className="text-[#00E5A0] font-semibold">
                {breakeven !== null ? `₹${breakeven.toFixed(2)}` : '—'}
              </span>
            </div>
          </div>
        </section>

        {/* Right 8 Cols: Expiry Payoff + Today (T+0) MTM Curve + Shaded ±1σ Expected Move Cone */}
        <section className="lg:col-span-8 rounded-xl border border-[#1E2538] bg-[#111520] p-4 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2538] pb-3">
            <div className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-[#00E5A0]" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F1F5F9]">
                Long {form.option_type} Expiry Payoff, Today (T+0) MTM &amp; ±1σ Expected Move
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-[#94A3B8] tabular-nums">
              <span>
                Spot: <strong className="text-[#F1F5F9]">{form.spot.toFixed(2)}</strong>
              </span>
              <span>
                Strike: <strong className="text-[#C084FC]">{form.strike}</strong>
              </span>
              <span className="text-[#38BDF8]">
                ±1σ: [{lower1Sigma.toFixed(0)}, {upper1Sigma.toFixed(0)}]
              </span>
              {breakeven !== null && (
                <span>
                  BEP: <strong className="text-[#00E5A0]">{breakeven.toFixed(1)}</strong>
                </span>
              )}
            </div>
          </div>

          <div className="mt-4 h-[380px] w-full flex-1">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={payoffSeries}
                margin={{ top: 14, right: 20, left: 8, bottom: 8 }}
              >
                <defs>
                  <linearGradient id="payoffSplitFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset={0} stopColor="#00E5A0" stopOpacity={0.36} />
                    <stop offset={gradientOffset} stopColor="#00E5A0" stopOpacity={0.05} />
                    <stop offset={gradientOffset} stopColor="#FF3B5C" stopOpacity={0.05} />
                    <stop offset={1} stopColor="#FF3B5C" stopOpacity={0.34} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E2538" vertical={false} />
                <XAxis
                  dataKey="underlying"
                  type="number"
                  domain={['dataMin', 'dataMax']}
                  stroke="#64748B"
                  tick={{ fill: '#94A3B8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                />
                <YAxis
                  stroke="#64748B"
                  tickFormatter={(v: number) => `₹${v}`}
                  tick={{ fill: '#94A3B8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#111520',
                    borderColor: '#1E2538',
                    borderRadius: '0.5rem',
                    fontSize: '12px',
                    fontFamily: 'JetBrains Mono',
                    color: '#F1F5F9',
                  }}
                  formatter={(val, name) => {
                    const num = Number(val)
                    if (name === 'Expiry Payoff') {
                      return [
                        `₹${num.toFixed(2)} / unit (${formatINR(num * lotSize)} / lot)`,
                        'Expiry Payoff',
                      ]
                    }
                    if (name === 'Today (T+0) MTM Curve') {
                      return [
                        `₹${num.toFixed(2)} / unit (${formatINR(num * lotSize)} / lot)`,
                        'Today (T+0) MTM',
                      ]
                    }
                    return [`₹${num.toFixed(2)}`, String(name)]
                  }}
                  labelFormatter={(lbl) => `Underlying Index: ${lbl}`}
                />
                <Legend wrapperStyle={{ fontSize: '12px', fontFamily: 'JetBrains Mono' }} />

                {/* Shaded ±1σ Expected Move Cone */}
                <ReferenceArea
                  x1={lower1Sigma}
                  x2={upper1Sigma}
                  fill="#00B4D8"
                  fillOpacity={0.08}
                  stroke="#00B4D8"
                  strokeOpacity={0.25}
                />
                <ReferenceLine
                  x={lower1Sigma}
                  stroke="#00B4D8"
                  strokeOpacity={0.5}
                  strokeDasharray="2 3"
                  label={{ value: '-1σ', fill: '#38BDF8', fontSize: 10, position: 'insideBottomLeft' }}
                />
                <ReferenceLine
                  x={upper1Sigma}
                  stroke="#00B4D8"
                  strokeOpacity={0.5}
                  strokeDasharray="2 3"
                  label={{ value: '+1σ', fill: '#38BDF8', fontSize: 10, position: 'insideBottomRight' }}
                />
                <ReferenceLine y={0} stroke="#64748B" strokeWidth={1.25} />
                <ReferenceLine
                  x={form.spot}
                  stroke="#F1F5F9"
                  strokeDasharray="4 4"
                  label={{ value: 'SPOT', fill: '#F1F5F9', fontSize: 10, position: 'top' }}
                />
                <ReferenceLine
                  x={form.strike}
                  stroke="#A855F7"
                  strokeDasharray="3 3"
                  label={{
                    value: 'STRIKE',
                    fill: '#C084FC',
                    fontSize: 10,
                    position: 'insideTopRight',
                  }}
                />
                <Area
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="netPnlUnit"
                  name="Expiry Payoff"
                  stroke="#00E5A0"
                  strokeWidth={1.85}
                  fill="url(#payoffSplitFill)"
                />
                <Line
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="t0PnlUnit"
                  name="Today (T+0) MTM Curve"
                  stroke="#00B4D8"
                  strokeWidth={2.4}
                  dot={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </section>
      </div>
    </div>
  )
}
