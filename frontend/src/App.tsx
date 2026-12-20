import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  BarChart3,
  Calculator,
  CheckCircle2,
  ChevronDown,
  ShieldAlert,
} from 'lucide-react'
import {
  DEFAULT_INDEX_CONFIGS,
  ORDERED_INDEX_SYMBOLS,
  WS_BASE_URL,
  apiClient,
  formatINR,
  formatIndexDropdownLabel,
  formatStrike,
  isMarketOpenIstClient,
  snapStrikeToStep,
  type ChainAnalyticsResponse,
  type GreeksPricingResponse,
  type IndexMetadata,
  type IndexSymbol,
  type MarketStreamTickFrame,
  type PortfolioPositionLeg,
  type StrategyPayoffResponse,
} from './api/client'
import { DeltaPsiLogo } from './components/DeltaPsiLogo'
import { OptionChainTab, type QuickTradeOrder } from './components/OptionChainTab'
import {
  OptionPricerTab,
  type PricerFormState,
} from './components/OptionPricerTab'
import { PortfolioVarTab } from './components/PortfolioVarTab'

type WorkspaceTab = 'pricer' | 'portfolio' | 'chain'

interface ToastNotification {
  id: number
  side: 'BUY' | 'SELL'
  message: string
}

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('chain')
  const [symbol, setSymbol] = useState<IndexSymbol>('NIFTY')
  const [selectedExpiry, setSelectedExpiry] = useState<string>('')
  const [availableExpiries, setAvailableExpiries] = useState<string[]>([])
  const [indexRegistry, setIndexRegistry] =
    useState<Record<IndexSymbol, IndexMetadata>>(DEFAULT_INDEX_CONFIGS)

  const activeIndexMeta: IndexMetadata = indexRegistry[symbol] ?? DEFAULT_INDEX_CONFIGS[symbol]

  const [healthStatus, setHealthStatus] = useState<'checking' | 'online' | 'offline'>('checking')
  const [wsConnected, setWsConnected] = useState<boolean>(false)
  const [marketStatus, setMarketStatus] = useState<'OPEN' | 'CLOSED'>(() =>
    isMarketOpenIstClient() ? 'OPEN' : 'CLOSED',
  )
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const [toast, setToast] = useState<ToastNotification | null>(null)

  // Real-time Spot, Synthetic Futures (F), Exact T (years), & Previous-Close Benchmark state
  const [liveSpot, setLiveSpot] = useState<number>(DEFAULT_INDEX_CONFIGS.NIFTY.fallback_spot)
  const [liveTickMs, setLiveTickMs] = useState<number>(() => Date.now())
  const [syntheticFuture, setSyntheticFuture] = useState<number>(
    DEFAULT_INDEX_CONFIGS.NIFTY.fallback_spot,
  )
  const [timeToExpiryYears, setTimeToExpiryYears] = useState<number>(7 / 365)
  const [previousClose, setPreviousClose] = useState<number>(
    DEFAULT_INDEX_CONFIGS.NIFTY.fallback_spot,
  )
  const [spotChange, setSpotChange] = useState<number>(0)
  const [spotChangePct, setSpotChangePct] = useState<number>(0)
  const [isPositive, setIsPositive] = useState<boolean>(true)

  // Tab 1: Option Pricer & Payoff state
  const [pricerForm, setPricerForm] = useState<PricerFormState>({
    spot: DEFAULT_INDEX_CONFIGS.NIFTY.fallback_spot,
    strike: DEFAULT_INDEX_CONFIGS.NIFTY.fallback_spot,
    days_to_expiry: 7,
    volatility: 0.145,
    risk_free_rate: 0.068,
    dividend_yield: 0.012,
    pricing_model: 'black_scholes',
    option_type: 'CE',
    market_price: '',
  })
  const [pricerSpotLocked, setPricerSpotLocked] = useState<boolean>(false)
  const [pricerDteLocked, setPricerDteLocked] = useState<boolean>(false)
  const [pricerVolLocked, setPricerVolLocked] = useState<boolean>(false)
  const [greeksState, setGreeksState] = useState<{
    key: string
    data: GreeksPricingResponse
  } | null>(null)
  const [pricerLoading, setPricerLoading] = useState<boolean>(false)

  // Tab 2: Portfolio & Delta-Gamma VaR state (Default 1-Lot Short ATM Straddle)
  const [portfolioSpot, setPortfolioSpot] = useState<number>(
    DEFAULT_INDEX_CONFIGS.NIFTY.fallback_spot,
  )
  const [portfolioSpotLocked, setPortfolioSpotLocked] = useState<boolean>(false)
  const [portfolioVolLocked, setPortfolioVolLocked] = useState<boolean>(false)
  const [annualVol, setAnnualVol] = useState<number>(0.145)
  const [confidenceLevel, setConfidenceLevel] = useState<0.95 | 0.99>(0.99)
  const [legs, setLegs] = useState<PortfolioPositionLeg[]>([
    {
      id: 'straddle-ce',
      side: 'SELL',
      lots: 1,
      strike: DEFAULT_INDEX_CONFIGS.NIFTY.fallback_spot,
      days_to_expiry: 7,
      option_type: 'CE',
      quantity: -DEFAULT_INDEX_CONFIGS.NIFTY.lot_size,
      entry_price: 185,
      live_ltp: 185,
      iv: 0.145,
    },
    {
      id: 'straddle-pe',
      side: 'SELL',
      lots: 1,
      strike: DEFAULT_INDEX_CONFIGS.NIFTY.fallback_spot,
      days_to_expiry: 7,
      option_type: 'PE',
      quantity: -DEFAULT_INDEX_CONFIGS.NIFTY.lot_size,
      entry_price: 185,
      live_ltp: 185,
      iv: 0.145,
    },
  ])
  const [strategyResult, setStrategyResult] = useState<StrategyPayoffResponse | null>(null)
  const [varLoading, setVarLoading] = useState<boolean>(false)

  // Tab 3: Option Chain & Market Pulse state
  const [analytics, setAnalytics] = useState<ChainAnalyticsResponse | null>(null)

  const activeTabRef = useRef<WorkspaceTab>(activeTab)
  activeTabRef.current = activeTab
  const pricerLockedRef = useRef<boolean>(pricerSpotLocked)
  pricerLockedRef.current = pricerSpotLocked
  const portfolioLockedRef = useRef<boolean>(portfolioSpotLocked)
  portfolioLockedRef.current = portfolioSpotLocked
  const calibratedChainKeyRef = useRef<string | null>(null)
  const pricerOptionTypeRef = useRef<'CE' | 'PE'>(pricerForm.option_type)
  pricerOptionTypeRef.current = pricerForm.option_type
  const toastTimerRef = useRef<number | undefined>(undefined)

  // Hydrate centralized 6-index metadata dynamically from GET /indices
  useEffect(() => {
    let active = true
    const loadIndices = async () => {
      try {
        const list = await apiClient.getIndices()
        if (!active || !Array.isArray(list) || list.length === 0) return
        setIndexRegistry((prev) => {
          const next = { ...prev }
          for (const item of list) {
            if (item.symbol in next) {
              next[item.symbol] = item
            }
          }
          return next
        })
      } catch {
        // Uses DEFAULT_INDEX_CONFIGS until backend comes online
      }
    }
    void loadIndices()
    return () => {
      active = false
    }
  }, [])

  const showToast = (side: 'BUY' | 'SELL', message: string) => {
    if (toastTimerRef.current !== undefined) {
      window.clearTimeout(toastTimerRef.current)
    }
    setToast({ id: Date.now(), side, message })
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null)
    }, 3600)
  }

  const handleTabSwitch = (nextTab: WorkspaceTab) => {
    if (nextTab === 'pricer' && !pricerSpotLocked) {
      setPricerForm((prev) => (prev.spot === liveSpot ? prev : { ...prev, spot: liveSpot }))
    } else if (nextTab === 'portfolio' && !portfolioSpotLocked) {
      setPortfolioSpot((prev) => (prev === liveSpot ? prev : liveSpot))
    }
    setActiveTab(nextTab)
  }

  const handleSymbolSwitch = (nextSym: IndexSymbol) => {
    if (nextSym === symbol) return
    const nextMeta = indexRegistry[nextSym] ?? DEFAULT_INDEX_CONFIGS[nextSym]
    const seedSpot = nextMeta.fallback_spot
    const seedAtm = snapStrikeToStep(seedSpot, nextMeta.strike_step)

    calibratedChainKeyRef.current = null
    setSelectedExpiry('')
    setAvailableExpiries([])
    setPricerSpotLocked(false)
    setPricerDteLocked(false)
    setPricerVolLocked(false)
    setPortfolioSpotLocked(false)
    setPortfolioVolLocked(false)
    setAnalytics(null)
    setLiveSpot(seedSpot)
    setSyntheticFuture(seedSpot)
    setTimeToExpiryYears(7 / 365)
    setPreviousClose(seedSpot)
    setSpotChange(0)
    setSpotChangePct(0)
    setIsPositive(true)

    setPricerForm((prevForm) => ({
      ...prevForm,
      spot: seedSpot,
      strike: seedAtm,
      market_price: '',
    }))
    setPortfolioSpot(seedSpot)
    setLegs([
      {
        id: crypto.randomUUID(),
        side: 'SELL',
        lots: 1,
        strike: seedAtm,
        days_to_expiry: 7,
        option_type: 'CE',
        quantity: -nextMeta.lot_size,
        entry_price: 150,
        live_ltp: 150,
        iv: annualVol,
      },
      {
        id: crypto.randomUUID(),
        side: 'SELL',
        lots: 1,
        strike: seedAtm,
        days_to_expiry: 7,
        option_type: 'PE',
        quantity: -nextMeta.lot_size,
        entry_price: 150,
        live_ltp: 150,
        iv: annualVol,
      },
    ])
    setSymbol(nextSym)
  }

  const handleExpirySwitch = (nextExp: string) => {
    if (nextExp === selectedExpiry) return
    calibratedChainKeyRef.current = null
    setPricerSpotLocked(false)
    setPricerDteLocked(false)
    setPricerVolLocked(false)
    setPortfolioSpotLocked(false)
    setPortfolioVolLocked(false)
    setSelectedExpiry(nextExp)
  }

  const resetPricerToLiveMarket = () => {
    const step = analytics?.strike_step || activeIndexMeta.strike_step
    const atm = snapStrikeToStep(liveSpot, step)
    const syncedDte = Number(Math.max(timeToExpiryYears * 365, 0.01).toFixed(2))
    const baseIv =
      analytics?.atm_iv && analytics.atm_iv > 0
        ? Number((analytics.atm_iv / 100).toFixed(4))
        : analytics?.realized_vol || 0.145

    setPricerSpotLocked(false)
    setPricerDteLocked(false)
    setPricerVolLocked(false)
    setPricerForm((prev) => ({
      ...prev,
      spot: liveSpot,
      strike: atm,
      days_to_expiry: syncedDte,
      volatility: baseIv,
      pricing_model: 'black_scholes',
      risk_free_rate: 0.068,
      dividend_yield: 0.012,
      market_price: '',
    }))
  }

  const resetPortfolioToLiveMarket = () => {
    const baseIv =
      analytics?.atm_iv && analytics.atm_iv > 0
        ? Number((analytics.atm_iv / 100).toFixed(4))
        : analytics?.realized_vol || 0.145
    setPortfolioSpotLocked(false)
    setPortfolioVolLocked(false)
    setPortfolioSpot(liveSpot)
    setAnnualVol(baseIv)
    if (analytics?.strikes_oi && analytics.strikes_oi.length > 0) {
      setLegs((prevLegs) =>
        prevLegs.map((leg) => {
          const row = analytics.strikes_oi.find((r) => r.strike_price === leg.strike)
          if (!row) return leg
          const liveLtp = leg.option_type === 'CE' ? row.call_ltp : row.put_ltp
          const liveIv = leg.option_type === 'CE' ? row.call_iv : row.put_iv
          return {
            ...leg,
            live_ltp: liveLtp > 0 ? liveLtp : leg.live_ltp,
            iv: liveIv > 0 ? Number(liveIv.toFixed(4)) : leg.iv,
            time_to_expiry: timeToExpiryYears,
            days_to_expiry: Number((timeToExpiryYears * 365).toFixed(2)),
          }
        }),
      )
    }
  }

  const handleQuickTrade = (order: QuickTradeOrder) => {
    const lotSize = analytics?.lot_size || activeIndexMeta.lot_size
    const syncedDte = Number((timeToExpiryYears * 365).toFixed(2))
    const activeExp = analytics?.expiry_date || selectedExpiry || undefined
    const cleanIv =
      order.iv > 0
        ? Number(order.iv.toFixed(4))
        : Number((annualVol || 0.145).toFixed(4))

    setLegs((prev) => {
      const existingIdx = prev.findIndex(
        (l) =>
          l.side === order.side &&
          l.option_type === order.optionType &&
          l.strike === order.strike,
      )
      if (existingIdx >= 0) {
        return prev.map((item, idx) => {
          if (idx !== existingIdx) return item
          const nextLots = item.lots + 1
          const nextAvgEntry = Number(
            ((item.entry_price * item.lots + order.ltp) / nextLots).toFixed(2),
          )
          return {
            ...item,
            lots: nextLots,
            quantity: (order.side === 'BUY' ? 1 : -1) * nextLots * lotSize,
            entry_price: nextAvgEntry,
            live_ltp: order.ltp,
            iv: cleanIv,
            days_to_expiry: syncedDte,
            time_to_expiry: timeToExpiryYears,
            expiry_date: activeExp,
          }
        })
      }
      return [
        ...prev,
        {
          id: crypto.randomUUID(),
          side: order.side,
          lots: 1,
          strike: order.strike,
          days_to_expiry: syncedDte,
          time_to_expiry: timeToExpiryYears,
          expiry_date: activeExp,
          option_type: order.optionType,
          quantity: (order.side === 'BUY' ? 1 : -1) * lotSize,
          entry_price: order.ltp,
          live_ltp: order.ltp,
          iv: cleanIv,
        },
      ]
    })

    showToast(
      order.side,
      `${order.side} 1 Lot (${lotSize}) ${symbol} ${order.strike.toLocaleString('en-IN')} ${order.optionType} @ ₹${order.ltp.toFixed(2)}`,
    )
  }

  // Lightweight health check probe
  useEffect(() => {
    let active = true
    const checkHealth = async () => {
      try {
        const health = await apiClient.getHealth()
        if (!active) return
        setHealthStatus('online')
        if (health.market_status === 'OPEN' || health.market_status === 'CLOSED') {
          setMarketStatus(health.market_status)
        }
        setErrorBanner(null)
      } catch {
        if (!active) return
        setHealthStatus('offline')
      }
    }
    void checkHealth()
    const timer = window.setInterval(() => {
      setMarketStatus((prev) => {
        const openNow = isMarketOpenIstClient()
        if (!openNow && prev === 'OPEN') return 'CLOSED'
        return prev
      })
      void checkHealth()
    }, 15000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  // Single clean 250ms WebSocket market stream (/ws/market/{symbol}?expiry=...) with 1s auto-reconnect
  useEffect(() => {
    let disposed = false
    let ws: WebSocket | null = null
    let reconnectTimer: number | undefined

    const connect = () => {
      if (disposed) return
      const expiryQuery =
        selectedExpiry.trim() !== ''
          ? `?expiry=${encodeURIComponent(selectedExpiry.trim())}`
          : ''
      const socket = new WebSocket(
        `${WS_BASE_URL}/ws/market/${encodeURIComponent(symbol)}${expiryQuery}`,
      )
      ws = socket

      socket.onopen = () => {
        if (disposed) return
        setWsConnected(true)
        setHealthStatus('online')
        setErrorBanner(null)
      }

      socket.onmessage = (event) => {
        if (disposed) return
        try {
          const frame = JSON.parse(String(event.data)) as MarketStreamTickFrame
          if (frame.symbol !== symbol) return

          const meta = indexRegistry[symbol] ?? DEFAULT_INDEX_CONFIGS[symbol]
          const step = frame.strike_step || meta.strike_step
          const lotSize = frame.lot_size || meta.lot_size
          const prevCloseVal =
            frame.previous_close > 0 ? frame.previous_close : frame.spot_price

          const liveSf =
            frame.synthetic_future && frame.synthetic_future > 0
              ? frame.synthetic_future
              : frame.spot_price
          const liveTte =
            frame.time_to_expiry_years && frame.time_to_expiry_years > 0
              ? frame.time_to_expiry_years
              : 7 / 365

          setLiveSpot(frame.spot_price)
          setLiveTickMs(
            typeof frame.timestamp_ms === 'number' && frame.timestamp_ms > 0
              ? frame.timestamp_ms
              : Date.now(),
          )
          setSyntheticFuture(liveSf)
          setTimeToExpiryYears(liveTte)
          setPreviousClose(prevCloseVal)
          setSpotChange(frame.spot_change)
          setSpotChangePct(frame.spot_change_pct)
          setIsPositive(
            typeof frame.is_positive === 'boolean'
              ? frame.is_positive
              : frame.spot_price >= prevCloseVal,
          )
          if (frame.market_status === 'OPEN' || frame.market_status === 'CLOSED') {
            setMarketStatus(frame.market_status)
          } else {
            setMarketStatus(isMarketOpenIstClient() ? 'OPEN' : 'CLOSED')
          }
          if (Array.isArray(frame.available_expiries) && frame.available_expiries.length > 0) {
            setAvailableExpiries(frame.available_expiries)
          } else if (frame.expiry_date) {
            setAvailableExpiries((prev) =>
              prev.includes(frame.expiry_date) ? prev : [frame.expiry_date, ...prev],
            )
          }
          setAnalytics(frame)

          const chainKey = `${symbol}::${frame.expiry_date || ''}`
          const isFirstFrameForChain = calibratedChainKeyRef.current !== chainKey
          if (isFirstFrameForChain) {
            calibratedChainKeyRef.current = chainKey
            const atm = snapStrikeToStep(frame.spot_price, step)
            const syncedDte = Number(Math.max(liveTte * 365, 0.01).toFixed(2))
            const atmRow = frame.strikes_oi?.find((r) => r.strike_price === atm)
            const baseRv =
              frame.atm_iv && frame.atm_iv > 0
                ? Number((frame.atm_iv / 100).toFixed(4))
                : frame.realized_vol || 0.145
            const ceAtmIv =
              atmRow && atmRow.call_iv > 0 ? Number(atmRow.call_iv.toFixed(4)) : baseRv
            const peAtmIv =
              atmRow && atmRow.put_iv > 0 ? Number(atmRow.put_iv.toFixed(4)) : baseRv
            const ceAtmLtp = atmRow && atmRow.call_ltp > 0 ? atmRow.call_ltp : 150
            const peAtmLtp = atmRow && atmRow.put_ltp > 0 ? atmRow.put_ltp : 150

            setPricerForm((prevForm) => ({
              ...prevForm,
              spot: frame.spot_price,
              strike: atm,
              days_to_expiry: syncedDte,
              volatility: baseRv,
              market_price: '',
            }))
            setAnnualVol(baseRv)
            setPortfolioSpot(frame.spot_price)
            setLegs([
              {
                id: crypto.randomUUID(),
                side: 'SELL',
                lots: 1,
                strike: atm,
                days_to_expiry: syncedDte,
                time_to_expiry: liveTte,
                expiry_date: frame.expiry_date || undefined,
                option_type: 'CE',
                quantity: -lotSize,
                entry_price: ceAtmLtp,
                live_ltp: ceAtmLtp,
                iv: ceAtmIv,
              },
              {
                id: crypto.randomUUID(),
                side: 'SELL',
                lots: 1,
                strike: atm,
                days_to_expiry: syncedDte,
                time_to_expiry: liveTte,
                expiry_date: frame.expiry_date || undefined,
                option_type: 'PE',
                quantity: -lotSize,
                entry_price: peAtmLtp,
                live_ltp: peAtmLtp,
                iv: peAtmIv,
              },
            ])
          } else {
            if (!pricerLockedRef.current) {
              setPricerForm((prevForm) =>
                prevForm.spot === frame.spot_price
                  ? prevForm
                  : { ...prevForm, spot: frame.spot_price },
              )
            }
            if (!portfolioLockedRef.current) {
              setPortfolioSpot((prevPortSpot) =>
                prevPortSpot === frame.spot_price ? prevPortSpot : frame.spot_price,
              )
              if (frame.strikes_oi && frame.strikes_oi.length > 0) {
                setLegs((prevLegs) => {
                  let changed = false
                  const updated = prevLegs.map((leg) => {
                    const row = frame.strikes_oi.find((r) => r.strike_price === leg.strike)
                    if (!row) return leg
                    const nextLtp = leg.option_type === 'CE' ? row.call_ltp : row.put_ltp
                    const nextIv = leg.option_type === 'CE' ? row.call_iv : row.put_iv
                    if (
                      nextLtp > 0 &&
                      (Math.abs(nextLtp - leg.live_ltp) > 0.005 ||
                        (nextIv > 0 && Math.abs(nextIv - (leg.iv ?? 0)) > 0.0005))
                    ) {
                      changed = true
                      return {
                        ...leg,
                        live_ltp: nextLtp,
                        iv: nextIv > 0 ? Number(nextIv.toFixed(4)) : leg.iv,
                      }
                    }
                    return leg
                  })
                  return changed ? updated : prevLegs
                })
              }
            }
          }
        } catch {
          // Ignore malformed frame
        }
      }

      socket.onerror = () => {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close()
        }
      }

      socket.onclose = () => {
        if (disposed) return
        setWsConnected(false)
        if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
        reconnectTimer = window.setTimeout(connect, 1000)
      }
    }

    connect()

    return () => {
      disposed = true
      setWsConnected(false)
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
      if (ws) ws.close()
    }
  }, [symbol, selectedExpiry, indexRegistry])

  const pricerExactTte = Math.max(pricerForm.days_to_expiry / 365.0, 1e-6)
  const pricerEffectiveQ =
    pricerForm.pricing_model === 'merton_bsm' ? Math.max(pricerForm.dividend_yield, 0) : 0.0
  const currentPricerKey = `${pricerForm.pricing_model}|${pricerForm.option_type}|${pricerForm.spot.toFixed(2)}|${pricerForm.strike}|${pricerExactTte.toFixed(8)}|${pricerForm.volatility.toFixed(6)}|${pricerForm.risk_free_rate.toFixed(5)}|${pricerEffectiveQ.toFixed(5)}|${pricerForm.market_price.trim()}`
  const matchedGreeksResult =
    greeksState && greeksState.key === currentPricerKey ? greeksState.data : null

  // Debounced Tab 1 Option Pricer Standard Black-Scholes (q=0) / Merton BSM (q>0) backend verification
  useEffect(() => {
    if (activeTab !== 'pricer') return
    let cancelled = false
    const reqKey = currentPricerKey
    const timer = window.setTimeout(async () => {
      setPricerLoading(true)
      try {
        const parsedMkt =
          pricerForm.market_price.trim() !== '' ? Number(pricerForm.market_price) : undefined
        const res = await apiClient.calculateGreeks({
          spot: pricerForm.spot,
          strike: pricerForm.strike,
          days_to_expiry: pricerForm.days_to_expiry,
          time_to_expiry: pricerExactTte,
          risk_free_rate: pricerForm.risk_free_rate,
          dividend_yield: pricerEffectiveQ,
          pricing_model: pricerForm.pricing_model,
          volatility: parsedMkt !== undefined && parsedMkt > 0 ? undefined : pricerForm.volatility,
          market_price: parsedMkt !== undefined && parsedMkt > 0 ? parsedMkt : undefined,
          option_type: pricerForm.option_type,
        })
        if (!cancelled) {
          setGreeksState({ key: reqKey, data: res })
          setHealthStatus('online')
        }
      } catch {
        // Client-side instantGreeks remains active if backend is unreachable
      } finally {
        if (!cancelled) setPricerLoading(false)
      }
    }, 50)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    activeTab,
    currentPricerKey,
    pricerForm,
    pricerEffectiveQ,
    pricerExactTte,
  ])

  // Debounced Tab 2 Unified Strategy Payoff, SEBI Margin, 95%/99% VaR, & 2D Stress Matrix evaluation
  useEffect(() => {
    if (healthStatus !== 'online' || activeTab !== 'portfolio') return
    if (legs.length === 0) {
      setStrategyResult(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(async () => {
      setVarLoading(true)
      try {
        const basis = syntheticFuture > 0 ? syntheticFuture - liveSpot : 0
        const forwardForPortfolio = portfolioSpotLocked
          ? Math.max(1, portfolioSpot + basis)
          : syntheticFuture || portfolioSpot
        const activeExpStr = analytics?.expiry_date || selectedExpiry || undefined
        const res = await apiClient.calculateStrategyPayoff({
          spot: portfolioSpot,
          forward: forwardForPortfolio,
          T: timeToExpiryYears,
          expiry_date: activeExpStr,
          confidence_level: confidenceLevel,
          annual_vol: annualVol,
          legs: legs.map((leg) => ({
            strike: leg.strike,
            option_type: leg.option_type,
            signed_qty: leg.quantity,
            entry_price: leg.entry_price,
            live_ltp: portfolioSpotLocked ? undefined : leg.live_ltp,
            iv: portfolioVolLocked ? annualVol : leg.iv,
            days_to_expiry: leg.days_to_expiry,
            time_to_expiry: leg.time_to_expiry,
            expiry_date: leg.expiry_date,
          })),
        })
        if (!cancelled) setStrategyResult(res)
      } catch {
        // Surfaced via status dot
      } finally {
        if (!cancelled) setVarLoading(false)
      }
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [
    healthStatus,
    activeTab,
    portfolioSpot,
    portfolioSpotLocked,
    portfolioVolLocked,
    liveSpot,
    syntheticFuture,
    timeToExpiryYears,
    confidenceLevel,
    annualVol,
    legs,
    analytics?.expiry_date,
    selectedExpiry,
  ])

  const nseIndices = useMemo(
    () =>
      ORDERED_INDEX_SYMBOLS.map((sym) => indexRegistry[sym]).filter(
        (m) => m.exchange === 'NSE',
      ),
    [indexRegistry],
  )

  const bseIndices = useMemo(
    () =>
      ORDERED_INDEX_SYMBOLS.map((sym) => indexRegistry[sym]).filter(
        (m) => m.exchange === 'BSE',
      ),
    [indexRegistry],
  )

  const expiryOptions = useMemo(() => {
    const base =
      analytics?.available_expiries && analytics.available_expiries.length > 0
        ? analytics.available_expiries
        : availableExpiries
    const activeExp = analytics?.expiry_date ?? ''
    if (activeExp && !base.includes(activeExp)) {
      return [activeExp, ...base]
    }
    return base
  }, [analytics, availableExpiries])

  const activeExpiryValue = selectedExpiry || analytics?.expiry_date || expiryOptions[0] || ''

  const atmIvDecimal =
    analytics?.atm_iv && analytics.atm_iv > 0
      ? analytics.atm_iv / 100
      : analytics?.realized_vol || annualVol

  const defaultPricerAtm = snapStrikeToStep(
    liveSpot,
    analytics?.strike_step || activeIndexMeta.strike_step,
  )
  const pricerHasOverrides =
    pricerSpotLocked ||
    pricerDteLocked ||
    pricerVolLocked ||
    pricerForm.pricing_model !== 'black_scholes' ||
    pricerForm.strike !== defaultPricerAtm ||
    Math.abs(pricerForm.risk_free_rate - 0.068) > 1e-5 ||
    Math.abs(pricerForm.dividend_yield - 0.012) > 1e-5 ||
    pricerForm.market_price.trim() !== ''

  const portfolioHasOverrides = portfolioSpotLocked || portfolioVolLocked

  const isPlaybackSnapshot =
    analytics?.data_source === 'CACHED_CLOSE' || healthStatus === 'offline'

  useEffect(() => {
    if (!wsConnected || marketStatus !== 'OPEN' || isPlaybackSnapshot) return
    const id = window.setInterval(() => {
      setLiveTickMs(Date.now())
    }, 1000)
    return () => window.clearInterval(id)
  }, [wsConnected, marketStatus, isPlaybackSnapshot])

  const liveIstFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
        hour12: true,
      }),
    [],
  )

  const compactTimestampIst = useMemo(() => {
    if (wsConnected && marketStatus === 'OPEN' && !isPlaybackSnapshot && liveTickMs > 0) {
      const formatted = liveIstFormatter
        .format(new Date(liveTickMs))
        .replace(/\b(am|pm)\b/i, (m) => m.toUpperCase())
      return `${formatted} IST`
    }
    const raw = analytics?.last_updated_ist?.trim()
    if (!raw) return '3:30 PM IST'
    // Compact "07 Dec 2026, 03:30 PM IST" -> "07 Dec, 3:30 PM IST" for crisp single-line pill
    return raw
      .replace(/\s+\d{4},/, ',')
      .replace(/,\s*0(\d:)/, ', $1')
  }, [
    wsConnected,
    marketStatus,
    isPlaybackSnapshot,
    liveTickMs,
    liveIstFormatter,
    analytics?.last_updated_ist,
  ])

  const navTabs: Array<{ id: WorkspaceTab; label: string; icon: typeof Calculator }> = [
    { id: 'pricer', label: 'Option Pricer & Payoff', icon: Calculator },
    { id: 'portfolio', label: 'Portfolio & Delta-Gamma VaR', icon: ShieldAlert },
    { id: 'chain', label: 'Option Chain & Market Pulse', icon: BarChart3 },
  ]

  const steadyDayColor = isPositive ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'

  return (
    <div className="relative min-h-screen bg-[#05070c] text-[#F1F5F9] flex flex-col overflow-x-hidden">
      {/* Top Navigation Header */}
      <header className="sticky top-0 z-30 shrink-0 border-b border-[#1E2538] bg-[#0B0F19]">
        <div className="mx-auto max-w-[1600px] px-4 pt-3 pb-0 space-y-2.5">
          <div className="flex flex-wrap lg:flex-nowrap items-center justify-between gap-4">
            {/* Left Brand Area: Minimalist 32x32 Monogram + Title + Live Index Ticker */}
            <div className="flex min-w-0 items-center gap-3">
              <DeltaPsiLogo size={32} />
              <div className="min-w-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <h1 className="truncate font-mono text-base sm:text-lg font-bold tracking-tight text-[#F1F5F9]">
                    nse-options-pricing-engine
                  </h1>
                  {isPlaybackSnapshot && (
                    <span
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-amber-400/40 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200/95 glass-badge"
                      title="Historical settled playback state active while live exchange feed is offline or rate-limited"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.8)]" />
                      Playback Snapshot
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex items-center gap-2.5 overflow-hidden whitespace-nowrap font-mono text-[11px] text-[#94A3B8] tabular-nums">
                  <span className="shrink-0 font-medium text-[#F1F5F9]">
                    {activeIndexMeta.display_name}{' '}
                    <span className={`font-bold ${steadyDayColor}`}>
                      {formatINR(liveSpot, 2)}
                    </span>
                  </span>
                  <span className={`shrink-0 font-semibold ${steadyDayColor}`}>
                    {isPositive ? '▲ +' : '▼ '}
                    {formatStrike(spotChange, 2)} ({isPositive ? '+' : ''}
                    {spotChangePct.toFixed(2)}%)
                  </span>
                  {previousClose > 0 && (
                    <span className="hidden md:inline shrink-0 text-[#94A3B8]">
                      Prev Close: {formatINR(previousClose, 2)}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Right Controls Area: Strictly Single-Line Index Selector, Expiry Selector, & Market Status Pill */}
            <div className="shrink-0 flex items-center gap-3 whitespace-nowrap">
              {/* Clean Native 6-Index Selector */}
              <div className="relative shrink-0 flex items-center">
                <select
                  aria-label="Select Indian F&O Index"
                  value={symbol}
                  onChange={(e) => handleSymbolSwitch(e.target.value as IndexSymbol)}
                  className="appearance-none bg-[#111520] border border-[#1E2538] hover:border-[#00B4D8]/50 focus:border-[#00B4D8] focus:ring-1 focus:ring-[#00B4D8]/35 focus:outline-none rounded-lg pl-3.5 pr-9 py-2 text-sm font-medium text-slate-100 tabular-nums whitespace-nowrap cursor-pointer"
                >
                  <optgroup label="NSE Indices" className="bg-[#0B0F19] text-[#94A3B8]">
                    {nseIndices.map((meta) => (
                      <option
                        key={meta.symbol}
                        value={meta.symbol}
                        className="bg-[#111520] text-slate-100"
                      >
                        {formatIndexDropdownLabel(meta)}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="BSE Indices" className="bg-[#0B0F19] text-[#94A3B8]">
                    {bseIndices.map((meta) => (
                      <option
                        key={meta.symbol}
                        value={meta.symbol}
                        className="bg-[#111520] text-slate-100"
                      >
                        {formatIndexDropdownLabel(meta)}
                      </option>
                    ))}
                  </optgroup>
                </select>
                <ChevronDown className="pointer-events-none absolute right-3 h-4 w-4 text-[#94A3B8]" />
              </div>

              {/* Clean Native Multi-Expiry Selector */}
              <div className="relative shrink-0 flex items-center">
                <select
                  aria-label="Select Option Expiry Date"
                  value={activeExpiryValue}
                  disabled={expiryOptions.length === 0}
                  onChange={(e) => handleExpirySwitch(e.target.value)}
                  className="appearance-none bg-[#111520] border border-[#1E2538] hover:border-[#00B4D8]/50 focus:border-[#00B4D8] focus:ring-1 focus:ring-[#00B4D8]/35 focus:outline-none rounded-lg pl-3.5 pr-9 py-2 text-sm font-medium text-slate-100 tabular-nums whitespace-nowrap disabled:opacity-60 cursor-pointer"
                >
                  {expiryOptions.length === 0 ? (
                    <option value="" className="bg-[#111520] text-[#94A3B8]">
                      Loading Expiry...
                    </option>
                  ) : (
                    expiryOptions.map((exp) => (
                      <option key={exp} value={exp} className="bg-[#111520] text-slate-100">
                        {exp}
                      </option>
                    ))
                  )}
                </select>
                <ChevronDown className="pointer-events-none absolute right-3 h-4 w-4 text-[#94A3B8]" />
              </div>

              {/* Single-Line Market Live / Last Close Status Pill */}
              {wsConnected && marketStatus === 'OPEN' ? (
                <div
                  className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-[#00E5A0]/40 bg-[#111520] px-3.5 py-2 font-mono text-xs font-semibold text-[#00E5A0] tabular-nums"
                  title={`NSE / BSE Market Hours Active (${analytics?.last_updated_ist || '09:15 AM – 03:30 PM IST'})`}
                >
                  <span className="h-2 w-2 shrink-0 rounded-full bg-[#00E5A0] animate-pulse shadow-[0_0_8px_rgba(0,229,160,0.8)]" />
                  <span>Market Live · {compactTimestampIst}</span>
                </div>
              ) : (
                <div
                  className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-amber-500/35 bg-[#111520] px-3.5 py-2 font-mono text-xs font-medium text-amber-200/90 tabular-nums"
                  title={`Official Closing Snapshot (${analytics?.last_updated_ist || 'Mon–Fri 09:15 AM – 03:30 PM IST'})`}
                >
                  <span className="h-2 w-2 shrink-0 rounded-full bg-amber-400/85" />
                  <span>Last Close · {compactTimestampIst}</span>
                </div>
              )}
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
                  onClick={() => handleTabSwitch(tab.id)}
                  className={`flex items-center gap-2 border-b-2 px-4 py-2.5 text-xs font-semibold tracking-wide whitespace-nowrap cursor-pointer ${
                    isActive
                      ? 'border-[#00B4D8] text-[#F1F5F9] bg-[#00B4D8]/[0.09]'
                      : 'border-transparent text-[#94A3B8] hover:text-[#F1F5F9] hover:border-[#1E2538]'
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 ${isActive ? 'text-[#38BDF8]' : 'text-[#64748B]'}`} />
                  <span>{tab.label}</span>
                  {tab.id === 'portfolio' && legs.length > 0 && (
                    <span className="rounded-full bg-[#00B4D8]/20 border border-[#00B4D8]/45 px-1.5 py-0.2 font-mono text-[10px] text-[#38BDF8]">
                      {legs.length}
                    </span>
                  )}
                </button>
              )
            })}
          </nav>
        </div>
      </header>

      {/* Connection Alert Banner */}
      {errorBanner && (
        <div className="mx-auto max-w-[1600px] w-full px-4 pt-3">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-[#FF3B5C]/45 bg-[#FF3B5C]/12 px-4 py-2.5 text-xs text-[#F1F5F9]">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-[#FF3B5C] shrink-0" />
              <span>{errorBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorBanner(null)}
              className="rounded border border-[#FF3B5C]/45 px-2.5 py-1 font-mono text-[11px] hover:bg-[#FF3B5C]/20 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Active Workspace Tab Content */}
      <main className="relative z-10 mx-auto max-w-[1600px] w-full min-w-0 flex-1 px-4 pt-5 pb-6 overflow-visible">
        {activeTab === 'pricer' && (
          <OptionPricerTab
            symbol={symbol}
            indexMeta={activeIndexMeta}
            form={pricerForm}
            atmIvDecimal={atmIvDecimal}
            strikesOi={analytics?.strikes_oi ?? []}
            hasWhatIfOverrides={pricerHasOverrides}
            onResetToLiveMarket={resetPricerToLiveMarket}
            onChange={(patch, opts) => {
              if (opts?.manualSpotLock) setPricerSpotLocked(true)
              if (opts?.manualDteLock) setPricerDteLocked(true)
              if (opts?.manualVolEdit) setPricerVolLocked(true)
              setPricerForm((prev) => {
                const next = { ...prev, ...patch }
                if (
                  (patch.strike !== undefined || patch.option_type !== undefined) &&
                  patch.market_price === undefined
                ) {
                  next.market_price = ''
                }
                return next
              })
            }}
            spotLocked={pricerSpotLocked}
            onToggleSpotLock={() => {
              setPricerSpotLocked((prev) => {
                const next = !prev
                if (!next) setPricerForm((f) => ({ ...f, spot: liveSpot }))
                return next
              })
            }}
            greeks={matchedGreeksResult}
            loading={pricerLoading}
            marketStatus={marketStatus}
          />
        )}

        {activeTab === 'portfolio' && (
          <PortfolioVarTab
            symbol={symbol}
            indexMeta={activeIndexMeta}
            portfolioSpot={portfolioSpot}
            syntheticFuture={syntheticFuture}
            defaultDaysToExpiry={Number((timeToExpiryYears * 365).toFixed(2))}
            timeToExpiryYears={timeToExpiryYears}
            activeExpiry={activeExpiryValue}
            strikesOi={analytics?.strikes_oi ?? []}
            confidenceLevel={confidenceLevel}
            onConfidenceChange={setConfidenceLevel}
            hasWhatIfOverrides={portfolioHasOverrides}
            onResetToLiveMarket={resetPortfolioToLiveMarket}
            onSpotChange={(nextSpot, manualLock) => {
              if (manualLock) setPortfolioSpotLocked(true)
              setPortfolioSpot(nextSpot)
            }}
            spotLocked={portfolioSpotLocked}
            onToggleSpotLock={() => {
              setPortfolioSpotLocked((prev) => {
                const next = !prev
                if (!next) setPortfolioSpot(liveSpot)
                return next
              })
            }}
            annualVol={annualVol}
            onAnnualVolChange={(v) => {
              setPortfolioVolLocked(true)
              setAnnualVol(v)
            }}
            legs={legs}
            onLegsChange={setLegs}
            strategyResult={strategyResult}
            loading={varLoading}
            marketStatus={marketStatus}
          />
        )}

        {activeTab === 'chain' && (
          <OptionChainTab
            symbol={symbol}
            indexMeta={activeIndexMeta}
            analytics={analytics}
            liveSpot={liveSpot}
            previousClose={previousClose}
            spotChange={spotChange}
            spotChangePct={spotChangePct}
            isPositive={isPositive}
            marketStatus={marketStatus}
            isPlaybackSnapshot={isPlaybackSnapshot}
            onQuickTrade={handleQuickTrade}
          />
        )}
      </main>

      {/* Persistent Global Footer Disclaimer */}
      <footer className="relative z-10 border-t border-[#1E2538]/60 bg-[#05070c]/90 backdrop-blur-md py-3.5 px-4">
        <div className="mx-auto max-w-[1600px] flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 font-mono text-[10.5px] leading-relaxed text-[#64748B]">
          <p>
            © 2026 nse-options-pricing-engine. Educational &amp; quantitative research terminal. Simulated Black-76 pricing, Delta-Gamma non-linear approximations, and automated invariant validation. Not investment advice.
          </p>
          <span className="shrink-0 text-[#94A3B8]/80">
            Verify live margin &amp; contract obligations with your SEBI-registered broker.
          </span>
        </div>
      </footer>

      {/* Quick-Trade Confirmation Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-3 rounded-xl border bg-[#111520]/95 px-4 py-3 font-mono text-xs shadow-2xl backdrop-blur-md ${
            toast.side === 'BUY'
              ? 'border-[#00E5A0]/55 text-[#F1F5F9]'
              : 'border-[#FF3B5C]/55 text-[#F1F5F9]'
          }`}
        >
          <CheckCircle2
            className={`h-4 w-4 shrink-0 ${
              toast.side === 'BUY' ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'
            }`}
          />
          <div>
            <div className="font-semibold">{toast.message}</div>
            <div className="text-[10px] text-[#94A3B8]">Added to Portfolio &amp; Delta-Gamma VaR</div>
          </div>
          <button
            type="button"
            onClick={() => {
              setToast(null)
              setActiveTab('portfolio')
            }}
            className="ml-2 rounded-md bg-[#00B4D8] px-2.5 py-1 text-[11px] font-semibold text-[#090B10] hover:bg-[#38BDF8] cursor-pointer"
          >
            View Book →
          </button>
        </div>
      )}
    </div>
  )
}
