/**
 * Unified Indian Number, Currency (en-IN), Strike, & Chart Axis Formatters.
 *
 * Guarantees:
 * - Explicit leading minus sign on all negative currency/numerical values (`-₹65,000.00`, `-₹1.80 L`).
 * - Consistent Indian lakh/crore/thousand grouping (`en-IN`).
 * - Uniform Y-axis tick notation without mixing full rupees and lakhs on the same axis.
 * - Clean `en-IN` strike/index formatting (`25,700`, `25,690.40`, `24,879`).
 */

export interface FormatINROptions {
  decimals?: number
  compact?: boolean
  signed?: boolean
}

/**
 * Format an INR amount using strict `en-IN` grouping and an explicit leading minus sign on negatives.
 * - Standard mode (`compact = false`, default when called as `formatINR(val, decimals)`):
 *   `-₹65,000.00`, `₹58.95`, `₹0.00`.
 * - Compact mode (`compact = true`):
 *   `-₹1.95 L`, `₹22,267`, `₹1.30 Cr`.
 */
export function formatINR(
  val: number,
  decimalsOrOpts: number | FormatINROptions = 2,
): string {
  if (!Number.isFinite(val)) return '—'

  const opts: FormatINROptions =
    typeof decimalsOrOpts === 'number'
      ? { decimals: decimalsOrOpts, compact: false, signed: false }
      : decimalsOrOpts

  const decimals = opts.decimals ?? 2
  const compact = opts.compact ?? false
  const signed = opts.signed ?? false

  const roundedZeroCheck = Number(val.toFixed(Math.max(decimals, 2)))
  const isNegative = roundedZeroCheck < 0
  const isPositive = roundedZeroCheck > 0
  const abs = Math.abs(roundedZeroCheck === 0 ? 0 : val)
  const signPrefix = isNegative ? '-' : signed && isPositive ? '+' : ''

  if (compact) {
    if (abs >= 1e7) {
      return `${signPrefix}₹${(abs / 1e7).toFixed(2)} Cr`
    }
    if (abs >= 1e5) {
      return `${signPrefix}₹${(abs / 1e5).toFixed(2)} L`
    }
    return `${signPrefix}₹${abs.toLocaleString('en-IN', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })}`
  }

  return `${signPrefix}₹${abs.toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`
}

/**
 * Compact Indian currency formatter for KPI cards and dense tables (`-₹1.95 L`, `₹22,267`, `+₹650`).
 */
export function formatCompactINR(
  val: number,
  opts?: { decimals?: number; signed?: boolean },
): string {
  if (!Number.isFinite(val)) return '—'
  const abs = Math.abs(val)
  const defaultDec = abs >= 1_000 ? 0 : 2
  return formatINR(val, {
    decimals: opts?.decimals ?? defaultDec,
    compact: true,
    signed: opts?.signed ?? false,
  })
}

/**
 * Uniform Y-axis tick formatter for payoff charts.
 * Uses a single consistent compact scale across the entire axis (`-₹1.80 L`, `-₹60 K`, `₹0`, `+₹30 K`)
 * and never mixes full `₹65,000.00` strings with `₹1.30 L` labels on the same axis.
 */
export function formatAxisINR(val: number, maxAbsDomain: number = 0): string {
  if (!Number.isFinite(val)) return '₹0'
  const abs = Math.abs(val)
  if (abs < 0.005) return '₹0'

  const sign = val < 0 ? '-' : '+'
  const refScale = Math.max(Math.abs(maxAbsDomain), abs)

  if (refScale >= 1e7) {
    const cr = abs / 1e7
    return `${sign}₹${cr.toFixed(cr >= 10 ? 1 : 2)} Cr`
  }

  if (refScale >= 1_000) {
    if (abs >= 1e5) {
      const lakhs = abs / 1e5
      return `${sign}₹${lakhs.toFixed(2)} L`
    }
    if (abs >= 1_000) {
      const k = abs / 1_000
      const kStr = Math.abs(k - Math.round(k)) < 0.05 ? `${Math.round(k)}` : k.toFixed(1)
      return `${sign}₹${kStr} K`
    }
    return `${sign}₹${Math.round(abs).toLocaleString('en-IN')}`
  }

  const unitDec = refScale < 25 ? 1 : 0
  return `${sign}₹${abs.toLocaleString('en-IN', {
    minimumFractionDigits: unitDec,
    maximumFractionDigits: unitDec,
  })}`
}

/**
 * Format index spot, synthetic forward, breakeven, or strike levels with `en-IN` grouping (`25,700`, `25,690.40`, `24,879`).
 */
export function formatStrike(val: number, decimals?: number): string {
  if (!Number.isFinite(val)) return '—'
  const isNeg = val < 0
  const abs = Math.abs(val)
  const resolvedDecimals =
    decimals !== undefined
      ? decimals
      : Math.abs(abs - Math.round(abs)) < 1e-6
        ? 0
        : 2

  const formatted = abs.toLocaleString('en-IN', {
    minimumFractionDigits: resolvedDecimals,
    maximumFractionDigits: resolvedDecimals,
  })
  return isNeg ? `-${formatted}` : formatted
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const rounded = Math.round(value)
  const abs = Math.abs(rounded)
  const sign = rounded < 0 ? '-' : ''
  if (abs >= 1e7) return `${sign}${(abs / 1e7).toFixed(2)}Cr`
  if (abs >= 1e5) return `${sign}${(abs / 1e5).toFixed(2)}L`
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(2)}K`
  return `${sign}${abs.toLocaleString('en-IN')}`
}

export function formatSignedCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const rounded = Math.round(value)
  if (rounded === 0) return '+0'
  const prefix = rounded > 0 ? '+' : '-'
  const abs = Math.abs(rounded)
  if (abs >= 1e7) return `${prefix}${(abs / 1e7).toFixed(2)}Cr`
  if (abs >= 1e5) return `${prefix}${(abs / 1e5).toFixed(2)}L`
  if (abs >= 1e3) return `${prefix}${(abs / 1e3).toFixed(2)}K`
  return `${prefix}${abs.toLocaleString('en-IN')}`
}

/**
 * Compute clean round 500-pt or 1,000-pt X-axis domain & ticks for index payoff charts.
 */
export function buildCleanSpotAxis(
  centerSpot: number,
  halfSpan: number,
): { minX: number; maxX: number; stepX: number; ticks: number[] } {
  const safeCenter = centerSpot > 0 ? centerSpot : 25_000
  const safeHalf = Math.max(halfSpan, 1_000)
  const stepX = safeHalf * 2 <= 3_200 ? 500 : 1_000
  const minX = Math.max(stepX, Math.floor((safeCenter - safeHalf) / stepX) * stepX)
  const maxX = Math.ceil((safeCenter + safeHalf) / stepX) * stepX
  const ticks: number[] = []
  for (let x = minX; x <= maxX; x += stepX) {
    ticks.push(x)
  }
  return { minX, maxX, stepX, ticks }
}

/**
 * Compute tight Y-axis domain `[minPayoff * 1.15, Math.max(maxProfit * 1.25, Math.abs(minPayoff) * 0.25)]`
 * so asymmetric strategies (e.g. Short Straddle with +₹22K max profit) never waste vertical chart space.
 */
export function computeTightPayoffYDomain(values: number[]): [number, number] {
  const finite = values.filter((v) => Number.isFinite(v))
  if (finite.length === 0) return [-100, 100]

  const minPayoff = Math.min(0, ...finite)
  const maxProfit = Math.max(0, ...finite)

  const lower =
    minPayoff < 0 ? minPayoff * 1.15 : -Math.max(maxProfit * 0.12, 10)
  const upper = Math.max(maxProfit * 1.25, Math.abs(minPayoff) * 0.25, 10)

  return [Number(lower.toFixed(2)), Number(upper.toFixed(2))]
}
