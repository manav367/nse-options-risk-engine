import { useMemo } from 'react'
import {
  Grid3X3,
  Layers,
  Plus,
  RotateCcw,
  ShieldAlert,
  Trash2,
  TrendingUp,
  Wallet,
} from 'lucide-react'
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
  snapStrikeToStep,
  type IndexMetadata,
  type IndexSymbol,
  type OptionType,
  type PortfolioPositionLeg,
  type StrategyPayoffResponse,
  type StrikeOIBreakdown,
  type TradeSide,
} from '../api/client'

export type StrategyPresetId =
  | 'long_call'
  | 'long_put'
  | 'short_straddle'
  | 'iron_condor'
  | 'bull_call_spread'
  | 'bear_put_spread'

interface PortfolioVarTabProps {
  symbol: IndexSymbol
  indexMeta: IndexMetadata
  portfolioSpot: number
  syntheticFuture: number
  defaultDaysToExpiry: number
  timeToExpiryYears: number
  activeExpiry: string
  strikesOi: StrikeOIBreakdown[]
  confidenceLevel: 0.95 | 0.99
  onConfidenceChange: (conf: 0.95 | 0.99) => void
  hasWhatIfOverrides: boolean
  onResetToLiveMarket: () => void
  onSpotChange: (spot: number, manualLock?: boolean) => void
  spotLocked: boolean
  onToggleSpotLock: () => void
  annualVol: number
  onAnnualVolChange: (vol: number) => void
  legs: PortfolioPositionLeg[]
  onLegsChange: (legs: PortfolioPositionLeg[]) => void
  strategyResult: StrategyPayoffResponse | null
  loading: boolean
}

function approxBlack76Price(
  f: number,
  k: number,
  tYears: number,
  sigma: number,
  optionType: OptionType,
): number {
  if (tYears <= 0 || sigma <= 0) {
    return optionType === 'CE' ? Math.max(f - k, 0) : Math.max(k - f, 0)
  }
  const normCdf = (x: number) => {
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
  const sqrtT = Math.sqrt(tYears)
  const d1 = (Math.log(f / k) + 0.5 * sigma * sigma * tYears) / (sigma * sqrtT)
  const d2 = d1 - sigma * sqrtT
  const px =
    optionType === 'CE'
      ? f * normCdf(d1) - k * normCdf(d2)
      : k * normCdf(-d2) - f * normCdf(-d1)
  return Number(Math.max(px, 0.05).toFixed(2))
}

export function PortfolioVarTab({
  symbol,
  indexMeta,
  portfolioSpot,
  syntheticFuture,
  defaultDaysToExpiry,
  timeToExpiryYears,
  activeExpiry,
  strikesOi,
  confidenceLevel,
  onConfidenceChange,
  hasWhatIfOverrides,
  onResetToLiveMarket,
  onSpotChange,
  spotLocked,
  onToggleSpotLock,
  annualVol,
  onAnnualVolChange,
  legs,
  onLegsChange,
  strategyResult,
  loading,
}: PortfolioVarTabProps) {
  const lotSize = indexMeta.lot_size
  const strikeStep = indexMeta.strike_step
  const effectiveForward =
    spotLocked || syntheticFuture <= 0 ? portfolioSpot : syntheticFuture
  const activeDte = defaultDaysToExpiry > 0 ? defaultDaysToExpiry : 7
  const activeTte = timeToExpiryYears > 0 ? timeToExpiryYears : activeDte / 365

  const resolveChainQuote = (
    k: number,
    opt: OptionType,
    fallbackSigma: number,
  ): { ltp: number; iv: number } => {
    const match = strikesOi.find((r) => r.strike_price === k)
    if (match) {
      const rawIv = opt === 'CE' ? match.call_iv : match.put_iv
      const rawLtp = opt === 'CE' ? match.call_ltp : match.put_ltp
      const iv = rawIv > 0 ? Number(rawIv.toFixed(4)) : fallbackSigma
      const ltp =
        rawLtp > 0
          ? Number(rawLtp.toFixed(2))
          : approxBlack76Price(effectiveForward, k, activeTte, iv, opt)
      return { ltp, iv }
    }
    const iv = Number(Math.max(fallbackSigma, 0.05).toFixed(4))
    return {
      ltp: approxBlack76Price(effectiveForward, k, activeTte, iv, opt),
      iv,
    }
  }

  const buildLeg = (
    side: TradeSide,
    optionType: OptionType,
    strike: number,
    lots: number = 1,
    volHint: number = annualVol,
  ): PortfolioPositionLeg => {
    const { ltp, iv } = resolveChainQuote(strike, optionType, volHint)
    const cleanLots = Math.max(1, Math.round(lots))
    const signedQty = (side === 'BUY' ? 1 : -1) * cleanLots * lotSize
    return {
      id: crypto.randomUUID(),
      side,
      lots: cleanLots,
      strike,
      days_to_expiry: activeDte,
      time_to_expiry: activeTte,
      expiry_date: activeExpiry || undefined,
      option_type: optionType,
      quantity: signedQty,
      entry_price: ltp,
      live_ltp: ltp,
      iv,
    }
  }

  const applyPreset = (preset: StrategyPresetId) => {
    const atm = snapStrikeToStep(effectiveForward, strikeStep)
    const wNear = strikeStep * 4
    const wFar = strikeStep * 8

    switch (preset) {
      case 'long_call':
        onLegsChange([buildLeg('BUY', 'CE', atm, 1)])
        break
      case 'long_put':
        onLegsChange([buildLeg('BUY', 'PE', atm, 1)])
        break
      case 'short_straddle':
        onLegsChange([buildLeg('SELL', 'CE', atm, 1), buildLeg('SELL', 'PE', atm, 1)])
        break
      case 'iron_condor':
        onLegsChange([
          buildLeg('SELL', 'CE', atm + wNear, 1, annualVol * 0.95),
          buildLeg('BUY', 'CE', atm + wFar, 1, annualVol * 0.92),
          buildLeg('SELL', 'PE', atm - wNear, 1, annualVol * 1.06),
          buildLeg('BUY', 'PE', atm - wFar, 1, annualVol * 1.12),
        ])
        break
      case 'bull_call_spread':
        onLegsChange([
          buildLeg('BUY', 'CE', atm, 1),
          buildLeg('SELL', 'CE', atm + wNear, 1, annualVol * 0.96),
        ])
        break
      case 'bear_put_spread':
        onLegsChange([
          buildLeg('BUY', 'PE', atm, 1),
          buildLeg('SELL', 'PE', atm - wNear, 1, annualVol * 1.06),
        ])
        break
    }
  }

  const addLeg = () => {
    const atm = snapStrikeToStep(effectiveForward, strikeStep)
    onLegsChange([...legs, buildLeg('BUY', 'CE', atm, 1)])
  }

  const updateLeg = (
    id: string,
    patch: Partial<PortfolioPositionLeg>,
    opts?: { refreshQuote?: boolean },
  ) => {
    onLegsChange(
      legs.map((leg) => {
        if (leg.id !== id) return leg
        const next: PortfolioPositionLeg = { ...leg, ...patch }
        const cleanLots = Math.max(1, Math.round(next.lots || 1))
        next.lots = cleanLots
        next.quantity = (next.side === 'BUY' ? 1 : -1) * cleanLots * lotSize
        if (opts?.refreshQuote) {
          const { ltp, iv } = resolveChainQuote(
            next.strike,
            next.option_type,
            next.iv ?? annualVol,
          )
          next.live_ltp = ltp
          next.entry_price = ltp
          next.iv = iv
        }
        return next
      }),
    )
  }

  const removeLeg = (id: string) => {
    onLegsChange(legs.filter((l) => l.id !== id))
  }

  const payoffCurve = useMemo(() => strategyResult?.payoff_curve ?? [], [strategyResult])

  const payoffGradientOffset = useMemo(() => {
    if (payoffCurve.length === 0) return 0.5
    const vals = payoffCurve.map((p) => p.expiry_net_pnl)
    const maxV = Math.max(...vals)
    const minV = Math.min(...vals)
    if (maxV <= 0) return 0
    if (minV >= 0) return 1
    return maxV / (maxV - minV)
  }, [payoffCurve])

  const maxAbsStressPnl = useMemo(() => {
    if (!strategyResult) return 1
    let maxAbs = 1
    for (const row of strategyResult.stress_matrix) {
      for (const cell of row.cells) {
        const a = Math.abs(cell.pnl_inr)
        if (a > maxAbs) maxAbs = a
      }
    }
    return maxAbs
  }, [strategyResult])

  const liveMtmPnl = strategyResult?.unrealized_mtm_pnl ?? 0
  const netBreakevens = strategyResult?.net_breakeven_points ?? []
  const spotSliderMin = Math.max(strikeStep, Math.round((portfolioSpot * 0.92) / strikeStep) * strikeStep)
  const spotSliderMax = Math.round((portfolioSpot * 1.08) / strikeStep) * strikeStep

  const presetButtons: Array<{ id: StrategyPresetId; label: string }> = [
    { id: 'long_call', label: 'Long Call' },
    { id: 'long_put', label: 'Long Put' },
    { id: 'short_straddle', label: 'Short Straddle' },
    { id: 'iron_condor', label: 'Iron Condor' },
    { id: 'bull_call_spread', label: 'Bull Call Spread' },
    { id: 'bear_put_spread', label: 'Bear Put Spread' },
  ]

  return (
    <div className="space-y-4 overflow-visible">
      {/* Top 6 Institutional Strategy, Margin, & Tail-Risk KPI Strip */}
      <section className="overflow-visible grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3.5">
        {/* Card 1: Live MTM P&L */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Live MTM P&amp;L
          </div>
          <div
            className={`mt-2 font-mono text-2xl font-bold tabular-nums ${
              liveMtmPnl > 0
                ? 'text-[#00E5A0]'
                : liveMtmPnl < 0
                  ? 'text-[#FF3B5C]'
                  : 'text-[#F1F5F9]'
            }`}
          >
            {strategyResult
              ? `${liveMtmPnl > 0 ? '+' : ''}${formatINR(liveMtmPnl)}`
              : '—'}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            {legs.length} leg{legs.length === 1 ? '' : 's'} · 1 Lot = {lotSize}u
          </div>
        </div>

        {/* Card 2: Max Profit / Max Loss (Net of STT & Brokerage) */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Max Profit / Max Loss
          </div>
          <div className="mt-2 space-y-0.5 font-mono text-sm font-bold tabular-nums">
            <div className="text-[#00E5A0]">
              Max Profit:{' '}
              {strategyResult
                ? strategyResult.unlimited_profit
                  ? 'UNLIMITED'
                  : formatINR(strategyResult.net_max_profit)
                : '—'}
            </div>
            <div className="text-[#FF3B5C]">
              Max Loss:{' '}
              {strategyResult
                ? strategyResult.unlimited_loss
                  ? 'UNLIMITED'
                  : formatINR(strategyResult.net_max_loss)
                : '—'}
            </div>
          </div>
          <div className="mt-1 font-mono text-[10px] text-[#64748B] tabular-nums">
            Net of STT (0.15%) &amp; ₹20/order
          </div>
        </div>

        {/* Card 3: Breakeven (Net of Statutory Costs) */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Breakeven (Net of STT)
          </div>
          <div className="mt-2 font-mono text-base font-bold text-[#38BDF8] tabular-nums">
            {netBreakevens.length > 0
              ? netBreakevens.map((b) => b.toLocaleString('en-IN')).join(' · ')
              : '—'}
          </div>
          <div className="mt-1.5 font-mono text-[10px] text-[#94A3B8] tabular-nums">
            Charges:{' '}
            {strategyResult ? `₹${strategyResult.total_statutory_costs.toFixed(2)}` : '—'} (STT ₹
            {strategyResult ? strategyResult.sell_stt_inr.toFixed(1) : '0'})
          </div>
        </div>

        {/* Card 4: Estimated SEBI Margin Blocked */}
        <div className="overflow-visible rounded-xl border border-[#00B4D8]/35 bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="flex items-center justify-between gap-1 text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Est. SEBI Margin</span>
            <Wallet className="h-3.5 w-3.5 shrink-0 text-[#38BDF8]" />
          </div>
          <div className="mt-2 font-mono text-xl font-bold text-[#F1F5F9] tabular-nums">
            {strategyResult ? formatINR(strategyResult.estimated_sebi_margin) : '—'}
          </div>
          <div className="mt-1.5 font-mono text-[10px] text-[#94A3B8] tabular-nums">
            {strategyResult?.is_expiry_day
              ? '14% SPAN + 4% Expiry ELM + Buy Prem'
              : '12% SPAN + 2% ELM + Buy Prem'}
          </div>
        </div>

        {/* Card 5: Delta-Normal vs Delta-Gamma VaR (95% / 99% Toggle) */}
        <div className="overflow-visible rounded-xl border border-[#FF3B5C]/40 bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="flex items-center justify-between gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
              1D VaR (Δ vs Δ-Γ)
            </span>
            <div className="flex items-center rounded border border-[#1E2538] bg-[#090B10] p-0.5 font-mono text-[10px]">
              {([0.95, 0.99] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => onConfidenceChange(c)}
                  className={`rounded px-1.5 py-0.5 font-semibold cursor-pointer ${
                    confidenceLevel === c
                      ? 'bg-[#00B4D8] text-[#090B10]'
                      : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                  }`}
                >
                  {Math.round(c * 100)}%
                </button>
              ))}
            </div>
          </div>
          <div className="mt-1.5 space-y-0.5 font-mono text-xs tabular-nums">
            <div className="text-[#94A3B8]">
              Δ-Normal:{' '}
              <strong className="text-[#F1F5F9]">
                {strategyResult ? formatINR(strategyResult.delta_normal_var) : '—'}
              </strong>
            </div>
            <div className="text-[#FF3B5C] font-bold text-sm">
              Δ-Gamma: {strategyResult ? formatINR(strategyResult.delta_gamma_var) : '—'}
            </div>
          </div>
          <div className="mt-1 font-mono text-[10px] text-[#C084FC] tabular-nums">
            Γ Tail Addon:{' '}
            {strategyResult
              ? `${strategyResult.gamma_var_addon >= 0 ? '+' : ''}${formatINR(strategyResult.gamma_var_addon)}`
              : '—'}
          </div>
        </div>

        {/* Card 6: Net Portfolio Greeks */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Net Book Greeks</span>
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[#C084FC]" />
          </div>
          <div className="mt-1.5 grid grid-cols-2 gap-x-2 gap-y-1 font-mono text-xs tabular-nums">
            <span>
              Δ:{' '}
              <strong className="text-[#38BDF8]">
                {strategyResult ? strategyResult.net_delta.toFixed(2) : '—'}
              </strong>
            </span>
            <span>
              Γ:{' '}
              <strong
                className={
                  (strategyResult?.net_gamma ?? 0) < 0 ? 'text-[#FF3B5C]' : 'text-[#00E5A0]'
                }
              >
                {strategyResult ? strategyResult.net_gamma.toFixed(4) : '—'}
              </strong>
            </span>
            <span>
              Θ:{' '}
              <strong
                className={
                  (strategyResult?.net_theta_daily ?? 0) >= 0
                    ? 'text-[#00E5A0]'
                    : 'text-[#FF3B5C]'
                }
              >
                {strategyResult ? formatINR(strategyResult.net_theta_daily) : '—'}
              </strong>
            </span>
            <span>
              ν:{' '}
              <strong className="text-[#C084FC]">
                {strategyResult ? formatINR(strategyResult.net_vega) : '—'}
              </strong>
            </span>
          </div>
          <div className="mt-1 font-mono text-[10px] text-[#64748B] tabular-nums">
            Syn Fut F: ₹{effectiveForward.toFixed(2)}
          </div>
        </div>
      </section>

      {/* Strategy Builder + Payoff Cone Row */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left 7 Cols: 6 Strategy Presets, What-If Controls, & Multi-Leg Execution Table */}
        <section className="lg:col-span-7 rounded-xl border border-[#1E2538] bg-[#111520] p-4 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2538] pb-3">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-[#38BDF8]" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F1F5F9]">
                Strategy Builder ({symbol} · {activeExpiry || 'Active Expiry'} · Lot {lotSize} · Step{' '}
                {strikeStep})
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
              <button
                type="button"
                onClick={addLeg}
                className="flex items-center gap-1 rounded-md bg-[#00B4D8] hover:bg-[#38BDF8] px-2.5 py-1 text-xs font-semibold text-[#090B10] cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" /> Add Leg
              </button>
            </div>
          </div>

          {/* 6 Calibrated 1-Click Strategy Presets */}
          <div className="flex flex-wrap items-center gap-1.5">
            {presetButtons.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => applyPreset(p.id)}
                className="rounded-md border border-[#1E2538] bg-[#171D2B] hover:border-[#00B4D8] hover:text-[#38BDF8] px-2.5 py-1 font-mono text-[11px] font-medium text-[#F1F5F9] cursor-pointer transition-colors"
              >
                {p.label}
              </button>
            ))}
          </div>

          {/* What-If Spot & Vol Controls */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-lg border border-[#1E2538] bg-[#171D2B]/65 p-2.5 text-xs">
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] uppercase tracking-wider text-[#94A3B8]">
                  What-If Spot: ₹{portfolioSpot.toFixed(2)}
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
                  {spotLocked ? 'LOCKED · UNLOCK' : 'LIVE WS'}
                </button>
              </div>
              <input
                type="range"
                min={spotSliderMin}
                max={spotSliderMax}
                step={Math.max(5, Math.round(strikeStep / 5))}
                value={portfolioSpot}
                onChange={(e) => onSpotChange(Math.max(1, Number(e.target.value) || 0), true)}
                className="w-full accent-[#00B4D8] cursor-pointer"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-[#94A3B8]">
                <span>ATM Vol Ref (σ): {(annualVol * 100).toFixed(2)}%</span>
                {loading && <span className="text-[#A855F7] font-semibold">SYNCING...</span>}
              </div>
              <input
                type="range"
                min="0.06"
                max="0.55"
                step="0.0025"
                value={Math.min(0.55, Math.max(0.06, annualVol))}
                onChange={(e) => onAnnualVolChange(Math.max(0.01, Number(e.target.value) || 0.145))}
                className="w-full accent-[#A855F7] cursor-pointer"
              />
            </div>
          </div>

          {/* Clean Multi-Leg Execution Table */}
          <div className="overflow-x-auto rounded-lg border border-[#1E2538]">
            <table className="w-full text-left font-mono text-xs tabular-nums">
              <thead className="bg-[#171D2B] text-[10px] uppercase tracking-wider text-[#94A3B8]">
                <tr>
                  <th className="px-2.5 py-2.5">Side</th>
                  <th className="px-2.5 py-2.5">Type</th>
                  <th className="px-2.5 py-2.5">Strike</th>
                  <th className="px-2.5 py-2.5">Lots</th>
                  <th className="px-2.5 py-2.5 text-right">Entry ₹</th>
                  <th className="px-2.5 py-2.5 text-right">Live LTP ₹</th>
                  <th className="px-2.5 py-2.5 text-right">Leg MTM P&amp;L</th>
                  <th className="px-2.5 py-2.5 text-center">Remove</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2538]">
                {legs.map((leg) => {
                  const isBuy = leg.side === 'BUY'
                  const signedQty = (isBuy ? 1 : -1) * leg.lots * lotSize
                  const legMtm = (leg.live_ltp - leg.entry_price) * signedQty
                  const mtmCls =
                    legMtm > 0
                      ? 'text-[#00E5A0]'
                      : legMtm < 0
                        ? 'text-[#FF3B5C]'
                        : 'text-[#94A3B8]'

                  return (
                    <tr key={leg.id} className="bg-[#111520] hover:bg-[#171D2B]/65">
                      <td className="px-2.5 py-2">
                        <button
                          type="button"
                          onClick={() =>
                            updateLeg(leg.id, { side: isBuy ? 'SELL' : 'BUY' })
                          }
                          className={`rounded px-2 py-0.5 text-[10px] font-bold cursor-pointer ${
                            isBuy
                              ? 'border border-[#00E5A0]/55 bg-[#00E5A0]/15 text-[#00E5A0]'
                              : 'border border-[#FF3B5C]/55 bg-[#FF3B5C]/15 text-[#FF3B5C]'
                          }`}
                        >
                          {leg.side}
                        </button>
                      </td>
                      <td className="px-2.5 py-2">
                        <select
                          value={leg.option_type}
                          onChange={(e) =>
                            updateLeg(
                              leg.id,
                              { option_type: e.target.value as OptionType },
                              { refreshQuote: true },
                            )
                          }
                          className="rounded border border-[#1E2538] bg-[#090B10] px-1.5 py-1 text-xs text-[#F1F5F9] focus:border-[#00B4D8] focus:outline-none"
                        >
                          <option value="CE">CE</option>
                          <option value="PE">PE</option>
                        </select>
                      </td>
                      <td className="px-2.5 py-2">
                        <input
                          type="number"
                          step={strikeStep}
                          value={leg.strike}
                          onChange={(e) =>
                            updateLeg(
                              leg.id,
                              { strike: Math.max(1, Number(e.target.value) || 0) },
                              { refreshQuote: true },
                            )
                          }
                          className="w-24 rounded border border-[#1E2538] bg-[#090B10] px-2 py-1 text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
                        />
                      </td>
                      <td className="px-2.5 py-2">
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min={1}
                            max={200}
                            value={leg.lots}
                            onChange={(e) =>
                              updateLeg(leg.id, {
                                lots: Math.max(1, Math.round(Number(e.target.value) || 1)),
                              })
                            }
                            className="w-14 rounded border border-[#1E2538] bg-[#090B10] px-1.5 py-1 text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
                          />
                          <span className="text-[10px] text-[#64748B]">({signedQty})</span>
                        </div>
                      </td>
                      <td className="px-2.5 py-2 text-right">
                        <input
                          type="number"
                          step="0.5"
                          min={0}
                          value={leg.entry_price}
                          onChange={(e) =>
                            updateLeg(leg.id, {
                              entry_price: Math.max(0, Number(e.target.value) || 0),
                            })
                          }
                          className="w-20 rounded border border-[#1E2538] bg-[#090B10] px-2 py-1 text-right text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
                        />
                      </td>
                      <td className="px-2.5 py-2 text-right font-semibold text-[#38BDF8]">
                        ₹{leg.live_ltp.toFixed(2)}
                      </td>
                      <td className={`px-2.5 py-2 text-right font-semibold ${mtmCls}`}>
                        {legMtm > 0 ? '+' : ''}
                        {formatINR(legMtm)}
                      </td>
                      <td className="px-2.5 py-2 text-center">
                        <button
                          type="button"
                          onClick={() => removeLeg(leg.id)}
                          className="text-[#64748B] hover:text-[#FF3B5C] cursor-pointer"
                          title="Remove leg"
                        >
                          <Trash2 className="h-4 w-4 inline" />
                        </button>
                      </td>
                    </tr>
                  )
                })}
                {legs.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-[#64748B]">
                      No active legs. Select a preset above or click B / S on any strike in the
                      Option Chain.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Right 5 Cols: Multi-Leg Strategy Payoff Chart with ±1σ Expected Move Cone */}
        <section className="lg:col-span-5 rounded-xl border border-[#1E2538] bg-[#111520] p-4 flex flex-col justify-between">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2538] pb-3">
            <div className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-[#00E5A0]" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F1F5F9]">
                Strategy Payoff &amp; ±1σ Expected Move Cone
              </h2>
            </div>
            {strategyResult && (
              <span className="font-mono text-[10px] text-[#38BDF8] tabular-nums">
                ±1σ: {strategyResult.lower_1sigma.toFixed(0)} –{' '}
                {strategyResult.upper_1sigma.toFixed(0)}
              </span>
            )}
          </div>

          <div className="my-3 h-[310px] w-full flex-1">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={payoffCurve}
                margin={{ top: 14, right: 16, left: 8, bottom: 8 }}
              >
                <defs>
                  <linearGradient id="strategyPayoffFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset={0} stopColor="#00E5A0" stopOpacity={0.35} />
                    <stop offset={payoffGradientOffset} stopColor="#00E5A0" stopOpacity={0.05} />
                    <stop offset={payoffGradientOffset} stopColor="#FF3B5C" stopOpacity={0.05} />
                    <stop offset={1} stopColor="#FF3B5C" stopOpacity={0.35} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E2538" vertical={false} />
                <XAxis
                  dataKey="spot"
                  type="number"
                  domain={['dataMin', 'dataMax']}
                  stroke="#64748B"
                  tick={{ fill: '#94A3B8', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                />
                <YAxis
                  stroke="#64748B"
                  tickFormatter={(v: number) => formatINR(v)}
                  tick={{ fill: '#94A3B8', fontSize: 10, fontFamily: 'JetBrains Mono' }}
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
                  formatter={(value, name) => [formatINR(Number(value)), String(name)]}
                  labelFormatter={(lbl) => `Index Spot: ${lbl}`}
                />
                <Legend wrapperStyle={{ fontSize: '11px', fontFamily: 'JetBrains Mono' }} />

                {strategyResult && (
                  <ReferenceArea
                    x1={strategyResult.lower_1sigma}
                    x2={strategyResult.upper_1sigma}
                    fill="#00B4D8"
                    fillOpacity={0.08}
                    stroke="#00B4D8"
                    strokeOpacity={0.25}
                  />
                )}
                <ReferenceLine y={0} stroke="#64748B" strokeWidth={1.25} />
                <ReferenceLine
                  x={portfolioSpot}
                  stroke="#F1F5F9"
                  strokeDasharray="4 4"
                  label={{ value: 'SPOT', fill: '#F1F5F9', fontSize: 10, position: 'top' }}
                />
                <Area
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="expiry_net_pnl"
                  name="Expiry P&L (Net)"
                  stroke="#00E5A0"
                  strokeWidth={1.85}
                  fill="url(#strategyPayoffFill)"
                />
                <Line
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="t0_pnl"
                  name="Today (T+0) MTM"
                  stroke="#00B4D8"
                  strokeWidth={2.3}
                  dot={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>

          {/* Margin & Statutory Cost Breakdown Footer */}
          <div className="rounded-lg border border-[#1E2538] bg-[#171D2B] p-3 font-mono text-[11px] grid grid-cols-2 sm:grid-cols-3 gap-2 tabular-nums">
            <div>
              <div className="text-[#94A3B8]">Upfront Buy Prem</div>
              <div className="font-semibold text-[#F1F5F9]">
                {strategyResult ? formatINR(strategyResult.upfront_buyer_premium) : '—'}
              </div>
            </div>
            <div>
              <div className="text-[#94A3B8]">Short SPAN + ELM</div>
              <div className="font-semibold text-[#38BDF8]">
                {strategyResult ? formatINR(strategyResult.short_margin_inr) : '—'}
              </div>
            </div>
            <div>
              <div className="text-[#94A3B8]">STT + Brokerage</div>
              <div className="font-semibold text-[#FF3B5C]">
                {strategyResult ? `₹${strategyResult.total_statutory_costs.toFixed(2)}` : '—'}
              </div>
            </div>
          </div>
        </section>
      </div>

      {/* 2D Spot × IV Stress Heatmap (7 Spot Shocks × 3 IV Shocks) */}
      <section className="rounded-xl border border-[#1E2538] bg-[#111520] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Grid3X3 className="h-4 w-4 text-[#38BDF8]" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F1F5F9]">
              2D Spot × Implied Volatility Stress Matrix (Simulated Black-76 P&amp;L)
            </h2>
          </div>
          <span className="font-mono text-[11px] text-[#94A3B8] tabular-nums">
            Spot Shocks: -3% to +3% · Vol Shocks: -4.0% to +4.0% IV pts
          </span>
        </div>

        <div className="overflow-x-auto rounded-lg border border-[#1E2538]">
          <table className="w-full table-fixed border-collapse font-mono text-xs tabular-nums">
            <thead className="bg-[#171D2B] text-[10px] uppercase tracking-wider text-[#94A3B8]">
              <tr>
                <th className="w-[12%] px-3 py-2.5 text-left border-r border-[#1E2538]">
                  IV \ Spot Shock
                </th>
                {(
                  strategyResult?.stress_matrix[0]?.cells ?? [
                    { spot_label: '-3%', shocked_spot: portfolioSpot * 0.97 },
                    { spot_label: '-2%', shocked_spot: portfolioSpot * 0.98 },
                    { spot_label: '-1%', shocked_spot: portfolioSpot * 0.99 },
                    { spot_label: '0%', shocked_spot: portfolioSpot },
                    { spot_label: '+1%', shocked_spot: portfolioSpot * 1.01 },
                    { spot_label: '+2%', shocked_spot: portfolioSpot * 1.02 },
                    { spot_label: '+3%', shocked_spot: portfolioSpot * 1.03 },
                  ]
                ).map((hdr) => (
                  <th
                    key={hdr.spot_label}
                    className={`px-2 py-2 text-center ${
                      hdr.spot_label === '0%' ? 'text-[#38BDF8]' : 'text-[#F1F5F9]'
                    }`}
                  >
                    <div>{hdr.spot_label}</div>
                    <div className="text-[9px] font-normal text-[#64748B]">
                      {hdr.shocked_spot.toFixed(0)}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E2538]">
              {(strategyResult?.stress_matrix ?? []).map((row) => (
                <tr key={row.iv_label}>
                  <td className="px-3 py-3 font-semibold text-[#C084FC] bg-[#171D2B]/65 border-r border-[#1E2538]">
                    {row.iv_label}
                  </td>
                  {row.cells.map((cell) => {
                    const pnl = cell.pnl_inr
                    const ratio = Math.min(1, Math.abs(pnl) / maxAbsStressPnl)
                    const bgAlpha = (0.07 + ratio * 0.28).toFixed(3)
                    const bgStyle =
                      pnl > 0.5
                        ? { backgroundColor: `rgba(0, 229, 160, ${bgAlpha})` }
                        : pnl < -0.5
                          ? { backgroundColor: `rgba(255, 59, 92, ${bgAlpha})` }
                          : { backgroundColor: '#111520' }
                    const textCls =
                      pnl > 0.5
                        ? 'text-[#00E5A0]'
                        : pnl < -0.5
                          ? 'text-[#FF3B5C]'
                          : 'text-[#F1F5F9]'
                    const isBaseCell = cell.spot_shock_pct === 0 && row.iv_shock_pts === 0

                    return (
                      <td
                        key={`${row.iv_label}-${cell.spot_label}`}
                        style={bgStyle}
                        className={`px-2 py-3 text-center font-semibold border-l border-[#1E2538]/60 ${textCls} ${
                          isBaseCell ? 'ring-1 ring-inset ring-[#00B4D8]' : ''
                        }`}
                      >
                        {pnl > 0 ? '+' : ''}
                        {formatINR(pnl)}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
