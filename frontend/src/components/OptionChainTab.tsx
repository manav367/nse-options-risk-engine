import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  CandlestickChart,
  Clock,
  Info,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import {
  formatCompactINR,
  formatCompactNumber,
  formatINR,
  formatSignedCompactNumber,
  formatStrike,
  snapStrikeToStep,
  type ChainAnalyticsResponse,
  type IndexMetadata,
  type IndexSymbol,
  type OptionType,
  type TradeSide,
} from '../api/client'
import { LiveIndexChart } from './LiveIndexChart'

type ChainViewMode = 'standard' | 'greeks'
type GreekScaleMode = 'unit' | 'lot'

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
  marketStatus?: 'OPEN' | 'CLOSED'
  isPlaybackSnapshot?: boolean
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

function formatScaledGreek(
  val: number | undefined,
  active: boolean,
  multiplier: number,
  decimals: number,
): string {
  if (!active || val === undefined || !Number.isFinite(val)) return '—'
  const scaled = val * multiplier
  const rounded = Number(scaled.toFixed(decimals))
  if (rounded === 0) return (0).toFixed(decimals)
  if (Math.abs(rounded) >= 1000 && decimals <= 2) {
    return formatStrike(rounded, decimals)
  }
  return rounded.toFixed(decimals)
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
  marketStatus = 'CLOSED',
  isPlaybackSnapshot = false,
  onQuickTrade,
}: OptionChainTabProps) {
  const strikeStep = analytics?.strike_step || indexMeta.strike_step
  const lotSize = analytics?.lot_size || indexMeta.lot_size

  const [viewMode, setViewMode] = useState<ChainViewMode>('standard')
  const [greekScale, setGreekScale] = useState<GreekScaleMode>('unit')
  const [showLiveChart, setShowLiveChart] = useState<boolean>(true)

  const activeSpot = liveSpot || analytics?.spot_price || indexMeta.fallback_spot
  const strikes = useMemo(() => analytics?.strikes_oi ?? [], [analytics])

  const [tickFlashes, setTickFlashes] = useState<Record<string, 'up' | 'down'>>({})
  const prevLtpsRef = useRef<Map<number, { call: number; put: number }>>(new Map())
  const prevChainKeyRef = useRef<string>('')

  useEffect(() => {
    const chainKey = `${symbol}::${analytics?.expiry_date ?? ''}`
    if (prevChainKeyRef.current !== chainKey) {
      prevChainKeyRef.current = chainKey
      const seeded = new Map<number, { call: number; put: number }>()
      for (const r of strikes) {
        seeded.set(r.strike_price, { call: r.call_ltp, put: r.put_ltp })
      }
      prevLtpsRef.current = seeded
      setTickFlashes({})
      return
    }
    if (strikes.length === 0) return

    const prevMap = prevLtpsRef.current
    const updates: Record<string, 'up' | 'down'> = {}
    for (const r of strikes) {
      const prev = prevMap.get(r.strike_price)
      if (prev) {
        if (r.call_ltp > 0 && prev.call > 0 && Math.abs(r.call_ltp - prev.call) >= 0.01) {
          updates[`${r.strike_price}:CE`] = r.call_ltp > prev.call ? 'up' : 'down'
        }
        if (r.put_ltp > 0 && prev.put > 0 && Math.abs(r.put_ltp - prev.put) >= 0.01) {
          updates[`${r.strike_price}:PE`] = r.put_ltp > prev.put ? 'up' : 'down'
        }
      }
      prevMap.set(r.strike_price, { call: r.call_ltp, put: r.put_ltp })
    }

    const keys = Object.keys(updates)
    if (keys.length === 0) return

    setTickFlashes((cur) => ({ ...cur, ...updates }))
    const timer = window.setTimeout(() => {
      setTickFlashes((cur) => {
        const next = { ...cur }
        for (const k of keys) {
          delete next[k]
        }
        return next
      })
    }, 320)
    return () => window.clearTimeout(timer)
  }, [strikes, symbol, analytics?.expiry_date])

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

  const atmRow = useMemo(
    () => strikes.find((s) => s.strike_price === spotBracket.atmStrike) ?? null,
    [strikes, spotBracket.atmStrike],
  )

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
  }, [analytics, activeSpot, previousClose, strikes, atmRow, lotSize])

  const pcrValue = analytics?.pcr_oi ?? 1.0
  const pcrSentiment = useMemo(() => {
    if (pcrValue >= 1.1) return 'BULLISH PUT SUPPORT'
    if (pcrValue <= 0.85) return 'BEARISH CALL SUPPLY'
    return 'BALANCED OI REGIME'
  }, [pcrValue])

  const totalPutOiChange = analytics?.total_put_oi_change ?? 0
  const totalCallOiChange = analytics?.total_call_oi_change ?? 0
  const oiBuildupSignal = analytics?.oi_buildup_signal ?? 'BALANCED OI FLOW'

  // Detect when cumulative PCR (< 1) and intraday OI flow (Fresh Put Writing) point in opposite directions
  const pcrFlowDivergenceNote = useMemo(() => {
    if (pcrValue < 1.0 && oiBuildupSignal === 'FRESH PUT WRITING') {
      return 'Note: Cumulative PCR (< 1.00) reflects heavier standing Call OI overhead, whereas intraday flow shows net Put writing today.'
    }
    if (pcrValue > 1.0 && oiBuildupSignal === 'FRESH CALL WRITING') {
      return 'Note: Cumulative PCR (> 1.00) reflects heavier standing Put OI support, whereas intraday flow shows net Call writing today.'
    }
    return ''
  }, [pcrValue, oiBuildupSignal])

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

  const oiSignalBadgeMeta = useMemo(() => {
    if (oiBuildupSignal === 'FRESH PUT WRITING') {
      return { cls: 'border-[#00E5A0]/40 text-[#00E5A0]', dot: 'bg-[#00E5A0]' }
    }
    if (oiBuildupSignal === 'FRESH CALL WRITING') {
      return { cls: 'border-[#FF3B5C]/40 text-[#FF3B5C]', dot: 'bg-[#FF3B5C]' }
    }
    if (oiBuildupSignal === 'LONG/SHORT UNWINDING') {
      return { cls: 'border-amber-500/40 text-amber-300', dot: 'bg-amber-400' }
    }
    return { cls: 'border-[#1E2538]/80 text-[#94A3B8]', dot: 'bg-[#64748B]' }
  }, [oiBuildupSignal])

  const pcrBadgeMeta = useMemo(() => {
    if (pcrValue >= 1.1) {
      return { cls: 'border-[#00E5A0]/40 text-[#00E5A0]', dot: 'bg-[#00E5A0]' }
    }
    if (pcrValue <= 0.85) {
      return { cls: 'border-[#FF3B5C]/40 text-[#FF3B5C]', dot: 'bg-[#FF3B5C]' }
    }
    return { cls: 'border-[#A855F7]/40 text-[#C084FC]', dot: 'bg-[#A855F7]' }
  }, [pcrValue])

  const atmIv = useMemo(() => {
    if (atmRow && atmRow.call_iv > 0 && atmRow.put_iv > 0) {
      return Number((((atmRow.call_iv + atmRow.put_iv) * 0.5) * 100).toFixed(2))
    }
    return analytics?.atm_iv ?? 0
  }, [atmRow, analytics?.atm_iv])

  // Calibrated 52-week index IV Rank [9.5% floor .. 24.5% spike ceiling]
  const ivRankPct = useMemo(() => {
    if (!Number.isFinite(atmIv) || atmIv <= 0) return 0
    return Math.min(100, Math.max(0, Math.round(((atmIv - 9.5) / 15.0) * 100)))
  }, [atmIv])

  // Exact 1:1 Theta reconciliation: compute 1-lot daily decay directly from the highlighted ATM row's call_theta & put_theta
  const reconciledCallThetaLot = useMemo(() => {
    if (atmRow && Number.isFinite(atmRow.call_theta) && atmRow.call_theta !== 0) {
      return atmRow.call_theta * lotSize
    }
    return analytics?.atm_call_theta_lot ?? 0
  }, [atmRow, lotSize, analytics?.atm_call_theta_lot])

  const reconciledPutThetaLot = useMemo(() => {
    if (atmRow && Number.isFinite(atmRow.put_theta) && atmRow.put_theta !== 0) {
      return atmRow.put_theta * lotSize
    }
    return analytics?.atm_put_theta_lot ?? 0
  }, [atmRow, lotSize, analytics?.atm_put_theta_lot])

  const buyerRegime = analytics?.buyer_regime ?? 'MODERATE IV'

  const buyerRegimeBadgeMeta = useMemo(() => {
    if (buyerRegime.startsWith('LOW IV')) {
      return { cls: 'border-[#00E5A0]/40 text-[#00E5A0]', dot: 'bg-[#00E5A0]' }
    }
    if (buyerRegime.startsWith('HIGH IV')) {
      return { cls: 'border-[#FF3B5C]/40 text-[#FF3B5C]', dot: 'bg-[#FF3B5C]' }
    }
    return { cls: 'border-[#00B4D8]/45 text-[#38BDF8]', dot: 'bg-[#00B4D8]' }
  }, [buyerRegime])

  const resolvedPrevClose =
    previousClose > 0
      ? previousClose
      : analytics?.previous_close && analytics.previous_close > 0
        ? analytics.previous_close
        : activeSpot

  const spotCardThemeCls = isPositive
    ? 'glass-panel border-[#00E5A0]/40 shadow-[inset_0_0_24px_rgba(0,229,160,0.06)]'
    : 'glass-panel border-[#FF3B5C]/40 shadow-[inset_0_0_24px_rgba(255,59,92,0.07)]'

  const spotPriceColorCls = isPositive ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'

  const dayChangeBadgeCls = isPositive
    ? 'border-[#00E5A0]/40 text-[#00E5A0] glass-badge'
    : 'border-[#FF3B5C]/40 text-[#FF3B5C] glass-badge'

  const isGreeksMode = viewMode === 'greeks'
  const greekMultiplier = greekScale === 'lot' ? lotSize : 1
  const totalCols = isGreeksMode ? 13 : 7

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
              SPOT {formatINR(activeSpot, 2)}
            </span>
            <span className="text-[#64748B]">•</span>
            <span className="text-[#38BDF8]">
              ATM {formatStrike(spotBracket.atmStrike, 0)}
            </span>
          </div>
        </div>
      </td>
    </tr>
  )

  return (
    <div className="w-full max-w-full min-w-0 space-y-4 overflow-visible">
      {/* 6-Card Trader KPI Strip */}
      <section className="overflow-visible grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3.5">
        {/* Card 1: Underlying Spot */}
        <div
          className={`overflow-visible rounded-xl border p-4 min-h-[130px] flex flex-col justify-between ${spotCardThemeCls}`}
        >
          <div className="overflow-visible flex items-center justify-between text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>{indexMeta.display_name}</span>
          </div>
          <div className="mt-2 space-y-1">
            <div className={`font-mono text-xl font-bold tabular-nums ${spotPriceColorCls}`}>
              {formatINR(activeSpot, 2)}
            </div>
            <span
              className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${dayChangeBadgeCls}`}
            >
              {isPositive ? '▲ +' : '▼ '}
              {formatStrike(spotChange, 2)} ({isPositive ? '+' : ''}
              {spotChangePct.toFixed(2)}%)
            </span>
          </div>
          <div className="mt-2 flex items-center justify-between gap-1 font-mono text-[10px] text-[#94A3B8] tabular-nums">
            <span>
              Prev:{' '}
              <strong className="font-semibold text-[#F1F5F9]/85">
                {formatINR(resolvedPrevClose, 2)}
              </strong>
            </span>
            <span>
              ATM <strong className="font-semibold text-[#38BDF8]">{formatStrike(spotBracket.atmStrike, 0)}</strong>
            </span>
          </div>
        </div>

        {/* Card 2: Put-Call Ratio */}
        <div className="glass-panel overflow-visible rounded-xl p-4 min-h-[130px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Put-Call Ratio</span>
            <span
              title={`Heuristic Rule: Total Put OI ÷ Total Call OI across active expiry. ≥ 1.10 = Bullish Put Support; 0.85–1.10 = Balanced OI Regime; ≤ 0.85 = Bearish Call Supply.${pcrFlowDivergenceNote ? ` ${pcrFlowDivergenceNote}` : ''}`}
              className="inline-flex items-center gap-0.5 rounded border border-[#1E2538]/80 px-1.5 py-0.5 font-mono text-[9px] font-medium normal-case tracking-normal text-[#94A3B8] glass-badge cursor-help"
            >
              Heuristic <Info className="h-2.5 w-2.5 text-[#38BDF8]" />
            </span>
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-[#F1F5F9] tabular-nums">
            {analytics ? analytics.pcr_oi.toFixed(3) : '—'}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span
              title={`Heuristic threshold classification based on cumulative expiry OI.${pcrFlowDivergenceNote ? ` ${pcrFlowDivergenceNote}` : ''}`}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold glass-badge ${pcrBadgeMeta.cls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${pcrBadgeMeta.dot}`} />
              {pcrSentiment}
            </span>
          </div>
        </div>

        {/* Card 3: Resistance (Max Call OI) */}
        <div className="glass-panel overflow-visible rounded-xl p-4 min-h-[130px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Resistance (Call OI)</span>
            <TrendingDown className="h-3.5 w-3.5 shrink-0 text-[#FF3B5C]" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-[#FF3B5C] tabular-nums">
            {analytics?.max_call_oi_strike
              ? formatStrike(analytics.max_call_oi_strike, 0)
              : '—'}
          </div>
          <div className="mt-2 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            Total CE OI: {analytics ? formatCompactNumber(analytics.total_call_oi) : '—'}
          </div>
        </div>

        {/* Card 4: Support (Max Put OI) */}
        <div className="glass-panel overflow-visible rounded-xl p-4 min-h-[130px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span>Support (Put OI)</span>
            <TrendingUp className="h-3.5 w-3.5 shrink-0 text-[#00E5A0]" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-[#00E5A0] tabular-nums">
            {analytics?.max_put_oi_strike
              ? formatStrike(analytics.max_put_oi_strike, 0)
              : '—'}
          </div>
          <div className="mt-2 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            Total PE OI: {analytics ? formatCompactNumber(analytics.total_put_oi) : '—'}
          </div>
        </div>

        {/* Card 5: Intraday OI Change */}
        <div className="glass-panel overflow-visible rounded-xl p-4 min-h-[130px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span className="truncate">Intraday OI Flow</span>
            <span
              title={`Heuristic Rule: Compares intraday ΔPut OI vs ΔCall OI. ΔPE > ΔCE (>0) = Fresh Put Writing; ΔCE > ΔPE (>0) = Fresh Call Writing; Both < 0 = Unwinding.${pcrFlowDivergenceNote ? ` ${pcrFlowDivergenceNote}` : ''}`}
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[#1E2538]/80 px-1.5 py-0.5 font-mono text-[9px] font-medium normal-case tracking-normal text-[#94A3B8] glass-badge cursor-help"
            >
              Heuristic <Activity className="h-2.5 w-2.5 text-[#38BDF8]" />
            </span>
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
          <div className="mt-2 flex items-center gap-1.5">
            <span
              title={
                pcrFlowDivergenceNote ||
                'Intraday net OI writing classification (distinct from cumulative standing PCR).'
              }
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold glass-badge ${oiSignalBadgeMeta.cls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${oiSignalBadgeMeta.dot}`} />
              {oiBuildupSignal}
            </span>
            {pcrFlowDivergenceNote && (
              <span
                title={pcrFlowDivergenceNote}
                className="rounded-full border border-amber-500/40 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-amber-300 glass-badge cursor-help"
              >
                vs PCR
              </span>
            )}
          </div>
        </div>

        {/* Card 6: Buyer Theta & ATM IV (Exact 1:1 reconciliation with ATM Strike row) */}
        <div className="glass-panel overflow-visible rounded-xl p-4 min-h-[130px] flex flex-col justify-between">
          <div className="overflow-visible flex items-center justify-between gap-1 text-[11px] leading-snug font-semibold uppercase tracking-wider text-[#94A3B8]">
            <span className="truncate">ATM Theta &amp; IV</span>
            <span
              title={`Heuristic IV Regime: < 14% = Low IV (Cheap Premiums); 14%–20% = Moderate IV; > 20% = High IV (Crush Risk). 1-Lot Decay equals ATM ${formatStrike(spotBracket.atmStrike, 0)} Θ × ${lotSize} units.`}
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[#1E2538]/80 px-1.5 py-0.5 font-mono text-[9px] font-medium normal-case tracking-normal text-[#94A3B8] glass-badge cursor-help"
            >
              Heuristic <Clock className="h-2.5 w-2.5 text-[#00B4D8]" />
            </span>
          </div>
          <div className="mt-1.5 space-y-1 font-mono tabular-nums">
            <div className="flex items-baseline justify-between gap-1.5">
              <span className="text-base font-bold text-[#F1F5F9]">
                IV {analytics ? `${atmIv.toFixed(2)}%` : '—'}
              </span>
              <span
                title="52-week calibrated Index Implied Volatility Rank (0% = annual low, 100% = spike high)"
                className="rounded-full border border-[#1E2538]/80 px-2 py-0.5 text-[9px] font-semibold text-[#38BDF8] whitespace-nowrap glass-badge"
              >
                IV Rank: {analytics ? `${ivRankPct}%` : '—'}
              </span>
            </div>
            <div className="text-[10px] text-[#94A3B8] leading-tight">
              <span className="block text-[9px] uppercase tracking-wider text-[#64748B]">
                1-Lot ({lotSize}u) ATM {formatStrike(spotBracket.atmStrike, 0)} Decay
              </span>
              <span className="whitespace-nowrap font-semibold text-[#FF3B5C]">
                CE {analytics ? formatINR(reconciledCallThetaLot, 0) : '—'}
              </span>
              <span className="mx-1 text-[#64748B]">|</span>
              <span className="whitespace-nowrap font-semibold text-[#FF3B5C]">
                PE {analytics ? formatINR(reconciledPutThetaLot, 0) : '—'}
              </span>
            </div>
          </div>
          <div className="mt-1.5">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold glass-badge ${buyerRegimeBadgeMeta.cls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${buyerRegimeBadgeMeta.dot}`} />
              {buyerRegime}
            </span>
          </div>
        </div>
      </section>

      {/* Compact Single-Row Market Breadth & Intraday Range Bar */}
      <section className="glass-panel rounded-xl px-4 py-3">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center font-mono text-xs tabular-nums">
          {/* Segment 1 (4 cols): Intraday Day Range Slider (Day Low ──●── Day High) */}
          <div className="lg:col-span-4 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-[#94A3B8]">
              <span>
                Day Low{' '}
                <strong className="text-[#F1F5F9]">
                  {formatINR(breadthStats.dayLow, 2)}
                </strong>
              </span>
              <span className="text-[10px] uppercase tracking-wider text-[#64748B]">
                Intraday Range
              </span>
              <span>
                Day High{' '}
                <strong className="text-[#F1F5F9]">
                  {formatINR(breadthStats.dayHigh, 2)}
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
                title={`Spot ${formatINR(activeSpot, 2)} (${breadthStats.rangePct.toFixed(0)}% of Day Range)`}
              />
            </div>
          </div>

          {/* Segment 2 (5 cols): Total Call vs Put OI Tug-of-War Bar (Neutral non-directional sky vs indigo) */}
          <div className="lg:col-span-5 space-y-1.5 lg:border-x lg:border-[#1E2538] lg:px-4">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-sky-300 font-semibold">
                Call OI {breadthStats.callSharePct.toFixed(0)}% (
                {analytics ? formatCompactNumber(breadthStats.totalCe) : '—'})
              </span>
              <span className="text-indigo-300 font-semibold">
                Put OI {breadthStats.putSharePct.toFixed(0)}% (
                {analytics ? formatCompactNumber(breadthStats.totalPe) : '—'})
              </span>
            </div>
            <div className="flex h-2 w-full overflow-hidden rounded-full bg-[#090B10] border border-[#1E2538]">
              <div
                className="h-full bg-sky-500/80"
                style={{ width: `${breadthStats.callSharePct}%` }}
              />
              <div
                className="h-full bg-indigo-500/80"
                style={{ width: `${breadthStats.putSharePct}%` }}
              />
            </div>
          </div>

          {/* Segment 3 (3 cols): ATM Straddle Combined Premium & Max Pain Reference */}
          <div className="lg:col-span-3 flex flex-wrap items-center justify-between lg:justify-end gap-2">
            <div className="rounded-lg border border-[#1E2538] bg-[#171D2B] px-2.5 py-1.5">
              <div className="text-[10px] uppercase tracking-wider text-[#94A3B8]">
                ATM Straddle ({formatStrike(spotBracket.atmStrike, 0)})
              </div>
              <div className="mt-0.5 text-xs font-bold text-[#F1F5F9]">
                {breadthStats.straddleUnit > 0
                  ? `${formatINR(breadthStats.straddleUnit)} (${formatCompactINR(breadthStats.straddleLotInr)}/lot)`
                  : '—'}
              </div>
            </div>
            <div className="rounded-lg border border-[#A855F7]/40 bg-[#A855F7]/12 px-2.5 py-1.5">
              <div className="text-[10px] uppercase tracking-wider text-[#C084FC]">Max Pain</div>
              <div className="mt-0.5 text-xs font-bold text-[#F1F5F9]">
                {breadthStats.maxPainStrike !== null
                  ? formatStrike(breadthStats.maxPainStrike, 0)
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

      {/* Clean Angel One / Groww Style Option Chain Matrix (Zero Right-Edge Clipping) */}
      <section className="glass-panel w-full max-w-full min-w-0 rounded-xl p-3.5 sm:p-4 space-y-3">
        {/* Sleek Responsive Toolbar */}
        <div className="glass-subpanel flex flex-wrap items-center justify-between gap-2.5 rounded-lg px-3 py-2 text-[11px] font-mono text-[#94A3B8] tabular-nums">
          {/* Left: Contextual Legend (OI Depth in Standard Mode; Black-76 Scale Units in Greeks Mode) */}
          {!isGreeksMode ? (
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="flex items-center gap-1.5 text-sky-300 font-medium">
                <span className="inline-block h-2.5 w-2.5 rounded-xs bg-sky-500/25 border border-sky-400/70" />
                Call OI Depth
              </span>
              <span className="text-[#64748B]">·</span>
              <span className="flex items-center gap-1.5 text-indigo-300 font-medium">
                <span className="inline-block h-2.5 w-2.5 rounded-xs bg-indigo-500/25 border border-indigo-400/70" />
                Put OI Depth
              </span>
              {isPlaybackSnapshot ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/35 px-2 py-0.5 text-[10px] font-semibold text-amber-200/90 glass-badge">
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  Playback Snapshot — Dec 2026
                </span>
              ) : (
                analytics?.data_source && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#00E5A0]/35 bg-[#00E5A0]/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#00E5A0]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[#00E5A0]" />
                    {analytics.data_source}
                  </span>
                )
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-[10px] text-[#94A3B8]">
              <span className="font-semibold text-[#38BDF8]">Black-76 Forward Greeks</span>
              <span className="text-[#64748B]">·</span>
              <span>
                Showing{' '}
                <strong className="text-[#F1F5F9]">
                  {greekScale === 'lot' ? `1 Lot (×${lotSize} units)` : 'Per 1 Unit'}
                </strong>
              </span>
              {isPlaybackSnapshot ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/35 px-2 py-0.5 text-[10px] font-semibold text-amber-200/90 glass-badge">
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  Playback Snapshot — Dec 2026
                </span>
              ) : (
                analytics?.data_source && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#00E5A0]/35 bg-[#00E5A0]/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#00E5A0]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[#00E5A0]" />
                    {analytics.data_source}
                  </span>
                )
              )}
            </div>
          )}

          {/* Right: Per Unit | Per Lot Toggle (in Greeks mode) + Live Chart Toggle + Standard | Greeks */}
          <div className="flex flex-wrap items-center gap-2 ml-auto">
            {isGreeksMode && (
              <div className="flex items-center rounded-md border border-[#1E2538] bg-[#090B10] p-0.5">
                <button
                  type="button"
                  onClick={() => setGreekScale('unit')}
                  className={`rounded px-2.5 py-1 text-[10px] font-semibold cursor-pointer ${
                    greekScale === 'unit'
                      ? 'bg-[#1E2538] text-[#F1F5F9]'
                      : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                  }`}
                >
                  Per Unit
                </button>
                <button
                  type="button"
                  onClick={() => setGreekScale('lot')}
                  className={`rounded px-2.5 py-1 text-[10px] font-semibold cursor-pointer ${
                    greekScale === 'lot'
                      ? 'bg-[#00B4D8]/25 text-[#38BDF8]'
                      : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                  }`}
                >
                  Per Lot (×{lotSize})
                </button>
              </div>
            )}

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
              <span>{marketStatus === 'OPEN' ? 'Live Chart' : 'Index Chart (Last Close)'}</span>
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

        {/* Symmetric Option Chain Table — Constrained w-full max-w-full overflow-x-auto */}
        <div className="max-h-[640px] w-full max-w-full overflow-y-auto overflow-x-auto rounded-lg border border-[#1E2538]/70 bg-[#070A12]/80">
          <table className="w-full min-w-[920px] table-fixed border-collapse font-mono text-xs tabular-nums">
            {isGreeksMode ? (
              <colgroup>
                {/* 13 balanced columns summing to 100.0%: ν | Θ | Γ | Δ | IV | CALL LTP | STRIKE | PUT LTP | IV | Δ | Γ | Θ | ν */}
                <col className="w-[7.2%]" />
                <col className="w-[7.6%]" />
                <col className="w-[7.5%]" />
                <col className="w-[6.9%]" />
                <col className="w-[6.3%]" />
                <col className="w-[9.5%]" />
                <col className="w-[10.0%]" />
                <col className="w-[9.5%]" />
                <col className="w-[6.3%]" />
                <col className="w-[6.9%]" />
                <col className="w-[7.5%]" />
                <col className="w-[7.6%]" />
                <col className="w-[7.2%]" />
              </colgroup>
            ) : (
              <colgroup>
                {/* 7 balanced columns summing to 100.0%: OI | VOL | CALL LTP | STRIKE | PUT LTP | VOL | OI */}
                <col className="w-[15%]" />
                <col className="w-[13%]" />
                <col className="w-[15%]" />
                <col className="w-[14%]" />
                <col className="w-[15%]" />
                <col className="w-[13%]" />
                <col className="w-[15%]" />
              </colgroup>
            )}

            <thead className="sticky top-0 z-20 bg-[#171D2B] text-[10px] uppercase tracking-wider text-[#94A3B8] border-b border-[#1E2538]">
              {isGreeksMode ? (
                <tr>
                  {/* CALL SIDE (Right-Aligned toward STRIKE): ν VEGA | Θ THETA | Γ GAMMA | Δ DELTA | IV | CALL LTP */}
                  <th className="align-middle py-2.5 pl-1.5 pr-2 text-right">
                    <div className="flex flex-col items-end justify-center leading-tight">
                      <span className="text-[10px] font-bold normal-case text-[#C084FC]">ν VEGA</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">(₹/1% IV)</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 px-2 text-right">
                    <div className="flex flex-col items-end justify-center leading-tight">
                      <span className="text-[10px] font-bold text-[#FF3B5C]">Θ THETA</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">(₹/day)</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 px-2 text-right">
                    <div className="flex flex-col items-end justify-center leading-tight">
                      <span className="text-[10px] font-bold text-[#38BDF8]">Γ GAMMA</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">(Δ/pt)</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 px-2 text-right">
                    <div className="flex flex-col items-end justify-center leading-tight">
                      <span className="text-[10px] font-bold text-[#00E5A0]">Δ DELTA</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">
                        ({greekScale === 'lot' ? `×${lotSize}` : 'unit'})
                      </span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 px-1.5 text-right">
                    <div className="flex flex-col items-end justify-center leading-tight">
                      <span>IV</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">(ann %)</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 pl-1.5 pr-2.5 text-right text-[#F1F5F9]">CALL LTP</th>

                  {/* CENTER STRIKE SPINE */}
                  <th className="align-middle py-2.5 px-1.5 bg-[#090B10] text-center text-[#F1F5F9] border-x border-[#1E2538]">
                    STRIKE
                  </th>

                  {/* PUT SIDE (Left-Aligned mirroring CALL SIDE): PUT LTP | IV | Δ DELTA | Γ GAMMA | Θ THETA | ν VEGA */}
                  <th className="align-middle py-2.5 pl-2.5 pr-1.5 text-left text-[#F1F5F9]">PUT LTP</th>
                  <th className="align-middle py-2.5 px-1.5 text-left">
                    <div className="flex flex-col items-start justify-center leading-tight">
                      <span>IV</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">(ann %)</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 px-2 text-left">
                    <div className="flex flex-col items-start justify-center leading-tight">
                      <span className="text-[10px] font-bold text-[#FF3B5C]">Δ DELTA</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">
                        ({greekScale === 'lot' ? `×${lotSize}` : 'unit'})
                      </span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 px-2 text-left">
                    <div className="flex flex-col items-start justify-center leading-tight">
                      <span className="text-[10px] font-bold text-[#38BDF8]">Γ GAMMA</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">(Δ/pt)</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 px-2 text-left">
                    <div className="flex flex-col items-start justify-center leading-tight">
                      <span className="text-[10px] font-bold text-[#FF3B5C]">Θ THETA</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">(₹/day)</span>
                    </div>
                  </th>
                  <th className="align-middle py-2.5 pl-2 pr-2.5 text-left">
                    <div className="flex flex-col items-start justify-center leading-tight">
                      <span className="text-[10px] font-bold normal-case text-[#C084FC]">ν VEGA</span>
                      <span className="text-[8.5px] normal-case text-[#64748B]">(₹/1% IV)</span>
                    </div>
                  </th>
                </tr>
              ) : (
                <tr>
                  {/* CALL SIDE (Right-Aligned toward STRIKE): OI (Chg %) | VOLUME | CALL LTP */}
                  <th className="align-middle py-2.5 pl-2.5 pr-3 text-right text-sky-300">CALL OI (Chg %)</th>
                  <th className="align-middle py-2.5 px-3 text-right">VOLUME</th>
                  <th className="align-middle py-2.5 px-3 text-right text-[#F1F5F9]">CALL LTP</th>

                  {/* CENTER STRIKE SPINE */}
                  <th className="align-middle py-2.5 px-2 bg-[#090B10] text-center text-[#F1F5F9] border-x border-[#1E2538]">
                    STRIKE
                  </th>

                  {/* PUT SIDE (Left-Aligned mirroring CALL SIDE): PUT LTP | VOLUME | OI (Chg %) */}
                  <th className="align-middle py-2.5 px-3 text-left text-[#F1F5F9]">PUT LTP</th>
                  <th className="align-middle py-2.5 px-3 text-left">VOLUME</th>
                  <th className="align-middle py-2.5 pl-3 pr-2.5 text-left text-indigo-300">PUT OI (Chg %)</th>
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

                const callBg = callIsItm ? 'bg-[#38BDF8]/[0.055]' : 'bg-transparent'
                const putBg = putIsItm ? 'bg-[#38BDF8]/[0.055]' : 'bg-transparent'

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

                const callActive = row.call_iv > 0 || row.call_ltp > 0
                const putActive = row.put_iv > 0 || row.put_ltp > 0
                const callFlash = tickFlashes[`${strikeVal}:CE`]
                const putFlash = tickFlashes[`${strikeVal}:PE`]
                const callLtpFlashCls =
                  callFlash === 'up'
                    ? 'text-[#00E5A0]'
                    : callFlash === 'down'
                      ? 'text-[#FF3B5C]'
                      : row.call_ltp > 0
                        ? 'text-[#F1F5F9]'
                        : 'text-[#64748B]'
                const putLtpFlashCls =
                  putFlash === 'up'
                    ? 'text-[#00E5A0]'
                    : putFlash === 'down'
                      ? 'text-[#FF3B5C]'
                      : row.put_ltp > 0
                        ? 'text-[#F1F5F9]'
                        : 'text-[#64748B]'

                return (
                  <Fragment key={row.strike_price}>
                    {isGreeksMode ? (
                      <tr className="group hover:bg-[#00B4D8]/5 transition-colors text-[11px]">
                        {/* CALL SIDE (Right-Aligned): ν VEGA | Θ THETA | Γ GAMMA | Δ DELTA | IV | CALL LTP */}
                        <td className={`align-middle py-2 pl-1.5 pr-2 text-right tabular-nums text-[#94A3B8] ${callBg}`}>
                          {formatScaledGreek(row.call_vega, row.call_iv > 0, greekMultiplier, greekScale === 'lot' ? 0 : 2)}
                        </td>
                        <td className={`align-middle py-2 px-2 text-right tabular-nums text-[#FF3B5C]/90 ${callBg}`}>
                          {formatScaledGreek(row.call_theta, row.call_iv > 0, greekMultiplier, greekScale === 'lot' ? 0 : 2)}
                        </td>
                        <td className={`align-middle py-2 px-2 text-right tabular-nums text-[#38BDF8] ${callBg}`}>
                          {formatScaledGreek(row.call_gamma, row.call_iv > 0, greekMultiplier, 4)}
                        </td>
                        <td className={`align-middle py-2 px-2 text-right tabular-nums text-[#F1F5F9] ${callBg}`}>
                          {formatScaledGreek(row.call_delta, callActive, greekMultiplier, 2)}
                        </td>
                        <td className={`align-middle py-2 px-1.5 text-right tabular-nums text-[#94A3B8] ${callBg}`}>
                          {row.call_iv > 0 ? `${(row.call_iv * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className={`relative align-middle py-2 pl-1.5 pr-2.5 text-right tabular-nums ${callBg}`}>
                          {onQuickTrade && row.call_ltp > 0 && (
                            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute left-1 top-1/2 -translate-y-1/2 z-20 flex items-center gap-0.5 rounded bg-[#090B10]/95 p-0.5 border border-[#1E2538] shadow-md">
                              <button
                                type="button"
                                title={`Buy 1 Lot (${lotSize}) ${formatStrike(strikeVal, 0)} CE @ ${formatINR(row.call_ltp, 2)}`}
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
                                title={`Sell 1 Lot (${lotSize}) ${formatStrike(strikeVal, 0)} CE @ ${formatINR(row.call_ltp, 2)}`}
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
                              className={`font-semibold transition-colors duration-200 ${callLtpFlashCls}`}
                            >
                              {row.call_ltp > 0 ? formatINR(row.call_ltp, 2) : '—'}
                            </span>
                            {row.call_ltp > 0 && (
                              <span
                                className={`mt-0.5 text-[9.5px] font-medium ${pctTextCls(callLtpChgPct)}`}
                              >
                                {formatLtpPctSubline(row.call_ltp, callLtpChgPct)}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* CENTER STRIKE SPINE */}
                        <td
                          className={`align-middle py-2 px-1.5 text-center font-bold tabular-nums border-x border-[#1E2538] ${
                            isAtmStrike
                              ? 'bg-[#00B4D8]/22 text-[#38BDF8] ring-1 ring-inset ring-[#00B4D8]'
                              : 'bg-[#171D2B] text-[#F1F5F9]'
                          }`}
                        >
                          {formatStrike(strikeVal, 0)}
                        </td>

                        {/* PUT SIDE (Left-Aligned): PUT LTP | IV | Δ DELTA | Γ GAMMA | Θ THETA | ν VEGA */}
                        <td className={`relative align-middle py-2 pl-2.5 pr-1.5 text-left tabular-nums ${putBg}`}>
                          <div className="flex flex-col items-start justify-center leading-tight">
                            <span
                              className={`font-semibold transition-colors duration-200 ${putLtpFlashCls}`}
                            >
                              {row.put_ltp > 0 ? formatINR(row.put_ltp, 2) : '—'}
                            </span>
                            {row.put_ltp > 0 && (
                              <span
                                className={`mt-0.5 text-[9.5px] font-medium ${pctTextCls(putLtpChgPct)}`}
                              >
                                {formatLtpPctSubline(row.put_ltp, putLtpChgPct)}
                              </span>
                            )}
                          </div>
                          {onQuickTrade && row.put_ltp > 0 && (
                            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute right-1 top-1/2 -translate-y-1/2 z-20 flex items-center gap-0.5 rounded bg-[#090B10]/95 p-0.5 border border-[#1E2538] shadow-md">
                              <button
                                type="button"
                                title={`Buy 1 Lot (${lotSize}) ${formatStrike(strikeVal, 0)} PE @ ${formatINR(row.put_ltp, 2)}`}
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
                                title={`Sell 1 Lot (${lotSize}) ${formatStrike(strikeVal, 0)} PE @ ${formatINR(row.put_ltp, 2)}`}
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
                        <td className={`align-middle py-2 px-1.5 text-left tabular-nums text-[#94A3B8] ${putBg}`}>
                          {row.put_iv > 0 ? `${(row.put_iv * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className={`align-middle py-2 px-2 text-left tabular-nums text-[#F1F5F9] ${putBg}`}>
                          {formatScaledGreek(row.put_delta, putActive, greekMultiplier, 2)}
                        </td>
                        <td className={`align-middle py-2 px-2 text-left tabular-nums text-[#38BDF8] ${putBg}`}>
                          {formatScaledGreek(row.put_gamma, row.put_iv > 0, greekMultiplier, 4)}
                        </td>
                        <td className={`align-middle py-2 px-2 text-left tabular-nums text-[#FF3B5C]/90 ${putBg}`}>
                          {formatScaledGreek(row.put_theta, row.put_iv > 0, greekMultiplier, greekScale === 'lot' ? 0 : 2)}
                        </td>
                        <td className={`align-middle py-2 pl-2 pr-2.5 text-left tabular-nums text-[#94A3B8] ${putBg}`}>
                          {formatScaledGreek(row.put_vega, row.put_iv > 0, greekMultiplier, greekScale === 'lot' ? 0 : 2)}
                        </td>
                      </tr>
                    ) : (
                      <tr className="group hover:bg-[#00B4D8]/5 transition-colors">
                        {/* CALL OI (Chg %) — Neutral non-directional sky depth bar; Green/Red strictly on % change */}
                        <td className={`relative overflow-hidden align-middle py-2.5 pl-2.5 pr-3 text-right tabular-nums ${callBg}`}>
                          <div
                            className="pointer-events-none absolute inset-y-1 right-0 rounded-l bg-sky-500/15"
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
                        <td className={`align-middle py-2.5 px-3 text-right tabular-nums text-[#94A3B8] ${callBg}`}>
                          {callVol > 0 ? formatCompactNumber(callVol) : '—'}
                        </td>

                        {/* CALL LTP + Intraday % Gain/Loss + Hover B/S Quick-Trade — Right-Aligned */}
                        <td className={`relative align-middle py-2.5 px-3 text-right tabular-nums ${callBg}`}>
                          {onQuickTrade && row.call_ltp > 0 && (
                            <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute left-1.5 top-1/2 -translate-y-1/2 z-20 flex items-center gap-1 rounded bg-[#090B10]/95 p-0.5 border border-[#1E2538] shadow-md">
                              <button
                                type="button"
                                title={`Buy 1 Lot (${lotSize}) ${formatStrike(strikeVal, 0)} CE @ ${formatINR(row.call_ltp, 2)}`}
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
                                title={`Sell 1 Lot (${lotSize}) ${formatStrike(strikeVal, 0)} CE @ ${formatINR(row.call_ltp, 2)}`}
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
                              className={`font-semibold transition-colors duration-200 ${callLtpFlashCls}`}
                            >
                              {row.call_ltp > 0 ? formatINR(row.call_ltp, 2) : '—'}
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
                          {formatStrike(strikeVal, 0)}
                        </td>

                        {/* PUT LTP + Intraday % Gain/Loss + Hover B/S Quick-Trade — Left-Aligned */}
                        <td className={`relative align-middle py-2.5 px-3 text-left tabular-nums ${putBg}`}>
                          <div className="flex flex-col items-start justify-center leading-tight">
                            <span
                              className={`font-semibold transition-colors duration-200 ${putLtpFlashCls}`}
                            >
                              {row.put_ltp > 0 ? formatINR(row.put_ltp, 2) : '—'}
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
                                title={`Buy 1 Lot (${lotSize}) ${formatStrike(strikeVal, 0)} PE @ ${formatINR(row.put_ltp, 2)}`}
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
                                title={`Sell 1 Lot (${lotSize}) ${formatStrike(strikeVal, 0)} PE @ ${formatINR(row.put_ltp, 2)}`}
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
                        <td className={`align-middle py-2.5 px-3 text-left tabular-nums text-[#94A3B8] ${putBg}`}>
                          {putVol > 0 ? formatCompactNumber(putVol) : '—'}
                        </td>

                        {/* PUT OI (Chg %) — Neutral non-directional indigo depth bar; Green/Red strictly on % change */}
                        <td className={`relative overflow-hidden align-middle py-2.5 pl-3 pr-2.5 text-left tabular-nums ${putBg}`}>
                          <div
                            className="pointer-events-none absolute inset-y-1 left-0 rounded-r bg-indigo-500/18"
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
