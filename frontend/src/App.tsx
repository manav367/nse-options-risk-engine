import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, BarChart3, Calculator, ShieldAlert } from 'lucide-react'
import {
  NSE_LOT_SIZES,
  apiClient,
  snapStrikeToAtm,
  type ChainAnalyticsResponse,
  type GreeksPricingResponse,
  type IndexSymbol,
  type PortfolioPositionLeg,
  type PortfolioVaRResponse,
} from './api/client'
import { OptionChainTab } from './components/OptionChainTab'
import { OptionPricerTab, type PricerFormState } from './components/OptionPricerTab'
import { PortfolioVarTab } from './components/PortfolioVarTab'

type WorkspaceTab = 'pricer' | 'portfolio' | 'chain'

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('pricer')
  const [symbol, setSymbol] = useState<IndexSymbol>('NIFTY')
  const [etlDte, setEtlDte] = useState<number>(7)

  const [healthStatus, setHealthStatus] = useState<'checking' | 'online' | 'offline'>('checking')
  const [engineVersion, setEngineVersion] = useState<string>('0.1.0')
  const [errorBanner, setErrorBanner] = useState<string | null>(null)

  // Tab 1: Option Pricer & Payoff state
  const [pricerForm, setPricerForm] = useState<PricerFormState>({
    spot: 24200,
    strike: 24200,
    days_to_expiry: 7,
    volatility: 0.145,
    risk_free_rate: 0.068,
    option_type: 'CE',
    market_price: '',
  })
  const [greeksResult, setGreeksResult] = useState<GreeksPricingResponse | null>(null)
  const [pricerLoading, setPricerLoading] = useState<boolean>(false)

  // Tab 2: Portfolio & Delta-Gamma VaR state (Pre-loaded with Short 2-Lot NIFTY ATM Straddle: -130 CE & -130 PE)
  const [portfolioSpot, setPortfolioSpot] = useState<number>(24200)
  const [annualVol, setAnnualVol] = useState<number>(0.145)
  const [legs, setLegs] = useState<PortfolioPositionLeg[]>([
    {
      id: 'straddle-ce',
      strike: 24200,
      days_to_expiry: 7,
      option_type: 'CE',
      quantity: -130,
      iv: 0.145,
    },
    {
      id: 'straddle-pe',
      strike: 24200,
      days_to_expiry: 7,
      option_type: 'PE',
      quantity: -130,
      iv: 0.145,
    },
  ])
  const [varResult, setVarResult] = useState<PortfolioVaRResponse | null>(null)
  const [varLoading, setVarLoading] = useState<boolean>(false)

  // Tab 3: NSE Option Chain & SQL Analytics state
  const [analytics, setAnalytics] = useState<ChainAnalyticsResponse | null>(null)
  const [etlLoading, setEtlLoading] = useState<boolean>(false)

  const etlDteRef = useRef<number>(etlDte)
  etlDteRef.current = etlDte
  const initialMountRef = useRef<boolean>(true)

  const runEtlAndSync = useCallback(
    async (targetSymbol: IndexSymbol, targetDte: number, resetPortfolioStraddle: boolean) => {
      setEtlLoading(true)
      setErrorBanner(null)
      try {
        const health = await apiClient.getHealth()
        setHealthStatus('online')
        setEngineVersion(health.version)

        const ingestRes = await apiClient.ingestOptionChain(targetSymbol, targetDte)
        const chainRes = await apiClient.getChainAnalytics(targetSymbol)

        const liveSpot = chainRes.spot_price || ingestRes.spot_price
        const liveVol = chainRes.realized_vol || ingestRes.realized_vol || 0.145
        const atmStrike = snapStrikeToAtm(liveSpot, targetSymbol)
        const twoLots = NSE_LOT_SIZES[targetSymbol] * 2

        setAnalytics(chainRes)

        // Synchronize Option Pricer inputs to live yfinance spot, ATM strike & realized vol
        setPricerForm((prev) => ({
          ...prev,
          spot: liveSpot,
          strike: atmStrike,
          days_to_expiry: targetDte,
          volatility: liveVol,
        }))

        // Synchronize Portfolio Spot & benchmark vol (and re-center 2-lot ATM straddle on symbol switch / sync)
        setPortfolioSpot(liveSpot)
        setAnnualVol(liveVol)
        if (resetPortfolioStraddle) {
          setLegs([
            {
              id: crypto.randomUUID(),
              strike: atmStrike,
              days_to_expiry: targetDte,
              option_type: 'CE',
              quantity: -twoLots,
              iv: liveVol,
            },
            {
              id: crypto.randomUUID(),
              strike: atmStrike,
              days_to_expiry: targetDte,
              option_type: 'PE',
              quantity: -twoLots,
              iv: liveVol,
            },
          ])
        }
      } catch (err) {
        setHealthStatus('offline')
        setErrorBanner(
          err instanceof Error
            ? `FastAPI backend unreachable at ${apiClient.baseUrl} (${err.message}). Run: uvicorn app.main:app --port 8000`
            : 'Unable to reach FastAPI backend.',
        )
      } finally {
        setEtlLoading(false)
      }
    },
    [],
  )

  useEffect(() => {
    const isInitial = initialMountRef.current
    initialMountRef.current = false
    // Keep pre-loaded Short 2-Lot (-130) straddle intact on initial load while syncing live spot;
    // re-center straddle legs whenever user actively switches between NIFTY and BANKNIFTY.
    void runEtlAndSync(symbol, etlDteRef.current, !isInitial)
  }, [symbol, runEtlAndSync])

  // Poll /health every 3s when offline so dashboard recovers automatically
  useEffect(() => {
    if (healthStatus !== 'offline') return
    const timer = window.setInterval(() => {
      void runEtlAndSync(symbol, etlDteRef.current, false)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [healthStatus, symbol, runEtlAndSync])

  // Evaluate Tab 1 Option Pricer Greeks
  useEffect(() => {
    if (healthStatus !== 'online') return
    let cancelled = false
    const run = async () => {
      setPricerLoading(true)
      try {
        const parsedMkt =
          pricerForm.market_price.trim() !== '' ? Number(pricerForm.market_price) : undefined
        const res = await apiClient.calculateGreeks({
          spot: pricerForm.spot,
          strike: pricerForm.strike,
          days_to_expiry: pricerForm.days_to_expiry,
          risk_free_rate: pricerForm.risk_free_rate,
          volatility: parsedMkt !== undefined && parsedMkt > 0 ? undefined : pricerForm.volatility,
          market_price: parsedMkt !== undefined && parsedMkt > 0 ? parsedMkt : undefined,
          option_type: pricerForm.option_type,
        })
        if (!cancelled) setGreeksResult(res)
      } catch {
        // Surfaced via connection status
      } finally {
        if (!cancelled) setPricerLoading(false)
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [healthStatus, pricerForm])

  // Evaluate Tab 2 Portfolio Greeks & Delta-Gamma VaR
  useEffect(() => {
    if (healthStatus !== 'online') return
    if (legs.length === 0) {
      setVarResult(null)
      return
    }
    let cancelled = false
    const run = async () => {
      setVarLoading(true)
      try {
        const res = await apiClient.calculatePortfolioVaR({
          spot: portfolioSpot,
          positions: legs.map(({ strike, days_to_expiry, option_type, quantity, iv }) => ({
            strike,
            days_to_expiry,
            option_type,
            quantity,
            iv,
          })),
          risk_free_rate: 0.068,
          annual_vol: annualVol,
          confidence_level: 0.99,
        })
        if (!cancelled) setVarResult(res)
      } catch {
        // Surfaced via connection status
      } finally {
        if (!cancelled) setVarLoading(false)
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [healthStatus, portfolioSpot, annualVol, legs])

  const navTabs: Array<{ id: WorkspaceTab; label: string; icon: typeof Calculator }> = [
    { id: 'pricer', label: 'Option Pricer & Payoff', icon: Calculator },
    { id: 'portfolio', label: 'Portfolio & Delta-Gamma VaR', icon: ShieldAlert },
    { id: 'chain', label: 'NSE Option Chain & SQL Analytics', icon: BarChart3 },
  ]

  return (
    <div className="min-h-screen bg-[#050810] text-slate-200 flex flex-col">
      {/* Top Institutional Navigation Header */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#070c18]/95 backdrop-blur-md">
        <div className="mx-auto max-w-[1600px] px-4 pt-3 pb-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Brand Title */}
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-cyan-500/30 bg-cyan-500/15 text-cyan-400">
                <Activity className="h-5 w-5" />
              </div>
              <div>
                <div className="flex items-center gap-2.5">
                  <h1 className="text-sm sm:text-base font-semibold tracking-wide text-slate-100">
                    NSE Options Pricing &amp; Portfolio Risk Terminal
                  </h1>
                  <span className="hidden sm:inline-block rounded border border-slate-700 bg-slate-800/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                    BSM · r=6.80% · 252d
                  </span>
                </div>
                <p className="font-mono text-[11px] text-slate-400">
                  {symbol} Spot:{' '}
                  <span className="text-cyan-300 font-semibold tabular-nums">
                    {analytics
                      ? analytics.spot_price.toLocaleString('en-IN', { minimumFractionDigits: 2 })
                      : '—'}
                  </span>
                  {analytics ? ` · ${analytics.data_source}` : ''}
                </p>
              </div>
            </div>

            {/* Right Controls: Symbol Selector & FastAPI Connection Status Pill */}
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex rounded-lg border border-slate-800 bg-slate-900/90 p-0.5 font-mono text-xs">
                {(['NIFTY', 'BANKNIFTY'] as const).map((sym) => (
                  <button
                    key={sym}
                    type="button"
                    disabled={etlLoading}
                    onClick={() => setSymbol(sym)}
                    className={`rounded-md px-3 py-1.5 font-semibold transition cursor-pointer disabled:opacity-60 ${
                      symbol === sym
                        ? 'border border-cyan-500/40 bg-cyan-500/20 text-cyan-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {sym}{' '}
                    <span className="text-[10px] font-normal opacity-75">
                      ({NSE_LOT_SIZES[sym]})
                    </span>
                  </button>
                ))}
              </div>

              <div
                className={`flex items-center gap-2 rounded-full border px-3 py-1 font-mono text-xs ${
                  healthStatus === 'online'
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                    : healthStatus === 'checking'
                      ? 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                      : 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    healthStatus === 'online'
                      ? 'bg-emerald-400 animate-pulse'
                      : healthStatus === 'checking'
                        ? 'bg-amber-400'
                        : 'bg-rose-500'
                  }`}
                />
                {healthStatus === 'online'
                  ? `API ONLINE · v${engineVersion}`
                  : healthStatus === 'checking'
                    ? 'CONNECTING...'
                    : 'API OFFLINE'}
              </div>
            </div>
          </div>

          {/* 3 Workspace Navigation Tabs */}
          <nav className="flex gap-1 overflow-x-auto">
            {navTabs.map((tab) => {
              const Icon = tab.icon
              const isActive = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-semibold tracking-wide whitespace-nowrap transition cursor-pointer ${
                    isActive
                      ? 'border-cyan-400 text-cyan-300 bg-cyan-500/5'
                      : 'border-transparent text-slate-400 hover:text-slate-200 hover:border-slate-700'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {tab.label}
                </button>
              )
            })}
          </nav>
        </div>
      </header>

      {/* Connection Alert Banner */}
      {errorBanner && (
        <div className="mx-auto max-w-[1600px] w-full px-4 pt-3">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-rose-500/40 bg-rose-950/40 px-4 py-2.5 text-xs text-rose-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0" />
              <span>{errorBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => void runEtlAndSync(symbol, etlDte, false)}
              className="rounded border border-rose-400/40 px-2.5 py-1 font-mono text-[11px] hover:bg-rose-500/20 cursor-pointer"
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {/* Active Workspace Tab Content */}
      <main className="mx-auto max-w-[1600px] w-full flex-1 px-4 py-4">
        {activeTab === 'pricer' && (
          <OptionPricerTab
            symbol={symbol}
            form={pricerForm}
            onChange={(patch) => setPricerForm((prev) => ({ ...prev, ...patch }))}
            greeks={greeksResult}
            loading={pricerLoading}
          />
        )}

        {activeTab === 'portfolio' && (
          <PortfolioVarTab
            symbol={symbol}
            portfolioSpot={portfolioSpot}
            onSpotChange={setPortfolioSpot}
            annualVol={annualVol}
            onAnnualVolChange={setAnnualVol}
            legs={legs}
            onLegsChange={setLegs}
            varResult={varResult}
            loading={varLoading}
          />
        )}

        {activeTab === 'chain' && (
          <OptionChainTab
            symbol={symbol}
            dte={etlDte}
            onDteChange={setEtlDte}
            analytics={analytics}
            loading={etlLoading}
            onRunEtl={() => void runEtlAndSync(symbol, etlDte, true)}
          />
        )}
      </main>
    </div>
  )
}
