export type OptionType = 'CE' | 'PE'
export type IndexSymbol = 'NIFTY' | 'BANKNIFTY'

export interface HealthResponse {
  status: string
  version: string
}

export interface MarketSpotResponse {
  symbol: string
  ticker: string
  spot_price: number
  realized_vol: number
  yfinance_live: boolean
}

export interface LiveTickResponse {
  symbol: string
  spot_price: number
  atm_strike: number
  lower_strike: number
  upper_strike: number
  data_source: string
  timestamp: string
}

export interface GreeksPricingRequest {
  spot: number
  strike: number
  days_to_expiry: number
  volatility?: number
  risk_free_rate?: number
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
  strike: number
  days_to_expiry: number
  option_type: OptionType
  quantity: number
  iv?: number
}

export interface PortfolioVaRRequest {
  spot: number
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
}

export interface IngestChainResponse {
  symbol: string
  rows_inserted: number
  contracts_ingested: number
  spot_price: number
  atm_strike: number
  lower_strike: number
  upper_strike: number
  expiry_date: string
  realized_vol: number
  data_source: string
  source: string
  days_to_expiry: number
  captured_at: string
}

export interface StrikeOIBreakdown {
  strike: number
  strike_price: number
  call_ltp: number
  call_iv: number
  call_delta: number
  call_oi: number
  call_is_itm: boolean
  put_ltp: number
  put_iv: number
  put_delta: number
  put_oi: number
  put_is_itm: boolean
}

export interface ChainAnalyticsResponse {
  symbol: string
  expiry_date: string
  spot_price: number
  atm_strike: number | null
  lower_strike: number | null
  upper_strike: number | null
  max_single_strike_oi: number
  realized_vol: number
  data_source: string
  total_put_oi: number
  total_call_oi: number
  pcr_oi: number
  max_call_oi_strike: number | null
  max_put_oi_strike: number | null
  captured_at: string
  strikes_oi: StrikeOIBreakdown[]
}

export const API_BASE_URL: string =
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? 'http://127.0.0.1:8000'

export const NSE_LOT_SIZES: Record<IndexSymbol, number> = {
  NIFTY: 65,
  BANKNIFTY: 30,
}

export const STRIKE_INTERVALS: Record<IndexSymbol, number> = {
  NIFTY: 50,
  BANKNIFTY: 100,
}

export function snapStrikeToAtm(spot: number, symbol: IndexSymbol): number {
  const step = STRIKE_INTERVALS[symbol]
  return Math.round(spot / step) * step
}

export function formatINR(value: number): string {
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toFixed(2)} Cr`
  if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(2)} L`
  return `${sign}₹${abs.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}

export function formatCompactNumber(value: number): string {
  if (value >= 1e7) return `${(value / 1e7).toFixed(2)}Cr`
  if (value >= 1e5) return `${(value / 1e5).toFixed(1)}L`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return String(value)
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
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

  getMarketSpot: (symbol: string): Promise<MarketSpotResponse> =>
    fetchJson<MarketSpotResponse>(`/market/spot/${encodeURIComponent(symbol)}`),

  getLiveTick: (symbol: string): Promise<LiveTickResponse> =>
    fetchJson<LiveTickResponse>(`/market/live-tick/${encodeURIComponent(symbol)}`),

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

  ingestOptionChain: (symbol: string, daysToExpiry?: number): Promise<IngestChainResponse> => {
    const query =
      daysToExpiry !== undefined
        ? `?days_to_expiry=${encodeURIComponent(String(daysToExpiry))}`
        : ''
    return fetchJson<IngestChainResponse>(`/etl/ingest/${encodeURIComponent(symbol)}${query}`, {
      method: 'POST',
    })
  },

  getChainAnalytics: (symbol: string): Promise<ChainAnalyticsResponse> =>
    fetchJson<ChainAnalyticsResponse>(`/analytics/${encodeURIComponent(symbol)}`),
}
