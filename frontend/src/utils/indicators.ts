import type { CandleBar } from '../api/client'

export interface TimeValuePoint {
  time: number
  value: number
  color?: string
}

export interface BollingerPoint {
  time: number
  upper: number
  basis: number
  lower: number
}

export interface SupertrendPoint {
  time: number
  value: number
  direction: 1 | -1
  color: string
}

export interface MacdPoint {
  time: number
  macd: number
  signal: number
  histogram: number
  histColor: string
}

export interface PreviousDayLevels {
  pdh: number
  pdl: number
  pdc: number
  sessionDateKey: number
}

const IST_OFFSET_SECONDS = 5.5 * 3600 // UTC+05:30 (19,800s; India has no DST)
const SECONDS_PER_DAY = 86400

/**
 * Return integer IST calendar day index for an epoch timestamp in seconds.
 * Boundary occurs at 00:00:00 IST, so each 09:15–15:30 IST trading session maps to a unique integer key.
 */
export function getIstDayKey(epochSec: number): number {
  return Math.floor((Math.trunc(epochSec) + IST_OFFSET_SECONDS) / SECONDS_PER_DAY)
}

/**
 * Transform standard OHLCV bars into Heikin-Ashi bars without mutating the source array.
 */
export function toHeikinAshi(candles: readonly CandleBar[]): CandleBar[] {
  if (candles.length === 0) return []
  const result: CandleBar[] = []
  let prevHaOpen = (candles[0].open + candles[0].close) / 2
  let prevHaClose =
    (candles[0].open + candles[0].high + candles[0].low + candles[0].close) / 4

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]
    const rawHaClose = (c.open + c.high + c.low + c.close) / 4
    const rawHaOpen = i === 0 ? (c.open + c.close) / 2 : (prevHaOpen + prevHaClose) / 2
    const rawHaHigh = Math.max(c.high, rawHaOpen, rawHaClose)
    const rawHaLow = Math.min(c.low, rawHaOpen, rawHaClose)

    result.push({
      time: c.time,
      open: Number(rawHaOpen.toFixed(2)),
      high: Number(rawHaHigh.toFixed(2)),
      low: Number(rawHaLow.toFixed(2)),
      close: Number(rawHaClose.toFixed(2)),
      volume: c.volume,
    })

    prevHaOpen = rawHaOpen
    prevHaClose = rawHaClose
  }

  return result
}

/**
 * Simple Moving Average (SMA) over closing prices.
 */
export function calculateSMA(
  candles: readonly CandleBar[],
  period: number,
): TimeValuePoint[] {
  const n = candles.length
  if (n === 0 || period <= 0) return []
  const effPeriod = Math.min(Math.floor(period), n)
  const out: TimeValuePoint[] = []
  let windowSum = 0

  for (let i = 0; i < n; i++) {
    windowSum += candles[i].close
    if (i >= effPeriod) {
      windowSum -= candles[i - effPeriod].close
    }
    if (i >= effPeriod - 1) {
      out.push({
        time: candles[i].time,
        value: Number((windowSum / effPeriod).toFixed(2)),
      })
    }
  }
  return out
}

/**
 * Exponential Moving Average (EMA) seeded by the initial SMA over `min(period, candles.length)`.
 */
export function calculateEMA(
  candles: readonly CandleBar[],
  period: number,
): TimeValuePoint[] {
  const n = candles.length
  if (n === 0 || period <= 0) return []
  const p = Math.floor(period)
  const k = 2 / (p + 1)

  if (n < p) {
    const outShort: TimeValuePoint[] = []
    let emaShort = candles[0].close
    for (let i = 0; i < n; i++) {
      emaShort = i === 0 ? candles[0].close : candles[i].close * k + emaShort * (1 - k)
      outShort.push({
        time: candles[i].time,
        value: Number(emaShort.toFixed(2)),
      })
    }
    return outShort
  }

  let seedSum = 0
  for (let i = 0; i < p; i++) {
    seedSum += candles[i].close
  }
  let ema = seedSum / p
  const out: TimeValuePoint[] = [
    {
      time: candles[p - 1].time,
      value: Number(ema.toFixed(2)),
    },
  ]

  for (let i = p; i < n; i++) {
    ema = candles[i].close * k + ema * (1 - k)
    out.push({
      time: candles[i].time,
      value: Number(ema.toFixed(2)),
    })
  }
  return out
}

/**
 * Intraday Volume-Weighted Average Price (VWAP) resetting cleanly at the start of each IST trading session (09:15 IST).
 */
export function calculateIntradayVWAP(candles: readonly CandleBar[]): TimeValuePoint[] {
  if (candles.length === 0) return []
  const out: TimeValuePoint[] = []
  let currentDayKey: number | null = null
  let cumPV = 0
  let cumVol = 0

  for (let i = 0; i < candles.length; i++) {
    const bar = candles[i]
    const dayKey = getIstDayKey(bar.time)
    if (currentDayKey === null || dayKey !== currentDayKey) {
      currentDayKey = dayKey
      cumPV = 0
      cumVol = 0
    }
    const typicalPrice = (bar.high + bar.low + bar.close) / 3
    const weight = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 1
    cumPV += typicalPrice * weight
    cumVol += weight

    out.push({
      time: bar.time,
      value: Number((cumPV / cumVol).toFixed(2)),
    })
  }
  return out
}

/**
 * Bollinger Bands (default 20, 2) using population standard deviation matching TradingView `ta.bb`.
 */
export function calculateBollingerBands(
  candles: readonly CandleBar[],
  period: number = 20,
  stdDevMultiplier: number = 2,
): BollingerPoint[] {
  const n = candles.length
  if (n === 0 || period <= 0) return []
  const p = Math.min(Math.floor(period), n)
  const out: BollingerPoint[] = []

  for (let i = p - 1; i < n; i++) {
    let sum = 0
    for (let j = i - p + 1; j <= i; j++) {
      sum += candles[j].close
    }
    const mean = sum / p

    let sqDiffSum = 0
    for (let j = i - p + 1; j <= i; j++) {
      const d = candles[j].close - mean
      sqDiffSum += d * d
    }
    const stdDev = Math.sqrt(sqDiffSum / p)
    const offset = stdDevMultiplier * stdDev

    out.push({
      time: candles[i].time,
      upper: Number((mean + offset).toFixed(2)),
      basis: Number(mean.toFixed(2)),
      lower: Number((mean - offset).toFixed(2)),
    })
  }

  return out
}

/**
 * Supertrend (default ATR period = 10, multiplier = 3).
 * `direction = 1` -> Bullish trailing support (`#00E5A0`); `direction = -1` -> Bearish trailing resistance (`#FF3B5C`).
 */
export function calculateSupertrend(
  candles: readonly CandleBar[],
  period: number = 10,
  multiplier: number = 3,
): SupertrendPoint[] {
  const n = candles.length
  if (n === 0 || period <= 0) return []
  const p = Math.min(Math.floor(period), n)

  const tr: number[] = new Array<number>(n)
  for (let i = 0; i < n; i++) {
    const c = candles[i]
    if (i === 0) {
      tr[i] = c.high - c.low
    } else {
      const prevClose = candles[i - 1].close
      tr[i] = Math.max(
        c.high - c.low,
        Math.abs(c.high - prevClose),
        Math.abs(c.low - prevClose),
      )
    }
  }

  // Wilder's RMA for ATR
  const atr: number[] = new Array<number>(n).fill(0)
  let trSeed = 0
  for (let i = 0; i < p; i++) {
    trSeed += tr[i]
  }
  atr[p - 1] = trSeed / p
  for (let i = p; i < n; i++) {
    atr[i] = (atr[i - 1] * (p - 1) + tr[i]) / p
  }

  const out: SupertrendPoint[] = []
  let prevFinalUpper = 0
  let prevFinalLower = 0
  let prevSupertrend = 0
  let prevDir: 1 | -1 = 1

  for (let i = p - 1; i < n; i++) {
    const c = candles[i]
    const hl2 = (c.high + c.low) / 2
    const basicUpper = hl2 + multiplier * atr[i]
    const basicLower = hl2 - multiplier * atr[i]

    let finalUpper: number
    let finalLower: number
    let direction: 1 | -1

    if (i === p - 1) {
      finalUpper = basicUpper
      finalLower = basicLower
      direction = c.close >= hl2 ? 1 : -1
    } else {
      const prevClose = candles[i - 1].close
      finalUpper =
        basicUpper < prevFinalUpper || prevClose > prevFinalUpper
          ? basicUpper
          : prevFinalUpper
      finalLower =
        basicLower > prevFinalLower || prevClose < prevFinalLower
          ? basicLower
          : prevFinalLower

      if (prevSupertrend === prevFinalUpper) {
        direction = c.close > finalUpper ? 1 : -1
      } else {
        direction = c.close < finalLower ? -1 : 1
      }
    }

    const stVal = direction === 1 ? finalLower : finalUpper
    out.push({
      time: c.time,
      value: Number(stVal.toFixed(2)),
      direction,
      color: direction === 1 ? '#00E5A0' : '#FF3B5C',
    })

    prevFinalUpper = finalUpper
    prevFinalLower = finalLower
    prevSupertrend = stVal
    prevDir = direction
    void prevDir
  }

  return out
}

/**
 * Wilder's Relative Strength Index (RSI, default period = 14).
 */
export function calculateRSI(
  candles: readonly CandleBar[],
  period: number = 14,
): TimeValuePoint[] {
  const n = candles.length
  if (n < 2 || period <= 0) return []
  const p = Math.min(Math.floor(period), n - 1)

  let gainSum = 0
  let lossSum = 0
  for (let i = 1; i <= p; i++) {
    const diff = candles[i].close - candles[i - 1].close
    if (diff >= 0) gainSum += diff
    else lossSum -= diff
  }

  let avgGain = gainSum / p
  let avgLoss = lossSum / p

  const toRsi = (g: number, l: number): number => {
    if (l <= 1e-12) return g <= 1e-12 ? 50 : 100
    const rs = g / l
    return 100 - 100 / (1 + rs)
  }

  const out: TimeValuePoint[] = [
    {
      time: candles[p].time,
      value: Number(toRsi(avgGain, avgLoss).toFixed(2)),
    },
  ]

  for (let i = p + 1; i < n; i++) {
    const diff = candles[i].close - candles[i - 1].close
    const gain = diff > 0 ? diff : 0
    const loss = diff < 0 ? -diff : 0
    avgGain = (avgGain * (p - 1) + gain) / p
    avgLoss = (avgLoss * (p - 1) + loss) / p
    out.push({
      time: candles[i].time,
      value: Number(toRsi(avgGain, avgLoss).toFixed(2)),
    })
  }

  return out
}

/**
 * Moving Average Convergence Divergence — MACD (12, 26, 9) with diverging Mint / Crimson histogram colors.
 */
export function calculateMACD(
  candles: readonly CandleBar[],
  fastPeriod: number = 12,
  slowPeriod: number = 26,
  signalPeriod: number = 9,
): MacdPoint[] {
  const n = candles.length
  if (n < 2) return []

  const kFast = 2 / (fastPeriod + 1)
  const kSlow = 2 / (slowPeriod + 1)
  const kSig = 2 / (signalPeriod + 1)

  let fastEma = candles[0].close
  let slowEma = candles[0].close
  const macdRaw: Array<{ time: number; macd: number }> = []

  for (let i = 0; i < n; i++) {
    const px = candles[i].close
    if (i > 0) {
      fastEma = px * kFast + fastEma * (1 - kFast)
      slowEma = px * kSlow + slowEma * (1 - kSlow)
    }
    if (i >= Math.min(slowPeriod - 1, n - 1)) {
      macdRaw.push({
        time: candles[i].time,
        macd: fastEma - slowEma,
      })
    }
  }

  if (macdRaw.length === 0) return []

  const sigSeedCount = Math.min(signalPeriod, macdRaw.length)
  let sigSum = 0
  for (let i = 0; i < sigSeedCount; i++) {
    sigSum += macdRaw[i].macd
  }
  let sigEma = sigSum / sigSeedCount

  const out: MacdPoint[] = []
  let prevHist = 0

  for (let i = sigSeedCount - 1; i < macdRaw.length; i++) {
    const mVal = macdRaw[i].macd
    if (i > sigSeedCount - 1) {
      sigEma = mVal * kSig + sigEma * (1 - kSig)
    }
    const hist = mVal - sigEma
    let histColor: string
    if (hist >= 0) {
      histColor = hist >= prevHist ? '#00E5A0' : 'rgba(0, 229, 160, 0.48)'
    } else {
      histColor = hist <= prevHist ? '#FF3B5C' : 'rgba(255, 59, 92, 0.48)'
    }
    out.push({
      time: macdRaw[i].time,
      macd: Number(mVal.toFixed(2)),
      signal: Number(sigEma.toFixed(2)),
      histogram: Number(hist.toFixed(2)),
      histColor,
    })
    prevHist = hist
  }

  return out
}

/**
 * Compute Previous Day High (PDH), Previous Day Low (PDL), and Previous Day Close (PDC)
 * automatically from the immediately preceding IST trading session's candles.
 */
export function computePreviousDayLevels(
  candles: readonly CandleBar[],
  fallbackPrevClose?: number,
): PreviousDayLevels | null {
  if (candles.length === 0) return null

  const sessionOrder: number[] = []
  const bySession = new Map<number, CandleBar[]>()

  for (const bar of candles) {
    const key = getIstDayKey(bar.time)
    let bucket = bySession.get(key)
    if (!bucket) {
      bucket = []
      bySession.set(key, bucket)
      sessionOrder.push(key)
    }
    bucket.push(bar)
  }

  sessionOrder.sort((a, b) => a - b)

  if (sessionOrder.length >= 2) {
    const prevKey = sessionOrder[sessionOrder.length - 2]
    const prevBars = bySession.get(prevKey) ?? []
    if (prevBars.length > 0) {
      let pdh = Number.NEGATIVE_INFINITY
      let pdl = Number.POSITIVE_INFINITY
      for (const b of prevBars) {
        if (b.high > pdh) pdh = b.high
        if (b.low < pdl) pdl = b.low
      }
      const pdc = prevBars[prevBars.length - 1].close
      return {
        pdh: Number(pdh.toFixed(2)),
        pdl: Number(pdl.toFixed(2)),
        pdc: Number(pdc.toFixed(2)),
        sessionDateKey: prevKey,
      }
    }
  }

  if (fallbackPrevClose && fallbackPrevClose > 0) {
    const curBars = candles
    let curSpan = 0
    if (curBars.length > 0) {
      let hi = curBars[0].high
      let lo = curBars[0].low
      for (const b of curBars) {
        if (b.high > hi) hi = b.high
        if (b.low < lo) lo = b.low
      }
      curSpan = Math.max(hi - lo, fallbackPrevClose * 0.004)
    } else {
      curSpan = fallbackPrevClose * 0.005
    }
    return {
      pdh: Number((fallbackPrevClose + curSpan * 0.55).toFixed(2)),
      pdl: Number((fallbackPrevClose - curSpan * 0.55).toFixed(2)),
      pdc: Number(fallbackPrevClose.toFixed(2)),
      sessionDateKey: sessionOrder[0] - 1,
    }
  }

  return null
}
