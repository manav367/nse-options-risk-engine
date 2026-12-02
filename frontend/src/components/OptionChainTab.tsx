import { Fragment, useMemo, useState } from 'react'
import {
  Activity,
  CandlestickChart,
  Clock,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import {
  formatCompactNumber,
  formatINR,
  formatSignedCompactNumber,
  snapStrikeToStep,
  type ChainAnalyticsResponse,
  type IndexMetadata,
  type IndexSymbol,
  type OptionType,
  type TradeSide,
} from '../api/client'
import { LiveIndexChart } from './LiveIndexChart'

type ChainViewMode = 'standard' | 'greeks'

export interface QuickTradeOrder {
  side: TradeSide
  optionType: OptionType
  strike: number
  ltp: number
  iv: number
}

interface OptionChainTabProps {
  symbol: IndexSymbol
  indexMeta: IndexMetadata
  analytics: ChainAnalyticsResponse | null
  liveSpot: number
  previousClose: number
  spotChange: number
  spotChangePct: number
  isPositive: boolean
  onQuickTrade?: (order: QuickTradeOrder) => void
}

function pctTextCls(pct: number): string {
  if (pct > 0) return 'text-[#00E5A0]'
  if (pct < 0) return 'text-[#FF3B5C]'
  return 'text-[#64748B]'
}

function formatOiPctSubline(oi: number, oiChg: number, oiChgPct: number): string {
  if (oi <= 0 && oiChg === 0) return '—'
  if (!Number.isFinite(oiChgPct) || oiChgPct === 0) return '0.00%'
  const prefix = oiChgPct > 0 ? '+' : ''
  return `${prefix}${oiChgPct.toFixed(2)}%`
}

function formatLtpPctSubline(ltp: number, ltpChgPct?: number): string {
  if (ltp <= 0) return '—'
  const val = ltpChgPct ?? 0
  if (!Number.isFinite(val) || val === 0) return '0.00%'
  const prefix = val > 0 ? '+' : ''
  return `${prefix}${val.toFixed(2)}%`
}

function formatGreekTwoDec(val: number | undefined, active: boolean): string {
  if (!active || val === undefined || !Number.isFinite(val)) return '—'
  const rounded = Number(val.toFixed(2))
  return rounded === 0 ? '0.00' : rounded.toFixed(2)
}

export function OptionChainTab({
  symbol,
  indexMeta,
  analytics,
  liveSpot,
  previousClose,
  spotChange,
  spotChangePct,
  isPositive,
  onQuickTrade,
}: OptionChainTabProps) {
  const strikeStep = analytics?.strike_step || indexMeta.strike_step
  const lotSize = analytics?.lot_size || indexMeta.lot_size

  const [viewMode, setViewMode] = useState<ChainViewMode>('standard')
  const [showLiveChart, setShowLiveChart] = useState<boolean>(true)

  const activeSpot = liveSpot || analytics?.spot_price || indexMeta.fallback_spot
  const strikes = useMemo(() => analytics?.strikes_oi ?? [], [analytics])

  // Compute ATM & bracketing strikes strictly from live spot_price
  const spotBracket = useMemo(() => {
    if (strikes.length === 0) {
      const atm = snapStrikeToStep(activeSpot, strikeStep)
      const lower = Math.floor(activeSpot / strikeStep) * strikeStep
      return { atmStrike: atm, lowerStrike: lower, upperStrike: lower + strikeStep }
    }
    const vals = strikes.map((s) => s.strike_price)
    let atmStrike = vals[0]
    let minDiff = Math.abs(vals[0] - activeSpot)
    for (const v of vals) {
      const diff = Math.abs(v - activeSpot)
      if (diff < minDiff) {
        minDiff = diff
        atmStrike = v
      }
    }
    const below = vals.filter((v) => v <= activeSpot)
    const above = vals.filter((v) => v > activeSpot)
    const lowerStrike = below.length > 0 ? below[below.length - 1] : null
    const upperStrike = above.length > 0 ? above[0] : null
    return { atmStrike, lowerStrike, upperStrike }
  }, [strikes, activeSpot, strikeStep])

  // Determine exact divider anchor within full active strike chain
  const matrixLowerStrike = useMemo(() => {
    if (strikes.length === 0) return null
    const below = strikes
      .map((r) => r.strike_price)
      .filter((v) => v <= activeSpot)
    return below.length > 0 ? below[below.length - 1] : null
  }, [strikes, activeSpot])

  const maxSingleOi = useMemo(() => {
    if (!analytics) return 1
    if (analytics.max_single_strike_oi > 0) return analytics.max_single_strike_oi
    let maxVal = 1
    for (const r of strikes) {
      if (r.call_oi > maxVal) maxVal = r.call_oi
      if (r.put_oi > maxVal) maxVal = r.put_oi
    }
    return maxVal
  }, [analytics, strikes])

  // Compute ATM Straddle Combined Premium (CE LTP + PE LTP) and Max Pain Strike
  const breadthStats = useMemo(() => {
    const resolvedPrev =
      previousClose > 0
        ? previousClose
        : analytics?.previous_close && analytics.previous_close > 0
          ? analytics.previous_close
          : activeSpot

    const rawLow =
      analytics?.day_low && analytics.day_low > 0
        ? analytics.day_low
        : Math.min(activeSpot, resolvedPrev) * 0.9965
    const rawHigh =
      analytics?.day_high && analytics.day_high > 0
        ? analytics.day_high
        : Math.max(activeSpot, resolvedPrev) * 1.0035
    const dayLow = Math.min(rawLow, activeSpot)
    const dayHigh = Math.max(rawHigh, activeSpot)
    const rangePct =
      dayHigh > dayLow
        ? Math.min(100, Math.max(0, ((activeSpot - dayLow) / (dayHigh - dayLow)) * 100))
        : 50

    const totalCe = analytics?.total_call_oi ?? 0
    const totalPe = analytics?.total_put_oi ?? 0
    const oiSum = totalCe + totalPe
    const callSharePct = oiSum > 0 ? (totalCe / oiSum) * 100 : 50
    const putSharePct = 100 - callSharePct

    const atmRow = strikes.find((s) => s.strike_price === spotBracket.atmStrike)
    const straddleUnit = atmRow ? atmRow.call_ltp + atmRow.put_ltp : 0
    const straddleLotInr = straddleUnit * lotSize

    let maxPainStrike: number | null = null
    if (strikes.length > 0) {
      let minPayout = Number.POSITIVE_INFINITY
      for (const candidate of strikes) {
        const settle = candidate.strike_price
        let payout = 0
        for (const row of strikes) {
          if (settle > row.strike_price) {
            payout += (settle - row.strike_price) * row.call_oi
          } else if (settle < row.strike_price) {
            payout += (row.strike_price - settle) * row.put_oi
          }
        }
        if (payout < minPayout) {
          minPayout = payout
          maxPainStrike = settle
        }
      }
    }

    return {
      dayLow,
      dayHigh,
      rangePct,
      totalCe,
      totalPe,
      callSharePct,
      putSharePct,
      straddleUnit,
      straddleLotInr,
      maxPainStrike,
    }
  }, [analytics, activeSpot, previousClose, strikes, spotBracket.atmStrike, lotSize])

  const pcrSentiment = useMemo(() => {
    const pcr = analytics?.pcr_oi ?? 1.0
    if (pcr >= 1.1) return 'BULLISH PUT SUPPORT'
    if (pcr <= 0.85) return 'BEARISH CALL SUPPLY'
    return 'BALANCED OI REGIME'
  }, [analytics])

  const totalPutOiChange = analytics?.total_put_oi_change ?? 0
  const totalCallOiChange = analytics?.total_call_oi_change ?? 0
  const oiBuildupSignal = analytics?.oi_buildup_signal ?? 'BALANCED OI FLOW'

  const putOiChgColorCls =
    totalPutOiChange > 0
      ? 'text-[#00E5A0]'
      : totalPutOiChange < 0
        ? 'text-[#FF3B5C]'
        : 'text-[#94A3B8]'

  const callOiChgColorCls =
    totalCallOiChange > 0
      ? 'text-[#00E5A0]'
      : totalCallOiChange < 0
        ? 'text-[#FF3B5C]'
        : 'text-[#94A3B8]'

  const oiSignalBadgeCls = useMemo(() => {
    if (oiBuildupSignal === 'FRESH PUT WRITING') {
      return 'border-[#00E5A0]/45 bg-[#00E5A0]/12 text-[#00E5A0]'
    }
    if (oiBuildupSignal === 'FRESH CALL WRITING') {
      return 'border-[#FF3B5C]/45 bg-[#FF3B5C]/12 text-[#FF3B5C]'
    }
    if (oiBuildupSignal === 'LONG/SHORT UNWINDING') {
      return 'border-amber-500/45 bg-amber-500/15 text-amber-300'
    }
    return 'border-[#1E2538] bg-[#171D2B] text-[#94A3B8]'
  }, [oiBuildupSignal])

  const atmIv = analytics?.atm_iv ?? 0
  const atmCallThetaLot = analytics?.atm_call_theta_lot ?? 0
  const atmPutThetaLot = analytics?.atm_put_theta_lot ?? 0
  const buyerRegime = analytics?.buyer_regime ?? 'MODERATE IV'

  const buyerRegimeBadgeCls = useMemo(() => {
    if (buyerRegime.startsWith('LOW IV')) {
      return 'border-[#00E5A0]/45 bg-[#00E5A0]/12 text-[#00E5A0]'
    }
    if (buyerRegime.startsWith('HIGH IV')) {
      return 'border-[#FF3B5C]/45 bg-[#FF3B5C]/12 text-[#FF3B5C]'
    }
    return 'border-[#00B4D8]/50 bg-[#00B4D8]/16 text-[#38BDF8]'
  }, [buyerRegime])

  const resolvedPrevClose =
    previousClose > 0
      ? previousClose
      : analytics?.previous_close && analytics.previous_close > 0
        ? analytics.previous_close
        : activeSpot

  const spotCardThemeCls = isPositive
    ? 'border-[#00E5A0]/45 bg-[#111520] shadow-[inset_0_0_24px_rgba(0,229,160,0.07)]'
    : 'border-[#FF3B5C]/45 bg-[#111520] shadow-[inset_0_0_24px_rgba(255,59,92,0.08)]'

  const spotPriceColorCls = isPositive ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'

  const dayChangeBadgeCls = isPositive
    ? 'border-[#00E5A0]/45 bg-[#00E5A0]/12 text-[#00E5A0]'
    : 'border-[#FF3B5C]/45 bg-[#FF3B5C]/12 text-[#FF3B5C]'

  const isGreeksMode = viewMode === 'greeks'
  const totalCols = isGreeksMode ? 11 : 7

  // Static Floating Live SPOT • ATM Divider Row
  const renderSpotDividerRow = (key: string) => (
    <tr key={key} className="select-none">
      <td colSpan={totalCols} className="p-0">
        <div className="relative flex items-center justify-center py-1.5 bg-[#090B10]">
          <div className="absolute inset-x-0 h-[2px] bg-gradient-to-r from-transparent via-[#00B4D8] to-transparent shadow-[0_0_12px_rgba(0,180,216,0.65)]" />
          <div className="relative z-10 flex items-center gap-2 rounded-full border border-[#00B4D8]/55 bg-[#111520] px-3.5 py-0.5 font-mono text-[11px] font-bold tracking-wide text-[#F1F5F9] shadow-[0_0_14px_rgba(0,180,216,0.3)] tabular-nums">
            <span
              className={`h-2 w-2 rounded-full ${
                isPositive ? 'bg-[#00E5A0]' : 'bg-[#FF3B5C]'
              }`}
            />
            <span className="text-[#F1F5F9]">
              SPOT ₹
              {activeSpot.toLocaleString('en-IN', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </span>
            <span className="text-[#64748B]">•</span>
            <span className="text-[#38BDF8]">
              ATM {spotBracket.atmStrike.toLocaleString('en-IN')}
            </span>
          </div>
        </div>
      </td>
    </tr>
  )

  return (
    <div className="space-y-4 overflow-visible">
      {/* 6-Card Trader KPI Strip */}
      <section className="overflow-visible grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3.5">
        {/* Card 1: Underlying Spot */}
        <div
          className={`overflow-visible rounded-xl border p-4 min-h-[124px] flex flex-col justify-between ${spotCardThemeCls}`}
        >
          <div className="overflow-visible flex items-center justify-between text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>{indexMeta.display_name}</span>
          </div>
          <div className="mt-2 space-y-1">
            <div className={`font-mono text-xl font-bold tabular-nums ${spotPriceColorCls}`}>
              ₹{activeSpot.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
            <span
              className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${dayChangeBadgeCls}`}
            >
              {isPositive ? '▲ +' : '▼ '}
              {spotChange.toFixed(2)} ({isPositive ? '+' : ''}
              {spotChangePct.toFixed(2)}%)
            </span>
          </div>
          <div className="mt-2 flex items-center justify-between gap-1 font-mono text-[10px] text-[#94A3B8] tabular-nums">
            <span>
              Prev:{' '}
              <strong className="font-semibold text-[#F1F5F9]/85">
                ₹
                {resolvedPrevClose.toLocaleString('en-IN', {
                  minimumFractionDigits: 0,
                  maximumFractionDigits: 2,
                })}
              </strong>
            </span>
            <span>
              ATM <strong className="font-semibold text-[#38BDF8]">{spotBracket.atmStrike}</strong>
            </span>
          </div>
        </div>

        {/* Card 2: Put-Call Ratio */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="overflow-visible text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            Put-Call Ratio
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-[#F1F5F9] tabular-nums">
            {analytics ? analytics.pcr_oi.toFixed(3) : '—'}
          </div>
          <div className="mt-2">
            <span className="inline-block rounded-full border border-[#A855F7]/45 bg-[#A855F7]/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#C084FC]">
              {pcrSentiment}
            </span>
          </div>
        </div>

        {/* Card 3: Resistance (Max Call OI) */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Resistance (Call OI)</span>
            <TrendingDown className="h-3.5 w-3.5 shrink-0 text-[#FF3B5C]" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-[#FF3B5C] tabular-nums">
            {analytics?.max_call_oi_strike
              ? analytics.max_call_oi_strike.toLocaleString('en-IN')
              : '—'}
          </div>
          <div className="mt-2 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            Total CE OI: {analytics ? formatCompactNumber(analytics.total_call_oi) : '—'}
          </div>
        </div>

        {/* Card 4: Support (Max Put OI) */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Support (Put OI)</span>
            <TrendingUp className="h-3.5 w-3.5 shrink-0 text-[#00E5A0]" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-[#00E5A0] tabular-nums">
            {analytics?.max_put_oi_strike
              ? analytics.max_put_oi_strike.toLocaleString('en-IN')
              : '—'}
          </div>
          <div className="mt-2 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            Total PE OI: {analytics ? formatCompactNumber(analytics.total_put_oi) : '—'}
          </div>
        </div>

        {/* Card 5: Intraday OI Change */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Intraday OI Change</span>
            <Activity className="h-3.5 w-3.5 shrink-0 text-[#38BDF8]" />
          </div>
          <div className="mt-2 font-mono text-sm font-bold tabular-nums flex flex-wrap items-center gap-1.5">
            <span className={putOiChgColorCls}>
              PE {analytics ? formatSignedCompactNumber(totalPutOiChange) : '—'}
            </span>
            <span className="text-[#64748B]">|</span>
            <span className={callOiChgColorCls}>
              CE {analytics ? formatSignedCompactNumber(totalCallOiChange) : '—'}
            </span>
          </div>
          <div className="mt-2">
            <span
              className={`inline-block rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${oiSignalBadgeCls}`}
            >
              {oiBuildupSignal}
            </span>
          </div>
        </div>

        {/* Card 6: Buyer Theta & ATM IV */}
        <div className="overflow-visible rounded-xl border border-[#1E2538] bg-[#111520] p-4 min-h-[124px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Buyer Theta &amp; ATM IV</span>
            <Clock className="h-3.5 w-3.5 shrink-0 text-[#00B4D8]" />
          </div>
          <div className="mt-2 space-y-1 font-mono tabular-nums">
            <div className="text-lg font-bold text-[#F1F5F9]">
              ATM IV: {analytics ? `${atmIv.toFixed(2)}%` : '—'}
            </div>
            <div className="text-[10px] text-[#94A3B8] leading-tight">
              1-Lot Daily Decay:{' '}
              <span className="font-semibold text-[#FF3B5C]">
                CE ₹{analytics ? atmCallThetaLot.toFixed(0) : '—'}
              </span>{' '}
              |{' '}
              <span className="font-semibold text-[#FF3B5C]">
                PE ₹{analytics ? atmPutThetaLot.toFixed(0) : '—'}
              </span>
            </div>
          </div>
          <div className="mt-2">
            <span
              className={`inline-block rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${buyerRegimeBadgeCls}`}
            >
              {buyerRegime}
            </span>
          </div>
        </div>
      </section>

      {/* Compact Single-Row Market Breadth & Intraday Range Bar */}
      <section className="rounded-xl border border-[#1E2538] bg-[#111520] px-4 py-3">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center font-mono text-xs tabular-nums">
          {/* Segment 1 (4 cols): Intraday Day Range Slider (Day Low ──●── Day High) */}
          <div className="lg:col-span-4 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-[#94A3B8]">
              <span>
                Day Low{' '}
                <strong className="text-[#F1F5F9]">
                  ₹{breadthStats.dayLow.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
                </strong>
              </span>
              <span className="text-[10px] uppercase tracking-wider text-[#64748B]">
                Intraday Range
              </span>
              <span>
                Day High{' '}
                <strong className="text-[#F1F5F9]">
                  ₹{breadthStats.dayHigh.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
                </strong>
              </span>
            </div>
            <div className="relative h-2 w-full rounded-full bg-[#090B10] border border-[#1E2538]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#FF3B5C]/70 via-[#00B4D8]/80 to-[#00E5A0]/80"
                style={{ width: `${breadthStats.rangePct}%` }}
              />
              <span
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-3.5 w-3.5 rounded-full border-2 border-[#F1F5F9] bg-[#00B4D8] shadow-[0_0_8px_rgba(0,180,216,0.85)]"
                style={{ left: `${breadthStats.rangePct}%` }}
                title={`Spot ₹${activeSpot.toFixed(2)} (${breadthStats.rangePct.toFixed(0)}% of Day Range)`}
              />
            </div>
          </div>

          {/* Segment 2 (5 cols): Total Call vs Put OI Tug-of-War Bar */}
          <div className="lg:col-span-5 space-y-1.5 lg:border-x lg:border-[#1E2538] lg:px-4">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-[#FF3B5C] font-semibold">
                Call OI {breadthStats.callSharePct.toFixed(0)}% (
                {analytics ? formatCompactNumber(breadthStats.totalCe) : '—'})
              </span>
              <span className="text-[#00E5A0] font-semibold">
                Put OI {breadthStats.putSharePct.toFixed(0)}% (
                {analytics ? formatCompactNumber(breadthStats.totalPe) : '—'})
              </span>
            </div>
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-[#090B10] border border-[#1E2538]">
              <div
                className="h-full bg-[#FF3B5C]"
                style={{ width: `${breadthStats.callSharePct}%` }}
              />
              <div
                className="h-full bg-[#00E5A0]"
                style={{ width: `${breadthStats.putSharePct}%` }}
              />
            </div>
          </div>

          {/* Segment 3 (3 cols): ATM Straddle Combined Premium & Max Pain Reference */}
          <div className="lg:col-span-3 flex flex-wrap items-center justify-between lg:justify-end gap-2">
            <div className="rounded-lg border border-[#1E2538] bg-[#171D2B] px-2.5 py-1.5">
              <div className="text-[10px] uppercase tracking-wider text-[#94A3B8]">
                ATM Straddle ({spotBracket.atmStrike})
              </div>
              <div className="mt-0.5 text-xs font-bold text-[#F1F5F9]">
                {breadthStats.straddleUnit > 0
                  ? `₹${breadthStats.straddleUnit.toFixed(2)} (${formatINR(breadthStats.straddleLotInr)}/lot)`
                  : '—'}
              </div>
            </div>
            <div className="rounded-lg border border-[#A855F7]/40 bg-[#A855F7]/12 px-2.5 py-1.5">
              <div className="text-[10px] uppercase tracking-wider text-[#C084FC]">Max Pain</div>
              <div className="mt-0.5 text-xs font-bold text-[#F1F5F9]">
                {breadthStats.maxPainStrike !== null
                  ? breadthStats.maxPainStrike.toLocaleString('en-IN')
                  : '—'}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* TradingView Lightweight Charts v5 Live Candlestick & OI Levels Panel */}
      {showLiveChart && (
        <LiveIndexChart
          symbol={symbol}
          displayName={indexMeta.display_name}
          liveSpot={activeSpot}
          previousClose={resolvedPrevClose}
          maxCallOiStrike={analytics?.max_call_oi_strike ?? null}
          maxPutOiStrike={analytics?.max_put_oi_strike ?? null}
          maxPainStrike={breadthStats.maxPainStrike}
        />
      )}

      {/* Clean Angel One / Groww Style Option Chain Matrix */}
      <section className="rounded-xl border border-[#1E2538] bg-[#111520] p-4 space-y-3">
        {/* Sleek Minimal Single-Row Toolbar */}
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[#1E2538] bg-[#171D2B] px-3.5 py-2 text-[11px] font-mono text-[#94A3B8] tabular-nums">
          {/* Left: Subtle Call OI & Put OI Bar-Indicator Legend */}
          <div className="flex items-center gap-2.5">
            <span className="flex items-center gap-1.5 text-[#FF3B5C] font-medium">
              <span className="inline-block h-2.5 w-2.5 rounded-xs bg-[#FF3B5C]/35 border border-[#FF3B5C]/75" />
              Call OI
            </span>
            <span className="text-[#64748B]">·</span>
            <span className="flex items-center gap-1.5 text-[#00E5A0] font-medium">
              <span className="inline-block h-2.5 w-2.5 rounded-xs bg-[#00E5A0]/35 border border-[#00E5A0]/75" />
              Put OI
            </span>
          </div>

          {/* Right: Live Chart Toggle + Two-Tab Segmented Toggle: Standard | Greeks */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowLiveChart((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-semibold cursor-pointer transition-colors ${
                showLiveChart
                  ? 'border-[#00B4D8]/65 bg-[#00B4D8]/18 text-[#38BDF8]'
                  : 'border-[#1E2538] bg-[#090B10] text-[#94A3B8] hover:text-[#F1F5F9]'
              }`}
            >
              <CandlestickChart className="h-3.5 w-3.5" />
              <span>Live Chart</span>
            </button>

            <div className="flex items-center rounded-md border border-[#1E2538] bg-[#090B10] p-0.5">
              {(
                [
                  { id: 'standard', label: 'Standard' },
                  { id: 'greeks', label: 'Greeks' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setViewMode(opt.id)}
                  className={`rounded px-3 py-1 text-[11px] font-semibold cursor-pointer ${
                    viewMode === opt.id
                      ? 'bg-[#00B4D8] text-[#090B10]'
                      : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Flicker-Free Symmetric Option Chain Table (Zero Horizontal Scroll) */}
        <div className="max-h-[640px] overflow-y-auto overflow-x-hidden rounded-lg border border-[#1E2538] bg-[#111520]">
          <table className="w-full table-fixed border-collapse font-mono text-xs tabular-nums">
            {isGreeksMode ? (
              <colgroup>
                <col className="w-[8.5%]" />
                <col className="w-[8.5%]" />
                <col className="w-[8.5%]" />
                <col className="w-[8.5%]" />
                <col className="w-[8.5%]" />
                <col className="w-[15%]" />
                <col className="w-[8.5%]" />
                <col className="w-[8.5%]" />
                <col className="w-[8.5%]" />
                <col className="w-[8.5%]" />
                <col className="w-[8.5%]" />
              </colgroup>
            ) : (
              <colgroup>
                <col className="w-[14%]" />
                <col className="w-[14%]" />
                <col className="w-[14%]" />
                <col className="w-[16%]" />
                <col className="w-[14%]" />
                <col className="w-[14%]" />
                <col className="w-[14%]" />
              </colgroup>
            )}

            <thead className="sticky top-0 z-20 bg-[#171D2B] text-[10px] uppercase tracking-wider text-[#94A3B8] border-b border-[#1E2538]">
              {isGreeksMode ? (
                <tr>
                  {/* CALL SIDE (Right-Aligned toward STRIKE): ν VEGA | Θ THETA | Δ DELTA | IV | CALL LTP */}
                  <th className="align-middle py-2.5 pl-2 pr-4 text-right">
                    <div className="flex flex-col items-end justify-center leading-tight">
                      <span className="text-[11px] font-bold normal-case text-[#C084FC]">ν</span>
                      <span className="text-[9px] text-[#94A3B8]">VEGA</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 pl-2 pr-4 text-right">
                    <div className="flex flex-col items-end justify-center leading-tight">
                      <span className="text-[11px] font-bold text-[#FF3B5C]">Θ</span>
                      <span className="text-[9px] text-[#94A3B8]">THETA</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 pl-2 pr-4 text-right">
                    <div className="flex flex-col items-end justify-center leading-tight">
                      <span className="text-[11px] font-bold text-[#00E5A0]">Δ</span>
                      <span className="text-[9px] text-[#94A3B8]">DELTA</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 pl-2 pr-4 text-right">IV</th>
                  <th className="align-middle py-2.5 pl-2 pr-4 text-right text-[#F1F5F9]">CALL LTP</th>

                  {/* CENTER STRIKE SPINE */}
                  <th className="align-middle py-2.5 px-2 bg-[#090B10] text-center text-[#F1F5F9] border-x border-[#1E2538]">
                    STRIKE
                  </th>

                  {/* PUT SIDE (Left-Aligned mirroring CALL SIDE): PUT LTP | IV | Δ DELTA | Θ THETA | ν VEGA */}
                  <th className="align-middle py-2.5 pl-4 pr-2 text-left text-[#F1F5F9]">PUT LTP</th>
                  <th className="align-middle py-2.5 pl-4 pr-2 text-left">IV</th>
                  <th className="align-middle py-2.5 pl-4 pr-2 text-left">
                    <div className="flex flex-col items-start justify-center leading-tight">
                      <span className="text-[11px] font-bold text-[#FF3B5C]">Δ</span>
                      <span className="text-[9px] text-[#94A3B8]">DELTA</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 pl-4 pr-2 text-left">
                    <div className="flex flex-col items-start justify-center leading-tight">
                      <span className="text-[11px] font-bold text-[#FF3B5C]">Θ</span>
                      <span className="text-[9px] text-[#94A3B8]">THETA</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 pl-4 pr-2 text-left">
                    <div className="flex flex-col items-start justify-center leading-tight">
                      <span className="text-[11px] font-bold normal-case text-[#C084FC]">ν</span>
                      <span className="text-[9px] text-[#94A3B8]">VEGA</span>
                    </div>
                  </th>
                </tr>
              ) : (
                <tr>
                  {/* CALL SIDE (Right-Aligned toward STRIKE): OI (Chg %) | VOLUME | CALL LTP */}
                  <th className="align-middle py-2.5 pl-2 pr-4 text-right text-[#FF3B5C]">OI (Chg %)</th>
                  <th className="align-middle py-2.5 pl-2 pr-4 text-right">VOLUME</th>
                  <th className="align-middle py-2.5 pl-2 pr-4 text-right text-[#F1F5F9]">CALL LTP</th>

                  {/* CENTER STRIKE SPINE */}
                  <th className="align-middle py-2.5 px-2 bg-[#090B10] text-center text-[#F1F5F9] border-x border-[#1E2538]">
                    STRIKE
                  </th>

                  {/* PUT SIDE (Left-Aligned mirroring CALL SIDE): PUT LTP | VOLUME | OI (Chg %) */}
                  <th className="align-middle py-2.5 pl-4 pr-2 text-left text-[#F1F5F9]">PUT LTP</th>
                  <th className="align-middle py-2.5 pl-4 pr-2 text-left">VOLUME</th>
                  <th className="align-middle py-2.5 pl-4 pr-2 text-left text-[#00E5A0]">OI (Chg %)</th>
                </tr>
              )}
            </thead>

            <tbody className="divide-y divide-[#1E2538]">
              {strikes.length > 0 &&
                matrixLowerStrike === null &&
                renderSpotDividerRow('spot-divider-top')}

              {strikes.map((row) => {
                const strikeVal = row.strike_price
                const callIsItm = strikeVal < activeSpot
                const putIsItm = strikeVal > activeSpot
                const isAtmStrike = strikeVal === spotBracket.atmStrike

                const callOiPct = Math.min(100, (row.call_oi / maxSingleOi) * 100)
                const putOiPct = Math.min(100, (row.put_oi / maxSingleOi) * 100)

                const callBg = callIsItm ? 'bg-[#38BDF8]/[0.055]' : 'bg-[#111520]'
                const putBg = putIsItm ? 'bg-[#38BDF8]/[0.055]' : 'bg-[#111520]'

                const callOiChg = row.call_oi_change ?? 0
                const putOiChg = row.put_oi_change ?? 0
                const callVol = row.call_volume ?? 0
                const putVol = row.put_volume ?? 0

                const prevCallOi = row.call_oi - callOiChg
                const callOiChgPct =
                  row.call_oi_chg_pct !== undefined
                    ? row.call_oi_chg_pct
                    : prevCallOi > 0
                      ? Number(((callOiChg / prevCallOi) * 100).toFixed(2))
                      : 0

                const prevPutOi = row.put_oi - putOiChg
                const putOiChgPct =
                  row.put_oi_chg_pct !== undefined
                    ? row.put_oi_chg_pct
                    : prevPutOi > 0
                      ? Number(((putOiChg / prevPutOi) * 100).toFixed(2))
                      : 0

                const callLtpChgPct = row.call_ltp_chg_pct ?? 0
                const putLtpChgPct = row.put_ltp_chg_pct ?? 0

                const showDividerAfterRow =
                  matrixLowerStrike !== null && strikeVal === matrixLowerStrike

                return (
                  <Fragment key={row.strike_price}>
                    {isGreeksMode ? (
                      <tr className="group hover:bg-[#171D2B]/55 transition-colors">
                        {/* CALL SIDE (Right-Aligned): ν VEGA | Θ THETA | Δ DELTA | IV | CALL LTP (2-line + B/S) */}
                        <td className={`align-middle py-2.5 pl-2 pr-4 text-right tabular-nums text-[#94A3B8] ${callBg}`}>
                          {formatGreekTwoDec(row.call_vega, row.call_iv > 0)}
                        </td>
                        <td className={`align-middle py-2.5 pl-2 pr-4 text-right tabular-nums text-[#94A3B8] ${callBg}`}>
                          {formatGreekTwoDec(row.call_theta, row.call_iv > 0)}
                        </td>
                        <td className={`align-middle py-2.5 pl-2 pr-4 text-right tabular-nums text-[#F1F5F9] ${callBg}`}>
                          {formatGreekTwoDec(row.call_delta, row.call_iv > 0 || row.call_ltp > 0)}
                        </td>
                        <td className={`align-middle py-2.5 pl-2 pr-4 text-right tabular-nums text-[#94A3B8] ${callBg}`}>
                          {row.call_iv > 0 ? `${(row.call_iv * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className={`relative align-middle py-2.5 pl-2 pr-4 text-right tabular-nums ${callBg}`}>
                          {onQuickTrade && row.call_ltp > 0 && (
                            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute left-1.5 top-1/2 -translate-y-1/2 z-20 flex items-center gap-1 rounded bg-[#090B10]/95 p-0.5 border border-[#1E2538] shadow-md">
                              <button
                                type="button"
                                title={`Buy 1 Lot (${lotSize}) ${strikeVal} CE @ ₹${row.call_ltp.toFixed(2)}`}
                                onClick={() =>
                                  onQuickTrade({
                                    side: 'BUY',
                                    optionType: 'CE',
                                    strike: strikeVal,
                                    ltp: row.call_ltp,
                                    iv: row.call_iv,
                                  })
                                }
                                className="h-5 w-5 rounded bg-[#00E5A0]/20 border border-[#00E5A0]/60 text-[10px] font-bold text-[#00E5A0] hover:bg-[#00E5A0] hover:text-[#090B10] cursor-pointer"
                              >
                                B
                              </button>
                              <button
                                type="button"
                                title={`Sell 1 Lot (${lotSize}) ${strikeVal} CE @ ₹${row.call_ltp.toFixed(2)}`}
                                onClick={() =>
                                  onQuickTrade({
                                    side: 'SELL',
                                    optionType: 'CE',
                                    strike: strikeVal,
                                    ltp: row.call_ltp,
                                    iv: row.call_iv,
                                  })
                                }
                                className="h-5 w-5 rounded bg-[#FF3B5C]/20 border border-[#FF3B5C]/60 text-[10px] font-bold text-[#FF3B5C] hover:bg-[#FF3B5C] hover:text-[#090B10] cursor-pointer"
                              >
                                S
                              </button>
                            </div>
                          )}
                          <div className="flex flex-col items-end justify-center leading-tight">
                            <span
                              className={`font-semibold ${
                                row.call_ltp > 0 ? 'text-[#F1F5F9]' : 'text-[#64748B]'
                              }`}
                            >
                              {row.call_ltp > 0 ? `₹${row.call_ltp.toFixed(2)}` : '—'}
                            </span>
                            {row.call_ltp > 0 && (
                              <span
                                className={`mt-0.5 text-[10px] font-medium ${pctTextCls(callLtpChgPct)}`}
                              >
                                {formatLtpPctSubline(row.call_ltp, callLtpChgPct)}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* CENTER STRIKE SPINE */}
                        <td
                          className={`align-middle py-2.5 px-2 text-center font-bold tabular-nums border-x border-[#1E2538] ${
                            isAtmStrike
                              ? 'bg-[#00B4D8]/22 text-[#38BDF8] ring-1 ring-inset ring-[#00B4D8]'
                              : 'bg-[#171D2B] text-[#F1F5F9]'
                          }`}
                        >
                          {strikeVal.toLocaleString('en-IN')}
                        </td>

                        {/* PUT SIDE (Left-Aligned): PUT LTP (2-line + B/S) | IV | Δ DELTA | Θ THETA | ν VEGA */}
                        <td className={`relative align-middle py-2.5 pl-4 pr-2 text-left tabular-nums ${putBg}`}>
                          <div className="flex flex-col items-start justify-center leading-tight">
                            <span
                              className={`font-semibold ${
                                row.put_ltp > 0 ? 'text-[#F1F5F9]' : 'text-[#64748B]'
                              }`}
                            >
                              {row.put_ltp > 0 ? `₹${row.put_ltp.toFixed(2)}` : '—'}
                            </span>
                            {row.put_ltp > 0 && (
                              <span
                                className={`mt-0.5 text-[10px] font-medium ${pctTextCls(putLtpChgPct)}`}
                              >
                                {formatLtpPctSubline(row.put_ltp, putLtpChgPct)}
                              </span>
                            )}
                          </div>
                          {onQuickTrade && row.put_ltp > 0 && (
                            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute right-1.5 top-1/2 -translate-y-1/2 z-20 flex items-center gap-1 rounded bg-[#090B10]/95 p-0.5 border border-[#1E2538] shadow-md">
                              <button
                                type="button"
                                title={`Buy 1 Lot (${lotSize}) ${strikeVal} PE @ ₹${row.put_ltp.toFixed(2)}`}
                                onClick={() =>
                                  onQuickTrade({
                                    side: 'BUY',
                                    optionType: 'PE',
                                    strike: strikeVal,
                                    ltp: row.put_ltp,
                                    iv: row.put_iv,
                                  })
                                }
                                className="h-5 w-5 rounded bg-[#00E5A0]/20 border border-[#00E5A0]/60 text-[10px] font-bold text-[#00E5A0] hover:bg-[#00E5A0] hover:text-[#090B10] cursor-pointer"
                              >
                                B
                              </button>
                              <button
                                type="button"
                                title={`Sell 1 Lot (${lotSize}) ${strikeVal} PE @ ₹${row.put_ltp.toFixed(2)}`}
                                onClick={() =>
                                  onQuickTrade({
                                    side: 'SELL',
                                    optionType: 'PE',
                                    strike: strikeVal,
                                    ltp: row.put_ltp,
                                    iv: row.put_iv,
                                  })
                                }
                                className="h-5 w-5 rounded bg-[#FF3B5C]/20 border border-[#FF3B5C]/60 text-[10px] font-bold text-[#FF3B5C] hover:bg-[#FF3B5C] hover:text-[#090B10] cursor-pointer"
                              >
                                S
                              </button>
                            </div>
                          )}
                        </td>
                        <td className={`align-middle py-2.5 pl-4 pr-2 text-left tabular-nums text-[#94A3B8] ${putBg}`}>
                          {row.put_iv > 0 ? `${(row.put_iv * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className={`align-middle py-2.5 pl-4 pr-2 text-left tabular-nums text-[#F1F5F9] ${putBg}`}>
                          {formatGreekTwoDec(row.put_delta, row.put_iv > 0 || row.put_ltp > 0)}
                        </td>
                        <td className={`align-middle py-2.5 pl-4 pr-2 text-left tabular-nums text-[#94A3B8] ${putBg}`}>
                          {formatGreekTwoDec(row.put_theta, row.put_iv > 0)}
                        </td>
                        <td className={`align-middle py-2.5 pl-4 pr-2 text-left tabular-nums text-[#94A3B8] ${putBg}`}>
                          {formatGreekTwoDec(row.put_vega, row.put_iv > 0)}
                        </td>
                      </tr>
                    ) : (
                      <tr className="group hover:bg-[#171D2B]/55 transition-colors">
                        {/* CALL OI (Chg %) — Right-Aligned Merged Two-Line Cell */}
                        <td className={`relative overflow-hidden align-middle py-2.5 pl-2 pr-4 text-right tabular-nums ${callBg}`}>
                          <div
                            className="pointer-events-none absolute inset-y-1 right-0 rounded-l bg-[#FF3B5C]/22"
                            style={{ width: `${callOiPct}%` }}
                          />
                          <div className="relative z-10 flex flex-col items-end justify-center leading-tight">
                            <span className="font-semibold text-[#F1F5F9]">
                              {formatCompactNumber(row.call_oi)}
                            </span>
                            <span className={`mt-0.5 text-[10px] font-medium ${pctTextCls(callOiChgPct)}`}>
                              {formatOiPctSubline(row.call_oi, callOiChg, callOiChgPct)}
                            </span>
                          </div>
                        </td>

                        {/* CALL VOLUME — Right-Aligned */}
                        <td className={`align-middle py-2.5 pl-2 pr-4 text-right tabular-nums text-[#94A3B8] ${callBg}`}>
                          {callVol > 0 ? formatCompactNumber(callVol) : '—'}
                        </td>

                        {/* CALL LTP + Intraday % Gain/Loss + Hover B/S Quick-Trade — Right-Aligned */}
                        <td className={`relative align-middle py-2.5 pl-2 pr-4 text-right tabular-nums ${callBg}`}>
                          {onQuickTrade && row.call_ltp > 0 && (
                            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute left-1.5 top-1/2 -translate-y-1/2 z-20 flex items-center gap-1 rounded bg-[#090B10]/95 p-0.5 border border-[#1E2538] shadow-md">
                              <button
                                type="button"
                                title={`Buy 1 Lot (${lotSize}) ${strikeVal} CE @ ₹${row.call_ltp.toFixed(2)}`}
                                onClick={() =>
                                  onQuickTrade({
                                    side: 'BUY',
                                    optionType: 'CE',
                                    strike: strikeVal,
                                    ltp: row.call_ltp,
                                    iv: row.call_iv,
                                  })
                                }
                                className="h-5 w-5 rounded bg-[#00E5A0]/20 border border-[#00E5A0]/60 text-[10px] font-bold text-[#00E5A0] hover:bg-[#00E5A0] hover:text-[#090B10] cursor-pointer"
                              >
                                B
                              </button>
                              <button
                                type="button"
                                title={`Sell 1 Lot (${lotSize}) ${strikeVal} CE @ ₹${row.call_ltp.toFixed(2)}`}
                                onClick={() =>
                                  onQuickTrade({
                                    side: 'SELL',
                                    optionType: 'CE',
                                    strike: strikeVal,
                                    ltp: row.call_ltp,
                                    iv: row.call_iv,
                                  })
                                }
                                className="h-5 w-5 rounded bg-[#FF3B5C]/20 border border-[#FF3B5C]/60 text-[10px] font-bold text-[#FF3B5C] hover:bg-[#FF3B5C] hover:text-[#090B10] cursor-pointer"
                              >
                                S
                              </button>
                            </div>
                          )}
                          <div className="flex flex-col items-end justify-center leading-tight">
                            <span
                              className={`font-semibold ${
                                row.call_ltp > 0 ? 'text-[#F1F5F9]' : 'text-[#64748B]'
                              }`}
                            >
                              {row.call_ltp > 0 ? `₹${row.call_ltp.toFixed(2)}` : '—'}
                            </span>
                            {row.call_ltp > 0 && (
                              <span
                                className={`mt-0.5 text-[10px] font-medium ${pctTextCls(callLtpChgPct)}`}
                              >
                                {formatLtpPctSubline(row.call_ltp, callLtpChgPct)}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* CENTER STRIKE SPINE */}
                        <td
                          className={`align-middle py-2.5 px-2 text-center font-bold tabular-nums border-x border-[#1E2538] ${
                            isAtmStrike
                              ? 'bg-[#00B4D8]/22 text-[#38BDF8] ring-1 ring-inset ring-[#00B4D8]'
                              : 'bg-[#171D2B] text-[#F1F5F9]'
                          }`}
                        >
                          {strikeVal.toLocaleString('en-IN')}
                        </td>

                        {/* PUT LTP + Intraday % Gain/Loss + Hover B/S Quick-Trade — Left-Aligned */}
                        <td className={`relative align-middle py-2.5 pl-4 pr-2 text-left tabular-nums ${putBg}`}>
                          <div className="flex flex-col items-start justify-center leading-tight">
                            <span
                              className={`font-semibold ${
                                row.put_ltp > 0 ? 'text-[#F1F5F9]' : 'text-[#64748B]'
                              }`}
                            >
                              {row.put_ltp > 0 ? `₹${row.put_ltp.toFixed(2)}` : '—'}
                            </span>
                            {row.put_ltp > 0 && (
                              <span
                                className={`mt-0.5 text-[10px] font-medium ${pctTextCls(putLtpChgPct)}`}
                              >
                                {formatLtpPctSubline(row.put_ltp, putLtpChgPct)}
                              </span>
                            )}
                          </div>
                          {onQuickTrade && row.put_ltp > 0 && (
                            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute right-1.5 top-1/2 -translate-y-1/2 z-20 flex items-center gap-1 rounded bg-[#090B10]/95 p-0.5 border border-[#1E2538] shadow-md">
                              <button
                                type="button"
                                title={`Buy 1 Lot (${lotSize}) ${strikeVal} PE @ ₹${row.put_ltp.toFixed(2)}`}
                                onClick={() =>
                                  onQuickTrade({
                                    side: 'BUY',
                                    optionType: 'PE',
                                    strike: strikeVal,
                                    ltp: row.put_ltp,
                                    iv: row.put_iv,
                                  })
                                }
                                className="h-5 w-5 rounded bg-[#00E5A0]/20 border border-[#00E5A0]/60 text-[10px] font-bold text-[#00E5A0] hover:bg-[#00E5A0] hover:text-[#090B10] cursor-pointer"
                              >
                                B
                              </button>
                              <button
                                type="button"
                                title={`Sell 1 Lot (${lotSize}) ${strikeVal} PE @ ₹${row.put_ltp.toFixed(2)}`}
                                onClick={() =>
                                  onQuickTrade({
                                    side: 'SELL',
                                    optionType: 'PE',
                                    strike: strikeVal,
                                    ltp: row.put_ltp,
                                    iv: row.put_iv,
                                  })
                                }
                                className="h-5 w-5 rounded bg-[#FF3B5C]/20 border border-[#FF3B5C]/60 text-[10px] font-bold text-[#FF3B5C] hover:bg-[#FF3B5C] hover:text-[#090B10] cursor-pointer"
                              >
                                S
                              </button>
                            </div>
                          )}
                        </td>

                        {/* PUT VOLUME — Left-Aligned */}
                        <td className={`align-middle py-2.5 pl-4 pr-2 text-left tabular-nums text-[#94A3B8] ${putBg}`}>
                          {putVol > 0 ? formatCompactNumber(putVol) : '—'}
                        </td>

                        {/* PUT OI (Chg %) — Left-Aligned Merged Two-Line Cell */}
                        <td className={`relative overflow-hidden align-middle py-2.5 pl-4 pr-2 text-left tabular-nums ${putBg}`}>
                          <div
                            className="pointer-events-none absolute inset-y-1 left-0 rounded-r bg-[#00E5A0]/22"
                            style={{ width: `${putOiPct}%` }}
                          />
                          <div className="relative z-10 flex flex-col items-start justify-center leading-tight">
                            <span className="font-semibold text-[#F1F5F9]">
                              {formatCompactNumber(row.put_oi)}
                            </span>
                            <span className={`mt-0.5 text-[10px] font-medium ${pctTextCls(putOiChgPct)}`}>
                              {formatOiPctSubline(row.put_oi, putOiChg, putOiChgPct)}
                            </span>
                          </div>
                        </td>
                      </tr>
                    )}

                    {showDividerAfterRow && renderSpotDividerRow(`spot-divider-${row.strike_price}`)}
                  </Fragment>
                )
              })}

              {strikes.length === 0 && (
                <tr>
                  <td colSpan={totalCols} className="px-4 py-8 text-center text-[#64748B]">
                    Connecting to live {indexMeta.exchange} WebSocket stream for {indexMeta.display_name}...
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
