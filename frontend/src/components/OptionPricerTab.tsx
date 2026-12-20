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
  buildCleanSpotAxis,
  computeTightPayoffYDomain,
  formatAxisINR,
  formatCompactINR,
  formatINR,
  formatStrike,
  type GreeksPricingResponse,
  type IndexMetadata,
  type IndexSymbol,
  type OptionType,
  type PricingModelMode,
  type StrikeOIBreakdown,
} from '../api/client'
import { DeltaPsiReferenceMarker } from './DeltaPsiLogo'

export interface PricerFormState {
  spot: number
  strike: number
  days_to_expiry: number
  volatility: number
  risk_free_rate: number
  dividend_yield: number
  pricing_model: PricingModelMode
  option_type: OptionType
  market_price: string
}

interface OptionPricerTabProps {
  symbol: IndexSymbol
  indexMeta: IndexMetadata
  form: PricerFormState
  atmIvDecimal: number
  strikesOi: StrikeOIBreakdown[]
  hasWhatIfOverrides: boolean
  onResetToLiveMarket: () => void
  onChange: (
    patch: Partial<PricerFormState>,
    opts?: { manualSpotLock?: boolean; manualDteLock?: boolean; manualVolEdit?: boolean },
  ) => void
  spotLocked: boolean
  onToggleSpotLock: () => void
  greeks: GreeksPricingResponse | null
  loading: boolean
  marketStatus?: 'OPEN' | 'CLOSED'
}

const IV_SOLVER_MIN = 0.01
const IV_SOLVER_MAX = 5.0

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI)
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

/**
 * Standard 1973 Black-Scholes European option price (strictly q = 0).
 */
export function blackScholesTheoreticalPrice(
  s: number,
  k: number,
  tYears: number,
  r: number,
  sigma: number,
  optionType: OptionType,
): number {
  if (tYears <= 0) {
    return optionType === 'CE' ? Math.max(s - k, 0) : Math.max(k - s, 0)
  }
  const dfR = Math.exp(-r * tYears)
  if (sigma <= 0) {
    return optionType === 'CE' ? Math.max(s - k * dfR, 0) : Math.max(k * dfR - s, 0)
  }
  const sqrtT = Math.sqrt(tYears)
  const d1 = (Math.log(s / k) + (r + 0.5 * sigma * sigma) * tYears) / (sigma * sqrtT)
  const d2 = d1 - sigma * sqrtT
  if (optionType === 'CE') {
    return s * normCdf(d1) - k * dfR * normCdf(d2)
  }
  return k * dfR * normCdf(-d2) - s * normCdf(-d1)
}

/**
 * Merton (1973) continuous dividend yield European option price (q >= 0).
 */
export function mertonBsmTheoreticalPrice(
  s: number,
  k: number,
  tYears: number,
  r: number,
  q: number,
  sigma: number,
  optionType: OptionType,
): number {
  if (tYears <= 0) {
    return optionType === 'CE' ? Math.max(s - k, 0) : Math.max(k - s, 0)
  }
  const dfR = Math.exp(-r * tYears)
  const dfQ = Math.exp(-q * tYears)
  if (sigma <= 0) {
    return optionType === 'CE'
      ? Math.max(s * dfQ - k * dfR, 0)
      : Math.max(k * dfR - s * dfQ, 0)
  }
  const sqrtT = Math.sqrt(tYears)
  const d1 = (Math.log(s / k) + (r - q + 0.5 * sigma * sigma) * tYears) / (sigma * sqrtT)
  const d2 = d1 - sigma * sqrtT
  if (optionType === 'CE') {
    return s * dfQ * normCdf(d1) - k * dfR * normCdf(d2)
  }
  return k * dfR * normCdf(-d2) - s * dfQ * normCdf(-d1)
}

export function solveImpliedVolBounded(
  targetPrice: number,
  evalFn: (vol: number) => number,
  minVol: number = IV_SOLVER_MIN,
  maxVol: number = IV_SOLVER_MAX,
): number | null {
  if (!Number.isFinite(targetPrice) || targetPrice <= 0) return null
  let lo = minVol
  let hi = maxVol
  const fLo = evalFn(lo) - targetPrice
  if (Math.abs(fLo) <= 1e-8) return lo
  if (fLo > 0) return null
  const fHi = evalFn(hi) - targetPrice
  if (Math.abs(fHi) <= 1e-8) return hi
  if (fHi < 0) return null

  for (let i = 0; i < 64; i++) {
    const mid = 0.5 * (lo + hi)
    const diff = evalFn(mid) - targetPrice
    if (Math.abs(diff) <= 1e-9 || hi - lo <= 1e-9) {
      return mid
    }
    if (diff < 0) {
      lo = mid
    } else {
      hi = mid
    }
  }
  return 0.5 * (lo + hi)
}

function computeInstantGreeks(params: {
  spot: number
  strike: number
  tYears: number
  riskFreeRate: number
  dividendYield: number
  volatility: number
  marketPrice?: number
  pricingModel: PricingModelMode
  optionType: OptionType
}): GreeksPricingResponse {
  const {
    spot,
    strike,
    tYears,
    riskFreeRate,
    dividendYield,
    volatility,
    marketPrice,
    pricingModel,
    optionType,
  } = params

  if (spot <= 0 || strike <= 0) {
    return {
      price: 0,
      delta: 0,
      gamma: 0,
      theta: 0,
      vega: 0,
      rho: 0,
      implied_volatility: volatility,
    }
  }

  const effT = Math.max(tYears, 1e-6)
  const isMerton = pricingModel === 'merton_bsm'
  const q = isMerton ? Math.max(dividendYield, 0) : 0.0
  const dfR = Math.exp(-riskFreeRate * effT)
  const dfQ = isMerton ? Math.exp(-q * effT) : 1.0
  const pvSpot = spot * dfQ
  const pvK = strike * dfR
  const discLower = optionType === 'CE' ? Math.max(pvSpot - pvK, 0) : Math.max(pvK - pvSpot, 0)

  let sigma = volatility
  let solvedIv = volatility
  if (marketPrice !== undefined && marketPrice > 0) {
    if (marketPrice <= discLower + 1e-4) {
      solvedIv = 0
      sigma = 0
    } else {
      const solved = solveImpliedVolBounded(
        marketPrice,
        (v) =>
          isMerton
            ? mertonBsmTheoreticalPrice(spot, strike, effT, riskFreeRate, q, v, optionType)
            : blackScholesTheoreticalPrice(spot, strike, effT, riskFreeRate, v, optionType),
        IV_SOLVER_MIN,
        IV_SOLVER_MAX,
      )
      solvedIv = solved ?? 0
      sigma = solvedIv
    }
  }

  if (sigma <= 0) {
    if (optionType === 'CE' && pvSpot > pvK) {
      return {
        price: pvSpot - pvK,
        delta: dfQ,
        gamma: 0,
        theta: (q * pvSpot - riskFreeRate * pvK) / 365,
        vega: 0,
        rho: (effT * pvK) / 100,
        implied_volatility: solvedIv,
      }
    }
    if (optionType === 'PE' && pvSpot < pvK) {
      return {
        price: pvK - pvSpot,
        delta: -dfQ,
        gamma: 0,
        theta: (riskFreeRate * pvK - q * pvSpot) / 365,
        vega: 0,
        rho: (-effT * pvK) / 100,
        implied_volatility: solvedIv,
      }
    }
    return {
      price: 0,
      delta: 0,
      gamma: 0,
      theta: 0,
      vega: 0,
      rho: 0,
      implied_volatility: solvedIv,
    }
  }

  const sqrtT = Math.sqrt(effT)
  const d1 = isMerton
    ? (Math.log(spot / strike) + (riskFreeRate - q + 0.5 * sigma * sigma) * effT) / (sigma * sqrtT)
    : (Math.log(spot / strike) + (riskFreeRate + 0.5 * sigma * sigma) * effT) / (sigma * sqrtT)
  const d2 = d1 - sigma * sqrtT
  const pdfD1 = normPdf(d1)
  const gamma = (dfQ * pdfD1) / (spot * sigma * sqrtT)
  const vega = (pvSpot * pdfD1 * sqrtT) / 100

  if (optionType === 'CE') {
    const cdfD1 = normCdf(d1)
    const cdfD2 = normCdf(d2)
    return {
      price: isMerton ? spot * dfQ * cdfD1 - pvK * cdfD2 : spot * cdfD1 - pvK * cdfD2,
      delta: isMerton ? dfQ * cdfD1 : cdfD1,
      gamma,
      theta:
        (-(pvSpot * pdfD1 * sigma) / (2 * sqrtT) -
          riskFreeRate * pvK * cdfD2 +
          (isMerton ? q * pvSpot * cdfD1 : 0)) /
        365,
      vega,
      rho: (effT * pvK * cdfD2) / 100,
      implied_volatility: solvedIv,
    }
  }

  const cdfNegD1 = normCdf(-d1)
  const cdfNegD2 = normCdf(-d2)
  return {
    price: isMerton ? pvK * cdfNegD2 - spot * dfQ * cdfNegD1 : pvK * cdfNegD2 - spot * cdfNegD1,
    delta: isMerton ? -dfQ * cdfNegD1 : -cdfNegD1,
    gamma,
    theta:
      (-(pvSpot * pdfD1 * sigma) / (2 * sqrtT) +
        riskFreeRate * pvK * cdfNegD2 -
        (isMerton ? q * pvSpot * cdfNegD1 : 0)) /
      365,
    vega,
    rho: (-effT * pvK * cdfNegD2) / 100,
    implied_volatility: solvedIv,
  }
}

export function OptionPricerTab({
  symbol,
  indexMeta,
  form,
  atmIvDecimal: _atmIvDecimal,
  strikesOi,
  hasWhatIfOverrides,
  onResetToLiveMarket,
  onChange,
  spotLocked,
  onToggleSpotLock,
  greeks,
  loading,
  marketStatus = 'CLOSED',
}: OptionPricerTabProps) {
  const step = indexMeta.strike_step
  const lotSize = indexMeta.lot_size
  const chartSpan = indexMeta.chart_window

  const isMerton = form.pricing_model === 'merton_bsm'
  const activeDividendYield = isMerton ? Math.max(form.dividend_yield, 0) : 0.0

  // Enforce strict T = max(days_to_expiry / 365.0, 1e-6) across pricing, Greeks, and payoff curves
  const tYears = Math.max(form.days_to_expiry / 365.0, 1e-6)
  const modelImpliedCarryForward =
    form.spot * Math.exp((form.risk_free_rate - activeDividendYield) * tYears)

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

  // 0ms synchronous Standard Black-Scholes (q=0) / Merton BSM (q>0) pricing & Greeks
  const instantGreeks = useMemo(
    () =>
      computeInstantGreeks({
        spot: form.spot,
        strike: form.strike,
        tYears,
        riskFreeRate: form.risk_free_rate,
        dividendYield: activeDividendYield,
        volatility: form.volatility,
        marketPrice: customMktLtp > 0 ? customMktLtp : undefined,
        pricingModel: form.pricing_model,
        optionType: form.option_type,
      }),
    [
      form.spot,
      form.strike,
      tYears,
      form.risk_free_rate,
      activeDividendYield,
      form.volatility,
      customMktLtp,
      form.pricing_model,
      form.option_type,
    ],
  )

  const activeGreeks = greeks ?? instantGreeks
  const roundedModelPrice = Number(activeGreeks.price.toFixed(2))
  const effectiveSigma =
    customMktLtp > 0 && activeGreeks.implied_volatility > 0
      ? activeGreeks.implied_volatility
      : form.volatility
  const costBasis = customMktLtp > 0 ? customMktLtp : roundedModelPrice

  // Market LTP vs. Model Fair Value Valuation Diff (diff = market_ltp - model_value)
  const valuationDiff =
    liveChainLtp > 0 ? Number((liveChainLtp - roundedModelPrice).toFixed(2)) : null

  // ±1σ Expected Move Range dynamically bound to active pricer Volatility (σ) & Days to Expiry: Spot * active_sigma * sqrt(T)
  const expectedMovePts = form.spot * Math.max(effectiveSigma, 0.01) * Math.sqrt(tYears)
  const lower1Sigma = Number((form.spot - expectedMovePts).toFixed(2))
  const upper1Sigma = Number((form.spot + expectedMovePts).toFixed(2))

  const spotAxis = useMemo(() => {
    const center = form.spot > 0 ? form.spot : indexMeta.fallback_spot
    return buildCleanSpotAxis(center, chartSpan)
  }, [form.spot, indexMeta.fallback_spot, chartSpan])

  const payoffSeries = useMemo(() => {
    const { minX, maxX } = spotAxis
    const gridStep = Math.max(10, Math.round((maxX - minX) / 96))
    const rawSpots = new Set<number>([minX, maxX, Number(form.spot.toFixed(2)), form.strike])
    for (let s = minX; s <= maxX; s += gridStep) {
      rawSpots.add(s)
    }
    const sortedSpots = Array.from(rawSpots)
      .filter((s) => s >= minX && s <= maxX)
      .sort((a, b) => a - b)

    const points: Array<{
      underlying: number
      intrinsicPayoff: number
      netPnlUnit: number
      t0PnlUnit: number
      netPnlLotInr: number
      t0PnlLotInr: number
    }> = []

    for (const s of sortedSpots) {
      const intrinsic =
        form.option_type === 'CE'
          ? Math.max(s - form.strike, 0)
          : Math.max(form.strike - s, 0)
      const netUnit = intrinsic - costBasis
      const theoVal = isMerton
        ? mertonBsmTheoreticalPrice(
            s,
            form.strike,
            tYears,
            form.risk_free_rate,
            activeDividendYield,
            effectiveSigma,
            form.option_type,
          )
        : blackScholesTheoreticalPrice(
            s,
            form.strike,
            tYears,
            form.risk_free_rate,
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
        t0PnlLotInr: Number((t0Unit * lotSize).toFixed(2)),
      })
    }
    return points
  }, [
    spotAxis,
    form.spot,
    form.strike,
    form.option_type,
    isMerton,
    form.risk_free_rate,
    activeDividendYield,
    costBasis,
    lotSize,
    tYears,
    effectiveSigma,
  ])

  const yDomain = useMemo(() => {
    const allVals: number[] = []
    for (const p of payoffSeries) {
      allVals.push(p.netPnlLotInr, p.t0PnlLotInr)
    }
    return computeTightPayoffYDomain(allVals)
  }, [payoffSeries])

  const yMaxAbs = Math.max(Math.abs(yDomain[0]), Math.abs(yDomain[1]))

  const gradientOffset = useMemo(() => {
    if (payoffSeries.length === 0) return 0.5
    const values = payoffSeries.map((d) => d.netPnlLotInr)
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

  const isMarketLive = marketStatus === 'OPEN'

  const spotSliderMin = Math.max(step, Math.round((form.spot * 0.92) / step) * step)
  const spotSliderMax = Math.round((form.spot * 1.08) / step) * step

  return (
    <div className="space-y-4 overflow-visible">
      {/* 6-Card Top KPI Strip: Model Fair Value, Market LTP vs Model, & 4 Greeks / Carry Cone */}
      <section className="overflow-visible grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3.5">
        {/* Card 1: Model Fair Value (Standard Black-Scholes vs. Merton BSM) */}
        <div
          className="glass-panel overflow-visible rounded-xl p-4 min-h-[118px] flex flex-col justify-between"
          title={
            isMerton
              ? `Merton BSM: S·e^(-qT)N(d1) - K·e^(-rT)N(d2) at σ=${(effectiveSigma * 100).toFixed(2)}%, r=${(form.risk_free_rate * 100).toFixed(2)}%, q=${(activeDividendYield * 100).toFixed(2)}%`
              : `Standard Black-Scholes (q=0): S·N(d1) - K·e^(-rT)N(d2) at σ=${(effectiveSigma * 100).toFixed(2)}%, r=${(form.risk_free_rate * 100).toFixed(2)}%`
          }
        >
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            MODEL VALUE ({isMerton ? 'MERTON BSM' : 'BLACK-SCHOLES'}) · {form.option_type}
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[#38BDF8]">
            {formatINR(roundedModelPrice)}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            1 Lot ({lotSize}u): {formatINR(roundedModelPrice * lotSize)}
          </div>
        </div>

        {/* Card 2: Market LTP vs. Model Fair Value (Overpriced / Underpriced / Fairly Priced) */}
        <div
          className="glass-panel overflow-visible rounded-xl p-4 min-h-[118px] flex flex-col justify-between"
          title="Option chain Market LTP compared against active theoretical Model Fair Value (diff = Market LTP − Model Value)"
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
              MARKET LTP VS MODEL
            </span>
            <Scale className="h-3.5 w-3.5 shrink-0 text-[#38BDF8]" />
          </div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="font-mono text-2xl font-bold tabular-nums text-[#F1F5F9]">
              {liveChainLtp > 0 ? formatINR(liveChainLtp) : '—'}
            </span>
            <span className="font-mono text-[10px] text-[#94A3B8] tabular-nums">
              {formatStrike(form.strike, 0)} {form.option_type}
            </span>
          </div>
          <div className="mt-1.5">
            {valuationDiff === null ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#64748B]/40 bg-[#171D2B]/70 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#94A3B8]">
                OFF-CHAIN STRIKE
              </span>
            ) : valuationDiff > 0.5 ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FF3B5C]/50 bg-[#FF3B5C]/12 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#FF3B5C] tabular-nums">
                <span className="h-1.5 w-1.5 rounded-full bg-[#FF3B5C]" />
                OVERPRICED BY {formatINR(valuationDiff, { signed: true })}
              </span>
            ) : valuationDiff < -0.5 ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#00E5A0]/50 bg-[#00E5A0]/12 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#00E5A0] tabular-nums">
                <span className="h-1.5 w-1.5 rounded-full bg-[#00E5A0]" />
                UNDERPRICED BY {formatINR(valuationDiff, { signed: true })}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#38BDF8] tabular-nums">
                <span className="h-1.5 w-1.5 rounded-full bg-[#38BDF8]" />
                FAIRLY PRICED ({formatINR(valuationDiff, { signed: valuationDiff !== 0 })})
              </span>
            )}
          </div>
        </div>

        {/* Card 3: Delta */}
        <div
          className="glass-panel overflow-visible rounded-xl p-4 min-h-[118px] flex flex-col justify-between"
          title={
            isMerton
              ? 'Merton Spot Delta e^(-qT)N(d1) (Call) / -e^(-qT)N(-d1) (Put)'
              : 'Standard Black-Scholes Spot Delta N(d1) (Call) / -N(-d1) (Put)'
          }
        >
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Delta (Δ · Spot S)
          </div>
          <div
            className={`mt-2 font-mono text-2xl font-bold tabular-nums ${
              activeGreeks.delta >= 0 ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'
            }`}
          >
            {activeGreeks.delta.toFixed(2)}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            Unit Δ: {activeGreeks.delta.toFixed(4)} · Lot Δ: {(activeGreeks.delta * lotSize).toFixed(1)}u
          </div>
        </div>

        {/* Card 4: Theta / Day */}
        <div
          className="glass-panel overflow-visible rounded-xl p-4 min-h-[118px] flex flex-col justify-between"
          title="Θ (₹/day time decay): Daily option value change per calendar day"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Theta (Θ · ₹/day decay)
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[#FF3B5C]">
            {formatINR(activeGreeks.theta)}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            1 Lot/day: {formatCompactINR(activeGreeks.theta * lotSize, { decimals: 2 })}
          </div>
        </div>

        {/* Card 5: Vega & Gamma */}
        <div
          className="glass-panel overflow-visible rounded-xl p-4 min-h-[118px] flex flex-col justify-between"
          title="ν (₹ per 1% vol point) & Γ (Δ change per index point)"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            Vega (<span className="normal-case">ν</span> · ₹/1% IV) &amp; Γ
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tabular-nums text-[#C084FC]">
            {formatINR(activeGreeks.vega)}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#94A3B8] tabular-nums">
            Γ (Δ/pt): {activeGreeks.gamma.toFixed(5)} · Lot ν: {formatCompactINR(activeGreeks.vega * lotSize, { decimals: 2 })}
          </div>
        </div>

        {/* Card 6: Active Model Carry & ±1σ Expected Move */}
        <div className="glass-panel overflow-visible rounded-xl p-4 min-h-[118px] flex flex-col justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#94A3B8]">
            {isMerton ? (
              <>
                Merton Carry S·<span className="normal-case">e^((r-q)T)</span> &amp;{' '}
                <span className="normal-case">±1σ</span>
              </>
            ) : (
              <>
                BS Carry S·<span className="normal-case">e^(rT)</span> &amp;{' '}
                <span className="normal-case">±1σ</span>
              </>
            )}
          </div>
          <div className="mt-2 font-mono text-xl font-bold tabular-nums text-[#F1F5F9]">
            {formatINR(modelImpliedCarryForward)}
          </div>
          <div className="mt-1.5 font-mono text-[11px] text-[#38BDF8] tabular-nums">
            ±1σ: ±{formatStrike(Math.round(expectedMovePts), 0)} pts ({form.days_to_expiry.toFixed(2)}d)
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left 4 Cols: Standard Black-Scholes / Merton BSM What-If Simulator Controls */}
        <section className="glass-panel lg:col-span-4 rounded-xl p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2538]/60 pb-3">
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
                  className="inline-flex items-center gap-1 rounded-md border border-[#00B4D8]/60 bg-[#00B4D8]/15 px-2.5 py-1 font-mono text-[10px] font-semibold text-[#38BDF8] hover:bg-[#00B4D8] hover:text-[#05070c] cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  {isMarketLive ? 'Reset to Live Market' : 'Reset to Last Close'}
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
              <div className="grid grid-cols-2 gap-1 rounded-lg border border-[#1E2538] bg-[#05070c] p-0.5 font-mono text-[11px]">
                {(
                  [
                    { id: 'black_scholes', label: 'Black-Scholes' },
                    { id: 'merton_bsm', label: 'Merton BSM' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      if (m.id === form.pricing_model) return
                      onChange({
                        pricing_model: m.id,
                        ...(m.id === 'merton_bsm' && form.dividend_yield <= 0
                          ? { dividend_yield: 0.012 }
                          : {}),
                      })
                    }}
                    className={`rounded py-1.5 font-semibold cursor-pointer ${
                      form.pricing_model === m.id
                        ? 'bg-[#00B4D8] text-[#05070c]'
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
              <div className="grid grid-cols-2 gap-1 rounded-lg border border-[#1E2538] bg-[#05070c] p-0.5 font-mono text-[11px]">
                {(['CE', 'PE'] as const).map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => {
                      if (opt === form.option_type) return
                      onChange({ option_type: opt })
                    }}
                    className={`rounded py-1.5 font-semibold cursor-pointer ${
                      form.option_type === opt
                        ? opt === 'CE'
                          ? 'bg-[#00E5A0] text-[#05070c]'
                          : 'bg-[#FF3B5C] text-[#05070c]'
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
            {/* Spot Slider (Clean without redundant LAST CLOSE badge) */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="uppercase tracking-wider text-[#94A3B8]">
                  What-If Spot (S)
                </span>
                {spotLocked && (
                  <button
                    type="button"
                    onClick={onToggleSpotLock}
                    className="rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold bg-[#171D2B] text-[#F59E0B] border border-[#F59E0B]/40 cursor-pointer"
                  >
                    CUSTOM SPOT · UNLOCK
                  </button>
                )}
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
                  className="w-28 shrink-0 rounded-lg border border-[#1E2538] bg-[#05070c] px-2.5 py-1.5 font-mono text-xs text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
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
                  className="w-full rounded-lg border border-[#1E2538] bg-[#05070c] px-3 py-1.5 font-mono text-sm text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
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
                  className="w-full rounded-lg border border-[#1E2538] bg-[#05070c] px-3 py-1.5 font-mono text-sm text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
                />
              </label>
            </div>

            {/* Volatility Input (σ) — stays fixed across model, CE/PE, and strike toggles */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="uppercase tracking-wider text-[#94A3B8]">
                  Volatility Input (<span className="normal-case">σ</span>)
                </span>
                <span className="font-mono text-xs font-semibold text-[#C084FC] tabular-nums">
                  {(effectiveSigma * 100).toFixed(2)}%
                </span>
              </div>
              <div className="flex items-center gap-2.5">
                <input
                  type="range"
                  min="0.05"
                  max="0.65"
                  step="0.0025"
                  disabled={form.market_price.trim() !== ''}
                  value={Math.min(0.65, Math.max(0.05, effectiveSigma))}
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
                  value={Number(effectiveSigma.toFixed(4))}
                  onChange={(e) =>
                    onChange(
                      { volatility: Math.max(0.01, Number(e.target.value) || 0.145) },
                      { manualVolEdit: true },
                    )
                  }
                  className="w-24 shrink-0 rounded-lg border border-[#1E2538] bg-[#05070c] px-2.5 py-1.5 font-mono text-xs text-[#F1F5F9] tabular-nums disabled:opacity-40 focus:border-[#00B4D8] focus:outline-none"
                />
              </div>
            </div>

            {/* Rate (r), Dividend Yield (q), & Solve LTP ₹ */}
            <div className="grid grid-cols-3 gap-2">
              <label className="space-y-1">
                <span
                  className="block truncate text-[10px] uppercase tracking-wider text-[#94A3B8]"
                  title="Annualized risk-free rate r (e.g. 0.068 = 6.80%)"
                >
                  Rate <span className="normal-case">r</span> (dec)
                </span>
                <input
                  type="number"
                  step="0.0025"
                  min={0}
                  max={0.5}
                  value={form.risk_free_rate}
                  onChange={(e) =>
                    onChange({ risk_free_rate: Math.max(0, Number(e.target.value) || 0) })
                  }
                  className="w-full rounded-lg border border-[#1E2538] bg-[#05070c] px-2 py-1.5 font-mono text-xs text-[#F1F5F9] tabular-nums focus:border-[#00B4D8] focus:outline-none"
                />
              </label>

              <label className={`space-y-1 ${!isMerton ? 'opacity-55' : ''}`}>
                <span
                  className="block truncate text-[10px] uppercase tracking-wider text-[#94A3B8]"
                  title={
                    isMerton
                      ? 'Continuous index dividend yield q for Merton BSM (default 0.012 = 1.20%)'
                      : 'Disabled (0.000) in Standard Black-Scholes (q = 0)'
                  }
                >
                  Div Yield <span className="normal-case">q</span>
                </span>
                <input
                  type="number"
                  step="0.001"
                  min={0}
                  max={0.25}
                  disabled={!isMerton}
                  value={isMerton ? form.dividend_yield : '0.000'}
                  onChange={(e) =>
                    onChange({ dividend_yield: Math.max(0, Number(e.target.value) || 0) })
                  }
                  className="w-full rounded-lg border border-[#1E2538] bg-[#05070c] px-2 py-1.5 font-mono text-xs text-[#F1F5F9] tabular-nums disabled:opacity-45 disabled:cursor-not-allowed focus:border-[#00B4D8] focus:outline-none"
                />
              </label>

              <label className="space-y-1">
                <span className="block truncate text-[10px] uppercase tracking-wider text-[#C084FC]">
                  Solve LTP ₹
                </span>
                <input
                  type="number"
                  step="0.5"
                  placeholder={liveChainLtp > 0 ? `${liveChainLtp.toFixed(2)}` : 'Opt ₹'}
                  value={form.market_price}
                  onChange={(e) => onChange({ market_price: e.target.value })}
                  className="w-full rounded-lg border border-[#A855F7]/45 bg-[#05070c] px-2 py-1.5 font-mono text-xs text-[#F1F5F9] placeholder:text-[#64748B] tabular-nums focus:border-[#A855F7] focus:outline-none"
                />
              </label>
            </div>
          </div>

          {/* Summary Diagnostics Box */}
          <div className="glass-subpanel rounded-lg p-3 font-mono text-xs space-y-1.5 tabular-nums">
            <div className="flex justify-between">
              <span className="text-[#94A3B8]">
                {isMerton ? 'Merton Forward S·e^(r-q)T:' : 'BS Forward S·e^(rT):'}
              </span>
              <span className="text-[#38BDF8] font-semibold">
                {formatINR(modelImpliedCarryForward)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#94A3B8]">Chain Market LTP ({form.option_type}):</span>
              <span className="text-[#F1F5F9] font-semibold">
                {liveChainLtp > 0 ? formatINR(liveChainLtp) : '—'}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#94A3B8]">Active Simulator IV / Rho:</span>
              <span className="text-[#C084FC] font-semibold">
                {(effectiveSigma * 100).toFixed(2)}% · ρ {formatINR(activeGreeks.rho)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#94A3B8]">Expiry Breakeven:</span>
              <span className="text-[#00E5A0] font-semibold">
                {breakeven !== null ? formatStrike(breakeven, 2) : '—'}
              </span>
            </div>
          </div>
        </section>

        {/* Right 8 Cols: Expiry Payoff + Today (T+0) MTM Curve + Shaded ±1σ Expected Move Cone */}
        <section className="glass-panel lg:col-span-8 rounded-xl p-4 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2538]/60 pb-3">
            <div className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-[#00B4D8]" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#F1F5F9]">
                Long {form.option_type} (1 Lot = {lotSize}u) Expiry Payoff vs. Today (T+0) MTM
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-[#94A3B8] tabular-nums">
              <span>
                Spot: <strong className="text-[#F1F5F9]">{formatStrike(form.spot, 2)}</strong>
              </span>
              <span>
                Strike: <strong className="text-[#C084FC]">{formatStrike(form.strike, 0)}</strong>
              </span>
              <span className="text-[#38BDF8]">
                ±1σ: [{formatStrike(Math.round(lower1Sigma), 0)}, {formatStrike(Math.round(upper1Sigma), 0)}]
              </span>
              {breakeven !== null && (
                <span>
                  BEP: <strong className="text-[#00E5A0]">{formatStrike(breakeven, 2)}</strong>
                </span>
              )}
            </div>
          </div>

          <div className="mt-4 h-[380px] w-full flex-1">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={payoffSeries}
                margin={{ top: 28, right: 22, left: 10, bottom: 14 }}
              >
                <defs>
                  <linearGradient id="payoffSplitFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset={0} stopColor="#00E5A0" stopOpacity={0.3} />
                    <stop offset={gradientOffset} stopColor="#00E5A0" stopOpacity={0.04} />
                    <stop offset={gradientOffset} stopColor="#FF3B5C" stopOpacity={0.06} />
                    <stop offset={1} stopColor="#FF3B5C" stopOpacity={0.34} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E2538" strokeOpacity={0.65} vertical={false} />
                <XAxis
                  dataKey="underlying"
                  type="number"
                  domain={[spotAxis.minX, spotAxis.maxX]}
                  ticks={spotAxis.ticks}
                  tickFormatter={(v: number) => formatStrike(v, 0)}
                  stroke="#64748B"
                  tickMargin={6}
                  tick={{ fill: '#94A3B8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                />
                <YAxis
                  width={76}
                  domain={yDomain}
                  allowDataOverflow
                  tickCount={6}
                  stroke="#64748B"
                  tickFormatter={(v: number) => formatAxisINR(v, yMaxAbs)}
                  tick={{ fill: '#94A3B8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: 'rgba(11, 15, 25, 0.92)',
                    borderColor: 'rgba(30, 37, 56, 0.85)',
                    borderRadius: '0.6rem',
                    fontSize: '12px',
                    fontFamily: 'JetBrains Mono',
                    color: '#F1F5F9',
                    backdropFilter: 'blur(8px)',
                  }}
                  formatter={(val, name) => {
                    const lotVal = Number(val)
                    const unitVal = lotSize > 0 ? lotVal / lotSize : lotVal
                    if (name === 'Expiry Payoff (Solid)') {
                      return [
                        `${formatINR(lotVal, { signed: true })} / lot (${formatINR(unitVal, { signed: true })} / unit)`,
                        'Expiry Payoff',
                      ]
                    }
                    if (name === 'Today (T+0) MTM (Dashed)') {
                      return [
                        `${formatINR(lotVal, { signed: true })} / lot (${formatINR(unitVal, { signed: true })} / unit)`,
                        'Today (T+0) MTM',
                      ]
                    }
                    return [formatINR(lotVal, { signed: true }), String(name)]
                  }}
                  labelFormatter={(lbl) => `Underlying Index: ${formatStrike(Number(lbl), 2)}`}
                />
                <Legend wrapperStyle={{ fontSize: '12px', fontFamily: 'JetBrains Mono' }} />

                {/* Shaded ±1σ Expected Move Cone */}
                <ReferenceArea
                  x1={lower1Sigma}
                  x2={upper1Sigma}
                  fill="#00B4D8"
                  fillOpacity={0.07}
                  stroke="#00B4D8"
                  strokeOpacity={0.22}
                />
                <ReferenceLine y={0} stroke="#64748B" strokeWidth={1.25} />
                <ReferenceLine
                  x={form.spot}
                  stroke="#00B4D8"
                  strokeOpacity={0.85}
                  strokeDasharray="4 4"
                  label={(props) => (
                    <DeltaPsiReferenceMarker
                      viewBox={props.viewBox}
                      text={`SPOT ${formatStrike(form.spot, 0)}`}
                      variant="spot"
                      placement="top"
                      align="center"
                    />
                  )}
                />
                {breakeven !== null &&
                  breakeven >= spotAxis.minX &&
                  breakeven <= spotAxis.maxX && (
                    <ReferenceLine
                      x={Number(breakeven.toFixed(2))}
                      stroke="#00E5A0"
                      strokeDasharray="3 3"
                      label={(props) => (
                        <DeltaPsiReferenceMarker
                          viewBox={props.viewBox}
                          text={`BEP ${formatStrike(breakeven, 0)}`}
                          variant="bep"
                          placement="bottom"
                          align="center"
                        />
                      )}
                    />
                  )}
                <Area
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="netPnlLotInr"
                  name="Expiry Payoff (Solid)"
                  stroke="#00B4D8"
                  strokeWidth={2.75}
                  fill="url(#payoffSplitFill)"
                />
                <Line
                  isAnimationActive={false}
                  type="monotone"
                  dataKey="t0PnlLotInr"
                  name="Today (T+0) MTM (Dashed)"
                  stroke="#A855F7"
                  strokeWidth={2.35}
                  strokeDasharray="5 4"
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
