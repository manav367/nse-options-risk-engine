export type OptionType = 'CE' | 'PE'
export type ExchangeCode = 'NSE' | 'BSE'
export type IndexSymbol =
  | 'NIFTY'
  | 'BANKNIFTY'
  | 'FINNIFTY'
  | 'MIDCPNIFTY'
  | 'SENSEX'
  | 'BANKEX'

export interface IndexMetadata {
  symbol: IndexSymbol
  exchange: ExchangeCode
  display_name: string
  lot_size: number
  strike_step: number
  chart_window: number
  yf_ticker: string
  fallback_spot: number
}

export const DEFAULT_INDEX_CONFIGS: Record<IndexSymbol, IndexMetadata> = {
  NIFTY: {
    symbol: 'NIFTY',
    exchange: 'NSE',
    display_name: 'NIFTY 50',
    lot_size: 65,
    strike_step: 50,
    chart_window: 1000,
    yf_ticker: '^NSEI',
    fallback_spot: 25800.0,
  },
  BANKNIFTY: {
    symbol: 'BANKNIFTY',
    exchange: 'NSE',
    display_name: 'NIFTY Bank',
    lot_size: 30,
    strike_step: 100,
    chart_window: 2000,
    yf_ticker: '^NSEBANK',
    fallback_spot: 53500.0,
  },
  FINNIFTY: {
    symbol: 'FINNIFTY',
    exchange: 'NSE',
    display_name: 'NIFTY Fin Service',
    lot_size: 60,
    strike_step: 50,
    chart_window: 1000,
    yf_ticker: 'NIFTY_FIN_SERVICE.NS',
    fallback_spot: 24800.0,
  },
  MIDCPNIFTY: {
    symbol: 'MIDCPNIFTY',
    exchange: 'NSE',
    display_name: 'NIFTY Midcap Select',
    lot_size: 120,
    strike_step: 25,
    chart_window: 500,
    yf_ticker: 'NIFTY_MID_SELECT.NS',
    fallback_spot: 13200.0,
  },
  SENSEX: {
    symbol: 'SENSEX',
    exchange: 'BSE',
    display_name: 'BSE SENSEX',
    lot_size: 20,
    strike_step: 100,
    chart_window: 2500,
    yf_ticker: '^BSESN',
    fallback_spot: 84500.0,
  },
  BANKEX: {
    symbol: 'BANKEX',
    exchange: 'BSE',
    display_name: 'BSE BANKEX',
    lot_size: 30,
    strike_step: 100,
    chart_window: 2000,
    yf_ticker: 'BSE-BANK.BO',
    fallback_spot: 60500.0,
  },
}

export const ORDERED_INDEX_SYMBOLS: IndexSymbol[] = [
  'NIFTY',
  'BANKNIFTY',
  'FINNIFTY',
  'MIDCPNIFTY',
  'SENSEX',
  'BANKEX',
]

export const NSE_LOT_SIZES: Record<IndexSymbol, number> = {
  NIFTY: 65,
  BANKNIFTY: 30,
  FINNIFTY: 60,
  MIDCPNIFTY: 120,
  SENSEX: 20,
  BANKEX: 30,
}

export const STRIKE_INTERVALS: Record<IndexSymbol, number> = {
  NIFTY: 50,
  BANKNIFTY: 100,
  FINNIFTY: 50,
  MIDCPNIFTY: 25,
  SENSEX: 100,
  BANKEX: 100,
}

export function formatIndexDropdownLabel(meta: IndexMetadata): string {
  const namePart = meta.symbol === 'NIFTY' ? 'NIFTY 50' : meta.symbol
  return `${namePart} • ${meta.exchange} (Lot: ${meta.lot_size})`
}

export interface HealthResponse {
  status: string
  market_status?: 'OPEN' | 'CLOSED' | string
  timestamp_ist?: string
  version?: string
}

export interface MarketSpotResponse {
  symbol: string
  exchange: ExchangeCode
  display_name: string
  lot_size: number
  strike_step: number
  ticker: string
  spot_price: number
  previous_close?: number | null
  day_high?: number | null
  day_low?: number | null
  realized_vol: number
  yfinance_live: boolean
}

export interface LiveTickResponse {
  symbol: string
  exchange: ExchangeCode
  display_name: string
  lot_size: number
  strike_step: number
  spot_price: number
  previous_close?: number | null
  atm_strike: number
  lower_strike: number
  upper_strike: number
  data_source: string
  timestamp: string
}

export type PricingModelMode = 'black_scholes' | 'merton_bsm'
export type TradeSide = 'BUY' | 'SELL'
export type CandleInterval = '1m' | '5m' | '15m' | '1d'

export interface CandleBar {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface IntradayCandlesResponse {
  symbol: string
  interval: CandleInterval
  candles: CandleBar[]
}

export interface GreeksPricingRequest {
  spot: number
  synthetic_future?: number
  strike: number
  days_to_expiry: number
  time_to_expiry?: number
  volatility?: number
  risk_free_rate?: number
  dividend_yield?: number
  pricing_model?: PricingModelMode
  market_price?: number
  option_type: OptionType
}

export interface GreeksPricingResponse {
  price: number
  delta: number
  gamma: number
  theta: number
  vega: number
  rho: number
  implied_volatility: number
}

export interface PortfolioPositionLeg {
  id: string
  side: TradeSide
  lots: number
  strike: number
  days_to_expiry: number
  time_to_expiry?: number
  expiry_date?: string
  option_type: OptionType
  quantity: number
  entry_price: number
  live_ltp: number
  iv?: number
}

export interface StrategyPayoffCurvePoint {
  spot: number
  expiry_pnl: number
  expiry_net_pnl: number
  t0_pnl: number
}

export interface StressMatrixCell {
  spot_shock_pct: number
  spot_label: string
  shocked_spot: number
  pnl_inr: number
}

export interface StressMatrixRow {
  iv_shock_pts: number
  iv_label: string
  cells: StressMatrixCell[]
}

export interface EvaluatedStrategyLeg {
  strike: number
  option_type: OptionType
  signed_qty: number
  entry_price: number
  live_ltp: number
  theo_price: number
  iv: number
  T: number
  delta: number
  gamma: number
  theta: number
  vega: number
  leg_mtm_pnl: number
}

export interface StrategyPayoffRequest {
  spot: number
  forward?: number
  T?: number
  expiry_date?: string
  is_expiry_day?: boolean
  confidence_level?: number
  daily_vol?: number
  annual_vol?: number
  legs: Array<{
    strike: number
    option_type: OptionType
    signed_qty: number
    entry_price?: number
    live_ltp?: number
    iv?: number
    days_to_expiry?: number
    time_to_expiry?: number
    expiry_date?: string
  }>
}

export interface StrategyPayoffResponse {
  spot: number
  forward: number
  time_to_expiry_years: number
  is_expiry_day: boolean
  net_delta: number
  net_gamma: number
  net_theta_daily: number
  net_vega: number
  mtm_value_inr: number
  unrealized_mtm_pnl: number
  max_profit: number
  max_loss: number
  net_max_profit: number
  net_max_loss: number
  unlimited_profit: boolean
  unlimited_loss: boolean
  breakeven_points: number[]
  net_breakeven_points: number[]
  confidence_level: number
  z_score?: number
  daily_vol: number
  expected_shock: number
  expected_move_1sigma: number
  lower_1sigma: number
  upper_1sigma: number
  delta_normal_var: number
  delta_gamma_var: number
  full_reval_var?: number
  gamma_var_addon: number
  upfront_buyer_premium: number
  short_premium_collected: number
  short_margin_inr: number
  estimated_nse_margin?: number
  estimated_sebi_margin: number
  sell_stt_inr: number
  nse_txn_charges_inr?: number
  sebi_turnover_fee_inr?: number
  stamp_duty_inr?: number
  brokerage_inr: number
  gst_inr?: number
  total_statutory_costs: number
  legs: EvaluatedStrategyLeg[]
  payoff_curve: StrategyPayoffCurvePoint[]
  stress_matrix: StressMatrixRow[]
}

export interface PortfolioVaRRequest {
  spot: number
  synthetic_future?: number
  positions: Omit<PortfolioPositionLeg, 'id'>[]
  risk_free_rate?: number
  annual_vol?: number
  confidence_level?: number
}

export interface PortfolioVaRResponse {
  spot: number
  mtm_value_inr: number
  delta: number
  gamma: number
  theta_daily_inr: number
  vega_1pct_inr: number
  rho_1pct_inr: number
  daily_vol: number
  expected_shock: number
  confidence_level: number
  delta_normal_var_inr: number
  delta_gamma_var_inr: number
  full_reval_var_inr?: number
}

export interface IngestChainResponse {
  symbol: string
  exchange: ExchangeCode
  display_name: string
  lot_size: number
  strike_step: number
  rows_inserted: number
  contracts_ingested: number
  spot_price: number
  synthetic_future?: number
  time_to_expiry_years?: number
  previous_close: number
  spot_change: number
  spot_change_pct: number
  is_positive: boolean
  atm_strike: number
  lower_strike: number
  upper_strike: number
  expiry_date: string
  available_expiries?: string[]
  realized_vol: number
  data_source: string
  source: string
  days_to_expiry: number
  captured_at: string
  last_updated_ist?: string
}

export interface StrikeOIBreakdown {
  strike: number
  strike_price: number
  call_ltp: number
  call_ltp_change?: number
  call_ltp_chg_pct?: number
  call_iv: number
  call_delta: number
  call_gamma: number
  call_theta: number
  call_vega: number
  call_oi: number
  call_oi_change: number
  call_oi_chg_pct?: number
  call_volume: number
  call_is_itm: boolean
  put_ltp: number
  put_ltp_change?: number
  put_ltp_chg_pct?: number
  put_iv: number
  put_delta: number
  put_gamma: number
  put_theta: number
  put_vega: number
  put_oi: number
  put_oi_change: number
  put_oi_chg_pct?: number
  put_volume: number
  put_is_itm: boolean
}

export interface ChainAnalyticsResponse {
  symbol: string
  exchange: ExchangeCode
  display_name: string
  lot_size: number
  strike_step: number
  market_status?: 'OPEN' | 'CLOSED' | string
  expiry_date: string
  available_expiries?: string[]
  spot_price: number
  synthetic_future?: number
  time_to_expiry_years?: number
  previous_close: number
  day_high?: number | null
  day_low?: number | null
  spot_change: number
  spot_change_pct: number
  is_positive: boolean
  atm_strike: number | null
  lower_strike: number | null
  upper_strike: number | null
  max_single_strike_oi: number
  realized_vol: number
  data_source: string
  total_put_oi: number
  total_call_oi: number
  total_put_oi_change: number
  total_call_oi_change: number
  oi_buildup_signal: string
  atm_iv: number
  atm_call_theta_lot: number
  atm_put_theta_lot: number
  buyer_regime: string
  pcr_oi: number
  max_call_oi_strike: number | null
  max_put_oi_strike: number | null
  captured_at?: string
  last_updated_ist?: string
  timestamp_ms?: number
  strikes_oi: StrikeOIBreakdown[]
}

export interface OptionChainAuditCheck {
  id: string
  label: string
  formula: string
  status: 'PASS' | 'WARN'
  observed: string
  threshold: string
}

export interface OptionChainAuditWarning {
  code: string
  severity: string
  message: string
  annualized_carry_pct?: number
  basis_pts?: number
  dte_days?: number
  divergence_pts?: number
}

export interface OptionChainAuditResponse {
  symbol: string
  status: 'PASS' | 'WARN'
  is_healthy: boolean
  spot_price: number
  synthetic_future: number
  basis: number
  dte_days: number
  annualized_implied_carry: number
  annualized_implied_carry_pct: number
  carry_skew_warning: boolean
  last_candle_close: number | null
  spot_candle_divergence: number | null
  atm_parity_residual?: number
  parity_base_warnings: number
  checks?: OptionChainAuditCheck[]
  warnings: OptionChainAuditWarning[]
}

export interface MarketStreamTickFrame {
  symbol: string
  exchange: ExchangeCode
  display_name: string
  lot_size: number
  strike_step: number
  market_status?: 'OPEN' | 'CLOSED' | string
  spot_price: number
  synthetic_future?: number
  time_to_expiry_years?: number
  previous_close: number
  day_high?: number | null
  day_low?: number | null
  spot_change: number
  spot_change_pct: number
  is_positive: boolean
  atm_strike: number
  lower_strike: number
  upper_strike: number
  max_single_strike_oi: number
  realized_vol: number
  pcr_oi: number
  max_call_oi_strike: number | null
  max_put_oi_strike: number | null
  total_call_oi: number
  total_put_oi: number
  total_call_oi_change: number
  total_put_oi_change: number
  oi_buildup_signal: string
  atm_iv: number
  atm_call_theta_lot: number
  atm_put_theta_lot: number
  buyer_regime: string
  expiry_date: string
  available_expiries?: string[]
  data_source: string
  last_updated_ist?: string
  timestamp_ms: number
  strikes_oi: StrikeOIBreakdown[]
}

export const API_BASE_URL: string = (
  (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() ||
  (import.meta.env.VITE_API_URL as string | undefined)?.trim() ||
  'http://localhost:8000'
).replace(/\/+$/, '')

export const WS_BASE_URL: string = (
  (import.meta.env.VITE_WS_BASE_URL as string | undefined)?.trim() ||
  (import.meta.env.VITE_WS_URL as string | undefined)?.trim() ||
  (import.meta.env.VITE_API_BASE_URL
    ? String(import.meta.env.VITE_API_BASE_URL).trim().replace(/^http/i, 'ws')
    : '') ||
  (import.meta.env.VITE_API_URL
    ? String(import.meta.env.VITE_API_URL).trim().replace(/^http/i, 'ws')
    : '') ||
  'ws://localhost:8000'
).replace(/\/+$/, '')

export function snapStrikeToStep(spot: number, strikeStep: number): number {
  const step = strikeStep > 0 ? strikeStep : 50
  return Math.round(spot / step) * step
}

export function snapStrikeToAtm(spot: number, symbol: IndexSymbol): number {
  const step = STRIKE_INTERVALS[symbol] ?? 50
  return snapStrikeToStep(spot, step)
}

export function isMarketOpenIstClient(now: Date = new Date()): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(now)
    const map: Record<string, string> = {}
    for (const p of parts) {
      map[p.type] = p.value
    }
    const wk = map.weekday ?? ''
    if (wk === 'Sat' || wk === 'Sun') return false
    const hh = Number(map.hour ?? 0)
    const mm = Number(map.minute ?? 0)
    const ss = Number(map.second ?? 0)
    const totalSec = hh * 3600 + mm * 60 + ss
    return totalSec >= 9 * 3600 + 15 * 60 && totalSec <= 15 * 3600 + 30 * 60
  } catch {
    return false
  }
}

export function formatIstTimestampWithSeconds(now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).formatToParts(now)
    const map: Record<string, string> = {}
    for (const p of parts) {
      map[p.type] = p.value
    }
    const dayPeriod = (map.dayPeriod ?? 'AM').toUpperCase()
    return `${map.day} ${map.month} ${map.year}, ${map.hour}:${map.minute}:${map.second} ${dayPeriod} IST`
  } catch {
    return ''
  }
}

import {
  buildCleanSpotAxis,
  computeTightPayoffYDomain,
  formatAxisINR,
  formatCompactINR,
  formatCompactNumber,
  formatINR,
  formatSignedCompactNumber,
  formatStrike,
} from '../utils/formatters'

export {
  buildCleanSpotAxis,
  computeTightPayoffYDomain,
  formatAxisINR,
  formatCompactINR,
  formatCompactNumber,
  formatINR,
  formatSignedCompactNumber,
  formatStrike,
}

export function formatSignedOiChangeWithPct(oiChange: number, oiChgPct?: number): string {
  const rounded = Math.round(oiChange)
  if (rounded === 0) return '—'
  const qtyStr = formatSignedCompactNumber(rounded)
  if (oiChgPct !== undefined && Number.isFinite(oiChgPct) && oiChgPct !== 0) {
    const pctPrefix = oiChgPct > 0 ? '+' : ''
    return `${qtyStr} (${pctPrefix}${oiChgPct.toFixed(2)}%)`
  }
  return qtyStr
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined && init?.body !== null
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: {
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })

  if (!response.ok) {
    let detail = `HTTP ${response.status}`
    try {
      const body = (await response.json()) as { detail?: string }
      if (body.detail) detail = body.detail
    } catch {
      // Fallback to HTTP status code
    }
    const error = new Error(detail) as Error & { status?: number }
    error.status = response.status
    throw error
  }

  return (await response.json()) as T
}

export const apiClient = {
  baseUrl: API_BASE_URL,

  getHealth: (): Promise<HealthResponse> => fetchJson<HealthResponse>('/health'),

  getIndices: (): Promise<IndexMetadata[]> => fetchJson<IndexMetadata[]>('/indices'),

  getMarketSpot: (symbol: string): Promise<MarketSpotResponse> =>
    fetchJson<MarketSpotResponse>(`/market/spot/${encodeURIComponent(symbol)}`),

  getLiveTick: (symbol: string): Promise<LiveTickResponse> =>
    fetchJson<LiveTickResponse>(`/market/live-tick/${encodeURIComponent(symbol)}`),

  getCandles: (
    symbol: string,
    interval: CandleInterval = '5m',
  ): Promise<IntradayCandlesResponse> =>
    fetchJson<IntradayCandlesResponse>(
      `/candles/${encodeURIComponent(symbol)}?interval=${encodeURIComponent(interval)}`,
    ),

  calculateGreeks: (payload: GreeksPricingRequest): Promise<GreeksPricingResponse> =>
    fetchJson<GreeksPricingResponse>('/pricing/greeks', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  calculatePortfolioVaR: (payload: PortfolioVaRRequest): Promise<PortfolioVaRResponse> =>
    fetchJson<PortfolioVaRResponse>('/risk/portfolio-var', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  calculateStrategyPayoff: (payload: StrategyPayoffRequest): Promise<StrategyPayoffResponse> =>
    fetchJson<StrategyPayoffResponse>('/risk/strategy-payoff', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  ingestOptionChain: (
    symbol: string,
    daysToExpiry?: number,
    expiry?: string,
  ): Promise<IngestChainResponse> => {
    const params = new URLSearchParams()
    if (daysToExpiry !== undefined) {
      params.set('days_to_expiry', String(daysToExpiry))
    }
    if (expiry && expiry.trim() !== '') {
      params.set('expiry', expiry.trim())
    }
    const qs = params.toString()
    return fetchJson<IngestChainResponse>(
      `/etl/ingest/${encodeURIComponent(symbol)}${qs ? `?${qs}` : ''}`,
      { method: 'POST' },
    )
  },

  getChainAnalytics: (symbol: string, expiry?: string): Promise<ChainAnalyticsResponse> => {
    const qs =
      expiry && expiry.trim() !== '' ? `?expiry=${encodeURIComponent(expiry.trim())}` : ''
    return fetchJson<ChainAnalyticsResponse>(`/analytics/${encodeURIComponent(symbol)}${qs}`)
  },

  getAudit: (symbol: string, expiry?: string): Promise<OptionChainAuditResponse> => {
    const qs =
      expiry && expiry.trim() !== '' ? `?expiry=${encodeURIComponent(expiry.trim())}` : ''
    return fetchJson<OptionChainAuditResponse>(`/audit/${encodeURIComponent(symbol)}${qs}`)
  },
}
