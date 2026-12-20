import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity,
  AlignJustify,
  ChevronDown,
  Eye,
  EyeOff,
  Layers,
  Lock,
  Magnet,
  Maximize2,
  Minimize2,
  Minus,
  MousePointer,
  MoveVertical,
  Ruler,
  SlidersHorizontal,
  Square,
  Target,
  Trash2,
  TrendingUp,
  Undo2,
  Unlock,
  X,
} from 'lucide-react'
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  TickMarkType,
  createChart,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LogicalRange,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import {
  apiClient,
  formatStrike,
  isMarketOpenIstClient,
  type CandleBar,
  type CandleInterval,
  type IndexSymbol,
} from '../api/client'
import {
  calculateBollingerBands,
  calculateEMA,
  calculateIntradayVWAP,
  calculateMACD,
  calculateRSI,
  calculateSMA,
  calculateSupertrend,
  computePreviousDayLevels,
  toHeikinAshi,
  type BollingerPoint,
  type MacdPoint,
  type SupertrendPoint,
  type TimeValuePoint,
} from '../utils/indicators'
import {
  ChartDrawingOverlay,
  type ChartDrawing,
  type DrawingAnchor,
  type DrawingToolId,
} from './ChartDrawingOverlay'

interface LiveIndexChartProps {
  symbol: IndexSymbol
  displayName: string
  liveSpot: number
  previousClose: number
  maxCallOiStrike: number | null
  maxPutOiStrike: number | null
  maxPainStrike: number | null
}

interface OhlcReadout {
  open: number
  high: number
  low: number
  close: number
}

type ProChartType = 'candles' | 'hollow' | 'heikin_ashi' | 'line'

type OverlayIndicatorId =
  | 'ema9'
  | 'ema20'
  | 'ema50'
  | 'ema200'
  | 'sma20'
  | 'sma50'
  | 'vwap'
  | 'bb'
  | 'supertrend'

type OscillatorId = 'rsi' | 'macd'

interface OverlayMeta {
  id: OverlayIndicatorId
  label: string
  shortLabel: string
  defaultColor: string
}

interface FnoLevelsConfig {
  maxPain: boolean
  oiWalls: boolean
  prevDayLevels: boolean
}

interface PersistedWorkspaceState {
  chartType: ProChartType
  magnetEnabled: boolean
  activeOverlays: OverlayIndicatorId[]
  hiddenOverlays: OverlayIndicatorId[]
  overlayColors: Partial<Record<OverlayIndicatorId, string>>
  activeOscillators: OscillatorId[]
  fnoLevels: FnoLevelsConfig
  drawings: ChartDrawing[]
}

const OVERLAY_CATALOG: ReadonlyArray<OverlayMeta> = [
  { id: 'ema9', label: 'EMA 9', shortLabel: 'EMA 9', defaultColor: '#38BDF8' },
  { id: 'ema20', label: 'EMA 20', shortLabel: 'EMA 20', defaultColor: '#F59E0B' },
  { id: 'ema50', label: 'EMA 50', shortLabel: 'EMA 50', defaultColor: '#A855F7' },
  { id: 'ema200', label: 'EMA 200', shortLabel: 'EMA 200', defaultColor: '#F43F5E' },
  { id: 'sma20', label: 'SMA 20', shortLabel: 'SMA 20', defaultColor: '#22D3EE' },
  { id: 'sma50', label: 'SMA 50', shortLabel: 'SMA 50', defaultColor: '#FB923C' },
  { id: 'vwap', label: 'Intraday VWAP (09:15 IST)', shortLabel: 'VWAP', defaultColor: '#FACC15' },
  { id: 'bb', label: 'Bollinger Bands (20, 2)', shortLabel: 'BB(20,2)', defaultColor: '#38BDF8' },
  { id: 'supertrend', label: 'Supertrend (10, 3)', shortLabel: 'ST(10,3)', defaultColor: '#00E5A0' },
]

const COLOR_SWATCHES = ['#38BDF8', '#F59E0B', '#A855F7', '#00E5A0', '#FF3B5C', '#FACC15'] as const

const CHART_TYPE_OPTIONS: ReadonlyArray<{ id: ProChartType; label: string }> = [
  { id: 'candles', label: 'Candles' },
  { id: 'hollow', label: 'Hollow' },
  { id: 'heikin_ashi', label: 'Heikin-Ashi' },
  { id: 'line', label: 'Line' },
]

const DRAWING_RAIL_TOOLS: ReadonlyArray<{
  id: DrawingToolId
  label: string
  icon: typeof MousePointer
}> = [
  { id: 'cursor', label: 'Cursor / Select (Esc)', icon: MousePointer },
  { id: 'trendline', label: 'Trendline (2-pt / Ray)', icon: TrendingUp },
  { id: 'horizontal', label: 'Horizontal S/R Level (1-click)', icon: Minus },
  { id: 'vertical', label: 'Vertical Session Time Line (1-click)', icon: MoveVertical },
  { id: 'zone', label: 'Order Block / Demand-Supply Zone', icon: Square },
  { id: 'fib', label: 'Fibonacci Retracement (0%–100%)', icon: AlignJustify },
  { id: 'measure', label: 'Price & Bar Range Ruler', icon: Ruler },
  { id: 'risk_reward', label: 'Long / Short Risk-Reward Box', icon: Target },
]

const TIMEFRAME_OPTIONS: Array<{ id: CandleInterval; label: string; seconds: number }> = [
  { id: '1m', label: '1m', seconds: 60 },
  { id: '5m', label: '5m', seconds: 300 },
  { id: '15m', label: '15m', seconds: 900 },
  { id: '1d', label: '1D', seconds: 86400 },
]

const DEFAULT_WORKSPACE: PersistedWorkspaceState = {
  chartType: 'candles',
  magnetEnabled: false,
  activeOverlays: ['ema20', 'vwap'],
  hiddenOverlays: [],
  overlayColors: {},
  activeOscillators: [],
  fnoLevels: {
    maxPain: true,
    oiWalls: true,
    prevDayLevels: true,
  },
  drawings: [],
}

function storageKeyFor(sym: IndexSymbol, tf: CandleInterval): string {
  return `pro_chart_ws_v1_${sym}_${tf}`
}

function loadWorkspaceFromStorage(
  sym: IndexSymbol,
  tf: CandleInterval,
): PersistedWorkspaceState {
  if (typeof window === 'undefined') return DEFAULT_WORKSPACE
  try {
    const raw = window.localStorage.getItem(storageKeyFor(sym, tf))
    if (!raw) return DEFAULT_WORKSPACE
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceState>
    return {
      chartType: parsed.chartType ?? DEFAULT_WORKSPACE.chartType,
      magnetEnabled: Boolean(parsed.magnetEnabled),
      activeOverlays: Array.isArray(parsed.activeOverlays)
        ? parsed.activeOverlays
        : DEFAULT_WORKSPACE.activeOverlays,
      hiddenOverlays: Array.isArray(parsed.hiddenOverlays) ? parsed.hiddenOverlays : [],
      overlayColors:
        parsed.overlayColors && typeof parsed.overlayColors === 'object'
          ? parsed.overlayColors
          : {},
      activeOscillators: Array.isArray(parsed.activeOscillators)
        ? parsed.activeOscillators
        : [],
      fnoLevels: {
        maxPain: parsed.fnoLevels?.maxPain ?? true,
        oiWalls: parsed.fnoLevels?.oiWalls ?? true,
        prevDayLevels: parsed.fnoLevels?.prevDayLevels ?? true,
      },
      drawings: Array.isArray(parsed.drawings) ? parsed.drawings : [],
    }
  } catch {
    return DEFAULT_WORKSPACE
  }
}

const IST_TIME_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const IST_DATE_SHORT_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
})

const IST_DATE_YEAR_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: '2-digit',
})

const IST_CROSSHAIR_DATETIME_FORMATTER = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function timeToEpochSeconds(timeVal: Time): number | null {
  if (typeof timeVal === 'number' && Number.isFinite(timeVal)) {
    return timeVal
  }
  if (typeof timeVal === 'string') {
    const parsed = Date.parse(timeVal)
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null
  }
  if (timeVal && typeof timeVal === 'object' && 'year' in timeVal) {
    const utcMs = Date.UTC(timeVal.year, timeVal.month - 1, timeVal.day, 3, 45, 0)
    return Math.floor(utcMs / 1000)
  }
  return null
}

function formatEpochIstCrosshair(epochSec: number, isDaily: boolean): string {
  try {
    const dt = new Date(epochSec * 1000)
    if (isDaily) {
      return `${IST_DATE_YEAR_FORMATTER.format(dt)} IST`
    }
    return `${IST_CROSSHAIR_DATETIME_FORMATTER.format(dt)} IST`
  } catch {
    return ''
  }
}

function formatIstTickMark(timeVal: Time, tickMarkType: TickMarkType, isDaily: boolean): string {
  const epochSec = timeToEpochSeconds(timeVal)
  if (epochSec === null) return String(timeVal)
  try {
    const dt = new Date(epochSec * 1000)
    if (isDaily) {
      if (tickMarkType === TickMarkType.Year) {
        return new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          year: 'numeric',
        }).format(dt)
      }
      return IST_DATE_SHORT_FORMATTER.format(dt)
    }
    if (
      tickMarkType === TickMarkType.Year ||
      tickMarkType === TickMarkType.Month ||
      tickMarkType === TickMarkType.DayOfMonth
    ) {
      return IST_DATE_SHORT_FORMATTER.format(dt)
    }
    return IST_TIME_FORMATTER.format(dt)
  } catch {
    return ''
  }
}

export function LiveIndexChart({
  symbol,
  displayName,
  liveSpot,
  previousClose,
  maxCallOiStrike,
  maxPutOiStrike,
  maxPainStrike,
}: LiveIndexChartProps) {
  const [interval, setIntervalState] = useState<CandleInterval>('5m')
  const [isExpanded, setIsExpanded] = useState<boolean>(false)
  const [loading, setLoading] = useState<boolean>(true)
  const [autoFitOiLevels, setAutoFitOiLevels] = useState<boolean>(false)
  const [priceBounds, setPriceBounds] = useState<{ min: number; max: number } | null>(null)
  const [hoverOhlc, setHoverOhlc] = useState<OhlcReadout | null>(null)
  const [latestOhlc, setLatestOhlc] = useState<OhlcReadout | null>(null)
  const [hoverTimeSec, setHoverTimeSec] = useState<number | null>(null)
  const [barsVersion, setBarsVersion] = useState<number>(0)
  const [projectionTick, setProjectionTick] = useState<number>(0)

  // Fullscreen-only Pro Workspace state (persisted per `${symbol}_${interval}`)
  const [workspace, setWorkspace] = useState<PersistedWorkspaceState>(() =>
    loadWorkspaceFromStorage(symbol, '5m'),
  )
  const [activeTool, setActiveTool] = useState<DrawingToolId>('cursor')
  const [stayInDrawingMode, setStayInDrawingMode] = useState<boolean>(false)
  const [drawingsVisible, setDrawingsVisible] = useState<boolean>(true)
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null)
  const [draftStart, setDraftStart] = useState<DrawingAnchor | null>(null)
  const [undoStack, setUndoStack] = useState<ChartDrawing[][]>([])
  const [openMenu, setOpenMenu] = useState<'indicators' | 'fno' | 'chart_type' | null>(null)
  const [overlayHandles, setOverlayHandles] = useState<{
    chart: IChartApi
    candleSeries: ISeriesApi<'Candlestick'>
    containerEl: HTMLDivElement
  } | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const rsiContainerRef = useRef<HTMLDivElement | null>(null)
  const macdContainerRef = useRef<HTMLDivElement | null>(null)

  const chartRef = useRef<IChartApi | null>(null)
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const closeLineSeriesRef = useRef<ISeriesApi<'Line'> | null>(null)
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null)
  const overlaySeriesMapRef = useRef<Map<string, ISeriesApi<'Line'>>>(new Map())
  const rsiChartRef = useRef<IChartApi | null>(null)
  const rsiSeriesRef = useRef<ISeriesApi<'Line'> | null>(null)
  const macdChartRef = useRef<IChartApi | null>(null)
  const macdLineRef = useRef<ISeriesApi<'Line'> | null>(null)
  const macdSignalRef = useRef<ISeriesApi<'Line'> | null>(null)
  const macdHistRef = useRef<ISeriesApi<'Histogram'> | null>(null)

  const isSyncingRangeRef = useRef<boolean>(false)
  const priceLinesRef = useRef<IPriceLine[]>([])
  const barsRef = useRef<CandleBar[]>([])
  const lastBarRef = useRef<CandleBar | null>(null)
  const liveSpotRef = useRef<number>(liveSpot)
  liveSpotRef.current = liveSpot
  const isHoveringRef = useRef<boolean>(false)
  const intervalRef = useRef<CandleInterval>(interval)
  intervalRef.current = interval

  // Reload persisted workspace when symbol or timeframe changes
  const hydratedKeyRef = useRef<string>(`${symbol}_5m`)
  useEffect(() => {
    const nextKey = `${symbol}_${interval}`
    hydratedKeyRef.current = nextKey
    setWorkspace(loadWorkspaceFromStorage(symbol, interval))
    setSelectedDrawingId(null)
    setDraftStart(null)
    setUndoStack([])
  }, [symbol, interval])

  // Save workspace changes back to localStorage keyed by `${symbol}_${interval}`
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (hydratedKeyRef.current !== `${symbol}_${interval}`) return
    try {
      window.localStorage.setItem(
        storageKeyFor(symbol, interval),
        JSON.stringify(workspace),
      )
    } catch {
      // Ignore storage quota errors
    }
  }, [workspace, symbol, interval])

  // Reset transient fullscreen menus / active tool when collapsing back to inline Tab 3
  useEffect(() => {
    if (!isExpanded) {
      setOpenMenu(null)
      setActiveTool('cursor')
      setDraftStart(null)
      setSelectedDrawingId(null)
    }
  }, [isExpanded])

  const rawBars = useMemo(() => {
    void barsVersion
    return barsRef.current
  }, [barsVersion])

  // Compute display bars (Heikin-Ashi only when expanded & selected; raw OHLC strictly preserved)
  const displayBars = useMemo(() => {
    if (isExpanded && workspace.chartType === 'heikin_ashi') {
      return toHeikinAshi(rawBars)
    }
    return rawBars
  }, [isExpanded, workspace.chartType, rawBars])

  // Pure TypeScript Indicator Computations (evaluated ONLY when fullscreen is active)
  const computedIndicators = useMemo(() => {
    if (!isExpanded || rawBars.length === 0) {
      return {
        singleLines: new Map<OverlayIndicatorId, TimeValuePoint[]>(),
        bb: [] as BollingerPoint[],
        supertrend: [] as SupertrendPoint[],
        rsi: [] as TimeValuePoint[],
        macd: [] as MacdPoint[],
        prevDay: null as ReturnType<typeof computePreviousDayLevels>,
      }
    }

    const activeSet = new Set(workspace.activeOverlays)
    const singleLines = new Map<OverlayIndicatorId, TimeValuePoint[]>()

    if (activeSet.has('ema9')) singleLines.set('ema9', calculateEMA(rawBars, 9))
    if (activeSet.has('ema20')) singleLines.set('ema20', calculateEMA(rawBars, 20))
    if (activeSet.has('ema50')) singleLines.set('ema50', calculateEMA(rawBars, 50))
    if (activeSet.has('ema200')) singleLines.set('ema200', calculateEMA(rawBars, 200))
    if (activeSet.has('sma20')) singleLines.set('sma20', calculateSMA(rawBars, 20))
    if (activeSet.has('sma50')) singleLines.set('sma50', calculateSMA(rawBars, 50))
    if (activeSet.has('vwap')) singleLines.set('vwap', calculateIntradayVWAP(rawBars))

    const bb = activeSet.has('bb') ? calculateBollingerBands(rawBars, 20, 2) : []
    const supertrend = activeSet.has('supertrend')
      ? calculateSupertrend(rawBars, 10, 3)
      : []

    const oscSet = new Set(workspace.activeOscillators)
    const rsi = oscSet.has('rsi') ? calculateRSI(rawBars, 14) : []
    const macd = oscSet.has('macd') ? calculateMACD(rawBars, 12, 26, 9) : []
    const prevDay = computePreviousDayLevels(rawBars, previousClose)

    return { singleLines, bb, supertrend, rsi, macd, prevDay }
  }, [
    isExpanded,
    rawBars,
    workspace.activeOverlays,
    workspace.activeOscillators,
    previousClose,
  ])

  const oiVisibility = useMemo(() => {
    const checkStrike = (strike: number | null): boolean => {
      if (!strike || strike <= 0) return false
      if (autoFitOiLevels) return true
      if (!priceBounds) return false
      return strike >= priceBounds.min && strike <= priceBounds.max
    }

    const resVisible = checkStrike(maxCallOiStrike)
    const supVisible = checkStrike(maxPutOiStrike)
    const painVisible = checkStrike(maxPainStrike)
    const pdhVisible = checkStrike(computedIndicators.prevDay?.pdh ?? null)
    const pdlVisible = checkStrike(computedIndicators.prevDay?.pdl ?? null)
    const pdcVisible = checkStrike(computedIndicators.prevDay?.pdc ?? null)

    const hasOffscreenOi =
      Boolean(maxCallOiStrike && !resVisible) ||
      Boolean(maxPutOiStrike && !supVisible) ||
      Boolean(maxPainStrike && !painVisible)

    return {
      resVisible,
      supVisible,
      painVisible,
      pdhVisible,
      pdlVisible,
      pdcVisible,
      hasOffscreenOi,
    }
  }, [
    autoFitOiLevels,
    priceBounds,
    maxCallOiStrike,
    maxPutOiStrike,
    maxPainStrike,
    computedIndicators.prevDay,
  ])

  const syncSubChartsLogicalRange = useCallback((range: LogicalRange | null, source: 'main' | 'rsi' | 'macd') => {
    if (!range || isSyncingRangeRef.current) return
    isSyncingRangeRef.current = true
    try {
      if (source !== 'main' && chartRef.current) {
        chartRef.current.timeScale().setVisibleLogicalRange(range)
      }
      if (source !== 'rsi' && rsiChartRef.current) {
        rsiChartRef.current.timeScale().setVisibleLogicalRange(range)
      }
      if (source !== 'macd' && macdChartRef.current) {
        macdChartRef.current.timeScale().setVisibleLogicalRange(range)
      }
    } finally {
      isSyncingRangeRef.current = false
    }
  }, [])

  const applyChartStyleAndBars = useCallback(
    (barsToRender: CandleBar[], activeInterval: CandleInterval, preserveViewport: boolean = false) => {
      const chart = chartRef.current
      const cSeries = candleSeriesRef.current
      const lSeries = closeLineSeriesRef.current
      const vSeries = volumeSeriesRef.current
      if (!chart || !cSeries || !vSeries || barsToRender.length === 0) return

      const effectiveType: ProChartType = isExpanded ? workspace.chartType : 'candles'
      const isHollow = effectiveType === 'hollow'
      const isLine = effectiveType === 'line'

      cSeries.applyOptions({
        visible: !isLine,
        upColor: isHollow ? 'transparent' : '#00E5A0',
        downColor: '#FF3B5C',
        borderVisible: isHollow,
        borderUpColor: '#00E5A0',
        borderDownColor: '#FF3B5C',
        wickUpColor: '#00E5A0',
        wickDownColor: '#FF3B5C',
      })

      cSeries.setData(
        barsToRender.map((b) => ({
          time: b.time as UTCTimestamp,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        })),
      )

      if (lSeries) {
        lSeries.applyOptions({ visible: isLine })
        lSeries.setData(
          barsToRender.map((b) => ({
            time: b.time as UTCTimestamp,
            value: b.close,
          })),
        )
      }

      vSeries.setData(
        barsToRender.map((b) => ({
          time: b.time as UTCTimestamp,
          value: Math.max(b.volume, 0),
          color: b.close >= b.open ? 'rgba(0, 229, 160, 0.36)' : 'rgba(255, 59, 92, 0.36)',
        })),
      )

      if (!preserveViewport) {
        chart.timeScale().fitContent()
        chart.applyOptions({
          timeScale: {
            timeVisible: activeInterval !== '1d',
            secondsVisible: false,
            rightOffset: 4,
            fixLeftEdge: false,
            tickMarkFormatter: (timeVal: Time, tickMarkType: TickMarkType) =>
              formatIstTickMark(timeVal, tickMarkType, activeInterval === '1d'),
          },
        })
        const vr = chart.timeScale().getVisibleLogicalRange()
        if (vr) {
          chart.timeScale().setVisibleLogicalRange({
            from: vr.from - 1.5,
            to: vr.to,
          })
        }
        chart.timeScale().scrollToRealTime()
      }
      setProjectionTick((t) => t + 1)
    },
    [isExpanded, workspace.chartType],
  )

  // Drawing Mutation Helpers with Undo History
  const handleAddDrawing = useCallback((drawing: ChartDrawing) => {
    setWorkspace((prev) => {
      setUndoStack((stk) => [...stk.slice(-29), prev.drawings])
      return {
        ...prev,
        drawings: [...prev.drawings, drawing],
      }
    })
  }, [])

  const handleUpdateDrawing = useCallback((id: string, patch: Partial<ChartDrawing>) => {
    setWorkspace((prev) => ({
      ...prev,
      drawings: prev.drawings.map((d) => (d.id === id ? { ...d, ...patch } : d)),
    }))
  }, [])

  const handleDeleteDrawing = useCallback((id: string) => {
    setWorkspace((prev) => {
      setUndoStack((stk) => [...stk.slice(-29), prev.drawings])
      return {
        ...prev,
        drawings: prev.drawings.filter((d) => d.id !== id),
      }
    })
    setSelectedDrawingId((cur) => (cur === id ? null : cur))
  }, [])

  const handleUndoDrawing = useCallback(() => {
    setUndoStack((stk) => {
      if (stk.length === 0) return stk
      const previousDrawings = stk[stk.length - 1]
      setWorkspace((prev) => ({
        ...prev,
        drawings: previousDrawings,
      }))
      setSelectedDrawingId(null)
      return stk.slice(0, -1)
    })
  }, [])

  const handleClearAllDrawings = useCallback(() => {
    setWorkspace((prev) => {
      if (prev.drawings.length === 0) return prev
      setUndoStack((stk) => [...stk.slice(-29), prev.drawings])
      return {
        ...prev,
        drawings: [],
      }
    })
    setSelectedDrawingId(null)
    setDraftStart(null)
  }, [])

  // Lock background scroll & Smart Keyboard Handler (Esc cancels drawing -> Esc minimizes; Del deletes; Ctrl+Z undoes)
  useEffect(() => {
    if (!isExpanded) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const handleKeyDown = (e: KeyboardEvent) => {
      const targetTag = (e.target as HTMLElement | null)?.tagName
      const isEditingInput = targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT'

      if (e.key === 'Escape') {
        e.preventDefault()
        if (openMenu !== null) {
          setOpenMenu(null)
          return
        }
        if (draftStart !== null || activeTool !== 'cursor') {
          setDraftStart(null)
          setActiveTool('cursor')
          return
        }
        if (selectedDrawingId !== null) {
          setSelectedDrawingId(null)
          return
        }
        setIsExpanded(false)
        return
      }

      if (!isEditingInput && (e.key === 'Delete' || e.key === 'Backspace') && selectedDrawingId) {
        e.preventDefault()
        handleDeleteDrawing(selectedDrawingId)
        return
      }

      if (!isEditingInput && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        handleUndoDrawing()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [
    isExpanded,
    openMenu,
    draftStart,
    activeTool,
    selectedDrawingId,
    handleDeleteDrawing,
    handleUndoDrawing,
  ])

  // 1. Mount Main Lightweight Charts v5 instance & ResizeObserver
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const initWidth = Math.max(Math.floor(container.clientWidth), 320)
    const initHeight = Math.max(Math.floor(container.clientHeight), isExpanded ? 420 : 360)

    const chart = createChart(container, {
      width: initWidth,
      height: initHeight,
      layout: {
        background: { type: ColorType.Solid, color: '#080B14' },
        textColor: '#94A3B8',
        fontFamily: 'JetBrains Mono, ui-monospace, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#1E2538' },
        horzLines: { color: '#1E2538' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: '#00B4D8',
          style: LineStyle.Dashed,
          labelBackgroundColor: '#00B4D8',
        },
        horzLine: {
          color: '#00B4D8',
          style: LineStyle.Dashed,
          labelBackgroundColor: '#00B4D8',
        },
      },
      rightPriceScale: {
        borderColor: '#1E2538',
        scaleMargins: { top: 0.12, bottom: 0.24 },
      },
      timeScale: {
        borderColor: '#1E2538',
        timeVisible: intervalRef.current !== '1d',
        secondsVisible: false,
        rightOffset: 4,
        fixLeftEdge: false,
        tickMarkFormatter: (timeVal: Time, tickMarkType: TickMarkType) =>
          formatIstTickMark(timeVal, tickMarkType, intervalRef.current === '1d'),
      },
      localization: {
        timeFormatter: (timeVal: Time) => {
          const epochSec = timeToEpochSeconds(timeVal)
          if (epochSec !== null) {
            return formatEpochIstCrosshair(epochSec, intervalRef.current === '1d')
          }
          return String(timeVal)
        },
      },
    })

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#00E5A0',
      wickUpColor: '#00E5A0',
      downColor: '#FF3B5C',
      wickDownColor: '#FF3B5C',
      borderVisible: false,
      priceFormat: {
        type: 'custom',
        minMove: 0.05,
        formatter: (price: number) => formatStrike(price, 2),
      },
    })
    candleSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.12, bottom: 0.24 },
    })

    const closeLineSeries = chart.addSeries(LineSeries, {
      color: '#00B4D8',
      lineWidth: 2,
      visible: false,
      crosshairMarkerVisible: true,
      priceLineVisible: true,
      lastValueVisible: true,
      priceFormat: {
        type: 'custom',
        minMove: 0.05,
        formatter: (price: number) => formatStrike(price, 2),
      },
    })

    const volumeSeries = chart.addSeries(
      HistogramSeries,
      {
        priceFormat: { type: 'volume' },
        lastValueVisible: false,
        priceLineVisible: false,
      },
      1,
    )
    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.28, bottom: 0 },
    })
    chart.panes()[1]?.setHeight(isExpanded ? 92 : 76)

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.point) {
        isHoveringRef.current = false
        setHoverOhlc(null)
        setHoverTimeSec(null)
        return
      }
      const tSec = timeToEpochSeconds(param.time)
      setHoverTimeSec(tSec)

      const barData = param.seriesData.get(candleSeries) as
        | { open?: number; high?: number; low?: number; close?: number }
        | undefined
      if (
        barData &&
        typeof barData.open === 'number' &&
        typeof barData.high === 'number' &&
        typeof barData.low === 'number' &&
        typeof barData.close === 'number'
      ) {
        isHoveringRef.current = true
        setHoverOhlc({
          open: barData.open,
          high: barData.high,
          low: barData.low,
          close: barData.close,
        })
      } else {
        isHoveringRef.current = false
        setHoverOhlc(null)
      }
    })

    chart.timeScale().subscribeVisibleLogicalRangeChange((logicalRange) => {
      setProjectionTick((t) => t + 1)
      syncSubChartsLogicalRange(logicalRange, 'main')

      const bars = barsRef.current
      if (!logicalRange || bars.length === 0) return
      const startIdx = Math.max(0, Math.floor(logicalRange.from))
      const endIdx = Math.min(bars.length - 1, Math.ceil(logicalRange.to))
      if (endIdx < startIdx) return
      let vMin = Number.POSITIVE_INFINITY
      let vMax = Number.NEGATIVE_INFINITY
      for (let i = startIdx; i <= endIdx; i++) {
        if (bars[i].low < vMin) vMin = bars[i].low
        if (bars[i].high > vMax) vMax = bars[i].high
      }
      if (Number.isFinite(vMin) && Number.isFinite(vMax)) {
        const pad = Math.max((vMax - vMin) * 0.08, 1)
        setPriceBounds({ min: vMin - pad, max: vMax + pad })
      }
    })

    const seriesMap = overlaySeriesMapRef.current
    seriesMap.clear()
    chartRef.current = chart
    candleSeriesRef.current = candleSeries
    closeLineSeriesRef.current = closeLineSeries
    volumeSeriesRef.current = volumeSeries
    if (isExpanded) {
      setOverlayHandles({ chart, candleSeries, containerEl: container })
    } else {
      setOverlayHandles(null)
    }

    if (barsRef.current.length > 0) {
      const initialBars =
        isExpanded && workspace.chartType === 'heikin_ashi'
          ? toHeikinAshi(barsRef.current)
          : barsRef.current
      applyChartStyleAndBars(initialBars, intervalRef.current, false)
    }

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const nextWidth = Math.floor(entry.contentRect.width)
      const nextHeight = Math.floor(entry.contentRect.height)
      if (nextWidth > 0 && nextHeight > 0) {
        chart.applyOptions({ width: nextWidth, height: nextHeight })
        chart.panes()[1]?.setHeight(isExpanded ? 92 : 76)
        chart.timeScale().scrollToRealTime()
        setProjectionTick((t) => t + 1)
      }
    })
    resizeObserver.observe(container)

    return () => {
      resizeObserver.disconnect()
      seriesMap.clear()
      priceLinesRef.current = []
      candleSeriesRef.current = null
      closeLineSeriesRef.current = null
      volumeSeriesRef.current = null
      chartRef.current = null
      setOverlayHandles(null)
      chart.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isExpanded])

  // Sync Magnet Mode with Lightweight Charts CrosshairMode.MagnetOHLC in fullscreen
  useEffect(() => {
    const chart = chartRef.current
    if (!chart) return
    chart.applyOptions({
      crosshair: {
        mode:
          isExpanded && workspace.magnetEnabled
            ? CrosshairMode.MagnetOHLC
            : CrosshairMode.Normal,
      },
    })
  }, [isExpanded, workspace.magnetEnabled])

  // Update candle style / Heikin-Ashi / Line transform whenever chartType changes in fullscreen
  useEffect(() => {
    if (displayBars.length === 0) return
    applyChartStyleAndBars(displayBars, interval, true)
  }, [workspace.chartType, isExpanded, displayBars, interval, applyChartStyleAndBars])

  // Sync Price-Pane Technical Indicator LineSeries strictly when `isExpanded === true`
  useEffect(() => {
    const chart = chartRef.current
    if (!chart) return
    const seriesMap = overlaySeriesMapRef.current

    if (!isExpanded) {
      for (const [, s] of seriesMap) {
        try {
          chart.removeSeries(s)
        } catch {
          // Ignore disposed handle
        }
      }
      seriesMap.clear()
      return
    }

    const desiredKeys = new Set<string>()
    const hiddenSet = new Set(workspace.hiddenOverlays)

    const ensureLineSeries = (
      key: string,
      color: string,
      lineWidth: 1 | 2 | 3 | 4 = 2,
      lineStyle: LineStyle = LineStyle.Solid,
      visible: boolean = true,
    ): ISeriesApi<'Line'> => {
      desiredKeys.add(key)
      let existing = seriesMap.get(key)
      if (!existing) {
        existing = chart.addSeries(LineSeries, {
          color,
          lineWidth,
          lineStyle,
          visible,
          lastValueVisible: false,
          priceLineVisible: false,
          crosshairMarkerVisible: false,
        })
        seriesMap.set(key, existing)
      } else {
        existing.applyOptions({ color, lineWidth, lineStyle, visible })
      }
      return existing
    }

    for (const meta of OVERLAY_CATALOG) {
      if (!workspace.activeOverlays.includes(meta.id)) continue
      const isVisible = !hiddenSet.has(meta.id)
      const color = workspace.overlayColors[meta.id] ?? meta.defaultColor

      if (meta.id === 'bb') {
        const upperS = ensureLineSeries('bb_upper', color, 1, LineStyle.Solid, isVisible)
        const basisS = ensureLineSeries('bb_basis', color, 1, LineStyle.Dashed, isVisible)
        const lowerS = ensureLineSeries('bb_lower', color, 1, LineStyle.Solid, isVisible)
        upperS.setData(
          computedIndicators.bb.map((p) => ({ time: p.time as UTCTimestamp, value: p.upper })),
        )
        basisS.setData(
          computedIndicators.bb.map((p) => ({ time: p.time as UTCTimestamp, value: p.basis })),
        )
        lowerS.setData(
          computedIndicators.bb.map((p) => ({ time: p.time as UTCTimestamp, value: p.lower })),
        )
      } else if (meta.id === 'supertrend') {
        const stSeries = ensureLineSeries('supertrend', '#00E5A0', 2, LineStyle.Solid, isVisible)
        stSeries.setData(
          computedIndicators.supertrend.map((p) => ({
            time: p.time as UTCTimestamp,
            value: p.value,
            color: p.color,
          })),
        )
      } else {
        const pts = computedIndicators.singleLines.get(meta.id) ?? []
        const s = ensureLineSeries(
          meta.id,
          color,
          meta.id === 'vwap' ? 2 : 1,
          meta.id === 'vwap' ? LineStyle.Solid : LineStyle.Solid,
          isVisible,
        )
        s.setData(pts.map((p) => ({ time: p.time as UTCTimestamp, value: p.value })))
      }
    }

    // Remove any deactivated indicator series cleanly (zero memory leaks or duplicate series)
    for (const [key, s] of Array.from(seriesMap.entries())) {
      if (!desiredKeys.has(key)) {
        try {
          chart.removeSeries(s)
        } catch {
          // Ignore disposed handle
        }
        seriesMap.delete(key)
      }
    }
  }, [
    isExpanded,
    workspace.activeOverlays,
    workspace.hiddenOverlays,
    workspace.overlayColors,
    computedIndicators,
  ])

  // Mount & Sync RSI (14) Oscillator Sub-Pane ONLY when `isExpanded && activeOscillators.includes('rsi')`
  const showRsiPane = isExpanded && workspace.activeOscillators.includes('rsi')
  useEffect(() => {
    if (!showRsiPane || !rsiContainerRef.current) return
    const el = rsiContainerRef.current

    const rsiChart = createChart(el, {
      width: Math.max(Math.floor(el.clientWidth), 320),
      height: Math.max(Math.floor(el.clientHeight), 118),
      layout: {
        background: { type: ColorType.Solid, color: '#080B14' },
        textColor: '#94A3B8',
        fontFamily: 'JetBrains Mono, ui-monospace, monospace',
        fontSize: 10,
      },
      grid: {
        vertLines: { color: '#1E2538' },
        horzLines: { color: '#1E2538' },
      },
      rightPriceScale: {
        borderColor: '#1E2538',
        scaleMargins: { top: 0.1, bottom: 0.1 },
      },
      timeScale: {
        borderColor: '#1E2538',
        timeVisible: intervalRef.current !== '1d',
        secondsVisible: false,
        rightOffset: 4,
        fixLeftEdge: false,
        tickMarkFormatter: (timeVal: Time, tickMarkType: TickMarkType) =>
          formatIstTickMark(timeVal, tickMarkType, intervalRef.current === '1d'),
      },
    })

    const rSeries = rsiChart.addSeries(LineSeries, {
      color: '#C084FC',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
    })
    rSeries.createPriceLine({
      price: 70,
      color: '#FF3B5C',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: 'OB 70',
    })
    rSeries.createPriceLine({
      price: 50,
      color: '#475569',
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      axisLabelVisible: false,
      title: '',
    })
    rSeries.createPriceLine({
      price: 30,
      color: '#00E5A0',
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: 'OS 30',
    })

    rsiChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      syncSubChartsLogicalRange(range, 'rsi')
    })

    rsiChartRef.current = rsiChart
    rsiSeriesRef.current = rSeries

    if (chartRef.current) {
      const mainRange = chartRef.current.timeScale().getVisibleLogicalRange()
      if (mainRange) rsiChart.timeScale().setVisibleLogicalRange(mainRange)
    }

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const w = Math.floor(entry.contentRect.width)
      const h = Math.floor(entry.contentRect.height)
      if (w > 0 && h > 0) rsiChart.applyOptions({ width: w, height: h })
    })
    ro.observe(el)

    return () => {
      ro.disconnect()
      rsiSeriesRef.current = null
      rsiChartRef.current = null
      rsiChart.remove()
    }
  }, [showRsiPane, syncSubChartsLogicalRange])

  useEffect(() => {
    if (!showRsiPane || !rsiSeriesRef.current) return
    rsiSeriesRef.current.setData(
      computedIndicators.rsi.map((p) => ({
        time: p.time as UTCTimestamp,
        value: p.value,
      })),
    )
    if (chartRef.current && rsiChartRef.current) {
      const mainRange = chartRef.current.timeScale().getVisibleLogicalRange()
      if (mainRange) rsiChartRef.current.timeScale().setVisibleLogicalRange(mainRange)
    }
  }, [showRsiPane, computedIndicators.rsi])

  // Mount & Sync MACD (12, 26, 9) Oscillator Sub-Pane ONLY when `isExpanded && activeOscillators.includes('macd')`
  const showMacdPane = isExpanded && workspace.activeOscillators.includes('macd')
  useEffect(() => {
    if (!showMacdPane || !macdContainerRef.current) return
    const el = macdContainerRef.current

    const macdChart = createChart(el, {
      width: Math.max(Math.floor(el.clientWidth), 320),
      height: Math.max(Math.floor(el.clientHeight), 126),
      layout: {
        background: { type: ColorType.Solid, color: '#080B14' },
        textColor: '#94A3B8',
        fontFamily: 'JetBrains Mono, ui-monospace, monospace',
        fontSize: 10,
      },
      grid: {
        vertLines: { color: '#1E2538' },
        horzLines: { color: '#1E2538' },
      },
      rightPriceScale: {
        borderColor: '#1E2538',
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: '#1E2538',
        timeVisible: intervalRef.current !== '1d',
        secondsVisible: false,
        rightOffset: 4,
        fixLeftEdge: false,
        tickMarkFormatter: (timeVal: Time, tickMarkType: TickMarkType) =>
          formatIstTickMark(timeVal, tickMarkType, intervalRef.current === '1d'),
      },
    })

    const histSeries = macdChart.addSeries(HistogramSeries, {
      priceLineVisible: false,
      lastValueVisible: false,
    })
    const mLine = macdChart.addSeries(LineSeries, {
      color: '#38BDF8',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
    })
    const sLine = macdChart.addSeries(LineSeries, {
      color: '#F59E0B',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: true,
    })

    macdChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      syncSubChartsLogicalRange(range, 'macd')
    })

    macdChartRef.current = macdChart
    macdHistRef.current = histSeries
    macdLineRef.current = mLine
    macdSignalRef.current = sLine

    if (chartRef.current) {
      const mainRange = chartRef.current.timeScale().getVisibleLogicalRange()
      if (mainRange) macdChart.timeScale().setVisibleLogicalRange(mainRange)
    }

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const w = Math.floor(entry.contentRect.width)
      const h = Math.floor(entry.contentRect.height)
      if (w > 0 && h > 0) macdChart.applyOptions({ width: w, height: h })
    })
    ro.observe(el)

    return () => {
      ro.disconnect()
      macdHistRef.current = null
      macdLineRef.current = null
      macdSignalRef.current = null
      macdChartRef.current = null
      macdChart.remove()
    }
  }, [showMacdPane, syncSubChartsLogicalRange])

  useEffect(() => {
    if (!showMacdPane || !macdHistRef.current || !macdLineRef.current || !macdSignalRef.current) {
      return
    }
    macdHistRef.current.setData(
      computedIndicators.macd.map((p) => ({
        time: p.time as UTCTimestamp,
        value: p.histogram,
        color: p.histColor,
      })),
    )
    macdLineRef.current.setData(
      computedIndicators.macd.map((p) => ({
        time: p.time as UTCTimestamp,
        value: p.macd,
      })),
    )
    macdSignalRef.current.setData(
      computedIndicators.macd.map((p) => ({
        time: p.time as UTCTimestamp,
        value: p.signal,
      })),
    )
    if (chartRef.current && macdChartRef.current) {
      const mainRange = chartRef.current.timeScale().getVisibleLogicalRange()
      if (mainRange) macdChartRef.current.timeScale().setVisibleLogicalRange(mainRange)
    }
  }, [showMacdPane, computedIndicators.macd])

  // 2. Load ascending unique OHLCV candles whenever symbol or timeframe changes
  useEffect(() => {
    let cancelled = false
    setLoading(true)

    const loadCandles = async () => {
      try {
        const res = await apiClient.getCandles(symbol, interval)
        if (cancelled) return

        const dedup = new Map<number, CandleBar>()
        for (const bar of res.candles) {
          if (Number.isFinite(bar.time) && bar.close > 0) {
            dedup.set(Math.trunc(bar.time), { ...bar })
          }
        }
        const sorted = Array.from(dedup.values()).sort((a, b) => a.time - b.time)

        if (sorted.length >= 2) {
          const tailStub = sorted[sorted.length - 1]
          if (
            Math.abs(tailStub.high - tailStub.low) < 1e-6 &&
            Math.abs(tailStub.open - tailStub.close) < 1e-6
          ) {
            const prevBar = sorted[sorted.length - 2]
            prevBar.close = tailStub.close
            prevBar.high = Math.max(prevBar.high, prevBar.open, tailStub.close)
            prevBar.low = Math.min(prevBar.low, prevBar.open, tailStub.close)
            prevBar.volume = prevBar.volume + tailStub.volume
            sorted.pop()
          }
        }

        const currentAuthSpot = liveSpotRef.current
        if (sorted.length === 0) {
          const anchor = currentAuthSpot > 0 ? currentAuthSpot : previousClose || 25800
          const nowSec = Math.floor(Date.now() / 1000)
          sorted.push({
            time: nowSec,
            open: previousClose > 0 ? previousClose : anchor,
            high: Math.max(anchor, previousClose || anchor),
            low: Math.min(anchor, previousClose || anchor),
            close: anchor,
            volume: 10000,
          })
        } else if (currentAuthSpot > 0) {
          const finalBar = sorted[sorted.length - 1]
          const syncedClose = Number(currentAuthSpot.toFixed(2))
          const offset = Number((syncedClose - finalBar.close).toFixed(2))
          const istDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' })
          if (Math.abs(offset) > 5.0 && (!isMarketOpenIstClient() || interval !== '1d')) {
            const lastSessionDay = istDateFmt.format(new Date(finalBar.time * 1000))
            for (let i = 0; i < sorted.length; i++) {
              const bar = sorted[i]
              const inTargetSession =
                interval === '1d' ||
                istDateFmt.format(new Date(bar.time * 1000)) === lastSessionDay
              if (!inTargetSession) continue
              const nextO = Number(Math.max(1, bar.open + offset).toFixed(2))
              const nextC =
                i === sorted.length - 1
                  ? syncedClose
                  : Number(Math.max(1, bar.close + offset).toFixed(2))
              const nextH = Number(Math.max(bar.high + offset, nextO, nextC).toFixed(2))
              const nextL = Number(Math.max(1, Math.min(bar.low + offset, nextO, nextC)).toFixed(2))
              bar.open = nextO
              bar.close = nextC
              bar.high = nextH
              bar.low = nextL
            }
          } else {
            if (
              sorted.length >= 2 &&
              Math.abs(finalBar.high - finalBar.low) < 1e-6 &&
              Math.abs(finalBar.open - syncedClose) < 1e-6
            ) {
              finalBar.open = sorted[sorted.length - 2].close
            }
            finalBar.close = syncedClose
            finalBar.high = Number(Math.max(finalBar.high, finalBar.open, syncedClose).toFixed(2))
            finalBar.low = Number(Math.min(finalBar.low, finalBar.open, syncedClose).toFixed(2))
          }
        }

        barsRef.current = sorted.map((b) => ({ ...b }))
        setBarsVersion((v) => v + 1)

        let minLow = Number.POSITIVE_INFINITY
        let maxHigh = Number.NEGATIVE_INFINITY
        for (const b of sorted) {
          if (b.low < minLow) minLow = b.low
          if (b.high > maxHigh) maxHigh = b.high
        }
        if (Number.isFinite(minLow) && Number.isFinite(maxHigh)) {
          const pad = Math.max((maxHigh - minLow) * 0.08, 1)
          setPriceBounds({ min: minLow - pad, max: maxHigh + pad })
        }

        const tail = sorted[sorted.length - 1]
        lastBarRef.current = { ...tail }
        setLatestOhlc({
          open: tail.open,
          high: tail.high,
          low: tail.low,
          close: tail.close,
        })

        const barsForRender =
          isExpanded && workspace.chartType === 'heikin_ashi' ? toHeikinAshi(sorted) : sorted
        applyChartStyleAndBars(barsForRender, interval, false)
      } catch {
        // Keep existing series if network hiccups
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void loadCandles()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, interval, previousClose])

  // 3. Configure autoscale expansion & Option Chain OI + PDH/PDL/PDC Session Price Lines
  useEffect(() => {
    const cSeries = candleSeriesRef.current
    if (!cSeries) return

    const showOiWalls = !isExpanded || workspace.fnoLevels.oiWalls
    const showMaxPain = !isExpanded || workspace.fnoLevels.maxPain
    const showPrevDay = isExpanded && workspace.fnoLevels.prevDayLevels
    const pd = computedIndicators.prevDay

    cSeries.applyOptions({
      autoscaleInfoProvider: autoFitOiLevels
        ? (baseImplementation: () => AutoscaleInfo | null): AutoscaleInfo | null => {
            const base = baseImplementation()
            if (!base || !base.priceRange) return base
            let minVal = base.priceRange.minValue
            let maxVal = base.priceRange.maxValue
            const candidateLevels = [
              showOiWalls ? maxCallOiStrike : null,
              showOiWalls ? maxPutOiStrike : null,
              showMaxPain ? maxPainStrike : null,
              showPrevDay ? pd?.pdh : null,
              showPrevDay ? pd?.pdl : null,
              showPrevDay ? pd?.pdc : null,
            ]
            for (const lvl of candidateLevels) {
              if (lvl && lvl > 0) {
                if (lvl < minVal) minVal = lvl
                if (lvl > maxVal) maxVal = lvl
              }
            }
            const pad = Math.max((maxVal - minVal) * 0.04, 10)
            return {
              ...base,
              priceRange: {
                minValue: minVal - pad,
                maxValue: maxVal + pad,
              },
            }
          }
        : undefined,
    })

    for (const existing of priceLinesRef.current) {
      try {
        cSeries.removePriceLine(existing)
      } catch {
        // Ignore stale handle
      }
    }
    priceLinesRef.current = []

    const nextLines: IPriceLine[] = []
    if (showOiWalls && maxCallOiStrike && maxCallOiStrike > 0 && oiVisibility.resVisible) {
      nextLines.push(
        cSeries.createPriceLine({
          price: maxCallOiStrike,
          color: '#FF3B5C',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'RES (Call OI)',
        }),
      )
    }
    if (showOiWalls && maxPutOiStrike && maxPutOiStrike > 0 && oiVisibility.supVisible) {
      nextLines.push(
        cSeries.createPriceLine({
          price: maxPutOiStrike,
          color: '#00E5A0',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'SUP (Put OI)',
        }),
      )
    }
    if (showMaxPain && maxPainStrike && maxPainStrike > 0 && oiVisibility.painVisible) {
      nextLines.push(
        cSeries.createPriceLine({
          price: maxPainStrike,
          color: '#A855F7',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: 'MAX PAIN',
        }),
      )
    }
    if (showPrevDay && pd) {
      if (oiVisibility.pdhVisible || autoFitOiLevels) {
        nextLines.push(
          cSeries.createPriceLine({
            price: pd.pdh,
            color: '#38BDF8',
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: 'PDH',
          }),
        )
      }
      if (oiVisibility.pdlVisible || autoFitOiLevels) {
        nextLines.push(
          cSeries.createPriceLine({
            price: pd.pdl,
            color: '#F59E0B',
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: 'PDL',
          }),
        )
      }
      if (oiVisibility.pdcVisible || autoFitOiLevels) {
        nextLines.push(
          cSeries.createPriceLine({
            price: pd.pdc,
            color: '#94A3B8',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: 'PDC',
          }),
        )
      }
    }
    priceLinesRef.current = nextLines
  }, [
    isExpanded,
    workspace.fnoLevels,
    computedIndicators.prevDay,
    maxCallOiStrike,
    maxPutOiStrike,
    maxPainStrike,
    oiVisibility,
    autoFitOiLevels,
    symbol,
    interval,
    loading,
  ])

  // 4. Synchronize final candle to authoritative liveSpot (both post-close anchor & live 9:15–15:30 IST ticks)
  useEffect(() => {
    if (liveSpot <= 0) return
    const chart = chartRef.current
    const cSeries = candleSeriesRef.current
    const lSeries = closeLineSeriesRef.current
    const vSeries = volumeSeriesRef.current
    const prev = lastBarRef.current
    if (!cSeries || !prev) return

    const syncedSpot = Number(liveSpot.toFixed(2))
    const marketOpen = isMarketOpenIstClient()
    if (!marketOpen && Math.abs(prev.close - syncedSpot) < 0.01) return

    if (!marketOpen && Math.abs(syncedSpot - prev.close) > 5.0 && barsRef.current.length > 0) {
      const offset = Number((syncedSpot - prev.close).toFixed(2))
      const istDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' })
      const allBars = barsRef.current.map((b) => ({ ...b }))
      const lastDay = istDateFmt.format(new Date(allBars[allBars.length - 1].time * 1000))
      for (let i = 0; i < allBars.length; i++) {
        const bar = allBars[i]
        const inSession =
          interval === '1d' || istDateFmt.format(new Date(bar.time * 1000)) === lastDay
        if (!inSession) continue
        const nextO = Number(Math.max(1, bar.open + offset).toFixed(2))
        const nextC =
          i === allBars.length - 1
            ? syncedSpot
            : Number(Math.max(1, bar.close + offset).toFixed(2))
        const nextH = Number(Math.max(bar.high + offset, nextO, nextC).toFixed(2))
        const nextL = Number(Math.max(1, Math.min(bar.low + offset, nextO, nextC)).toFixed(2))
        bar.open = nextO
        bar.close = nextC
        bar.high = nextH
        bar.low = nextL
      }
      barsRef.current = allBars
      setBarsVersion((v) => v + 1)
      const tailShifted = allBars[allBars.length - 1]
      lastBarRef.current = { ...tailShifted }
      if (!isHoveringRef.current) {
        setLatestOhlc({
          open: tailShifted.open,
          high: tailShifted.high,
          low: tailShifted.low,
          close: tailShifted.close,
        })
      }
      return
    }

    const stepSec =
      TIMEFRAME_OPTIONS.find((opt) => opt.id === interval)?.seconds ?? 300
    const nowSec = Math.floor(Date.now() / 1000)
    const rawBucket =
      !marketOpen || interval === '1d'
        ? prev.time
        : Math.floor(nowSec / stepSec) * stepSec
    const bucketTime = Math.max(prev.time, rawBucket)

    let nextBar: CandleBar
    if (bucketTime === prev.time) {
      nextBar = {
        time: prev.time,
        open: prev.open,
        high: Number(Math.max(prev.high, prev.open, syncedSpot).toFixed(2)),
        low: Number(Math.min(prev.low, prev.open, syncedSpot).toFixed(2)),
        close: syncedSpot,
        volume: prev.volume,
      }
    } else {
      nextBar = {
        time: bucketTime,
        open: prev.close,
        high: Number(Math.max(prev.close, syncedSpot).toFixed(2)),
        low: Number(Math.min(prev.close, syncedSpot).toFixed(2)),
        close: syncedSpot,
        volume: Math.max(Math.round(prev.volume * 0.25), 1000),
      }
    }

    lastBarRef.current = nextBar
    if (barsRef.current.length > 0) {
      const lastIdx = barsRef.current.length - 1
      if (barsRef.current[lastIdx].time === nextBar.time) {
        barsRef.current[lastIdx] = { ...nextBar }
      } else {
        barsRef.current.push({ ...nextBar })
      }
      setBarsVersion((v) => v + 1)
    }

    setPriceBounds((cur) =>
      cur
        ? {
            min: Math.min(cur.min, nextBar.low),
            max: Math.max(cur.max, nextBar.high),
          }
        : { min: nextBar.low, max: nextBar.high },
    )

    if (isExpanded && workspace.chartType === 'heikin_ashi' && barsRef.current.length > 0) {
      const haBars = toHeikinAshi(barsRef.current)
      const haLast = haBars[haBars.length - 1]
      cSeries.update({
        time: haLast.time as UTCTimestamp,
        open: haLast.open,
        high: haLast.high,
        low: haLast.low,
        close: haLast.close,
      })
      lSeries?.update({
        time: haLast.time as UTCTimestamp,
        value: haLast.close,
      })
    } else {
      cSeries.update({
        time: nextBar.time as UTCTimestamp,
        open: nextBar.open,
        high: nextBar.high,
        low: nextBar.low,
        close: nextBar.close,
      })
      lSeries?.update({
        time: nextBar.time as UTCTimestamp,
        value: nextBar.close,
      })
    }

    vSeries?.update({
      time: nextBar.time as UTCTimestamp,
      value: nextBar.volume,
      color:
        nextBar.close >= nextBar.open
          ? 'rgba(0, 229, 160, 0.36)'
          : 'rgba(255, 59, 92, 0.36)',
    })
    chart?.timeScale().scrollToRealTime()

    if (!isHoveringRef.current) {
      setLatestOhlc({
        open: nextBar.open,
        high: nextBar.high,
        low: nextBar.low,
        close: nextBar.close,
      })
    }
  }, [liveSpot, interval, isExpanded, workspace.chartType])

  // Dynamic Legend Readout Values (updates live on crosshair hover or defaults to latest candle)
  const legendEntries = useMemo(() => {
    if (!isExpanded) return []
    const hiddenSet = new Set(workspace.hiddenOverlays)

    const lookupAtTime = <T extends { time: number }>(arr: readonly T[]): T | null => {
      if (arr.length === 0) return null
      if (hoverTimeSec === null) return arr[arr.length - 1]
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].time <= hoverTimeSec) return arr[i]
      }
      return arr[0]
    }

    return OVERLAY_CATALOG.filter((m) => workspace.activeOverlays.includes(m.id)).map((meta) => {
      const hidden = hiddenSet.has(meta.id)
      let color = workspace.overlayColors[meta.id] ?? meta.defaultColor
      let valueText = '—'

      if (meta.id === 'bb') {
        const pt = lookupAtTime(computedIndicators.bb)
        if (pt) {
          valueText = `${formatStrike(pt.lower, 1)} / ${formatStrike(pt.basis, 1)} / ${formatStrike(pt.upper, 1)}`
        }
      } else if (meta.id === 'supertrend') {
        const pt = lookupAtTime(computedIndicators.supertrend)
        if (pt) {
          color = pt.color
          valueText = `${formatStrike(pt.value, 2)} ${pt.direction === 1 ? '▲' : '▼'}`
        }
      } else {
        const pts = computedIndicators.singleLines.get(meta.id) ?? []
        const pt = lookupAtTime(pts)
        if (pt) {
          valueText = formatStrike(pt.value, 2)
        }
      }

      return {
        id: meta.id,
        shortLabel: meta.shortLabel,
        color,
        hidden,
        valueText,
      }
    })
  }, [
    isExpanded,
    workspace.activeOverlays,
    workspace.hiddenOverlays,
    workspace.overlayColors,
    computedIndicators,
    hoverTimeSec,
  ])

  const rsiReadout = useMemo(() => {
    if (!showRsiPane || computedIndicators.rsi.length === 0) return null
    if (hoverTimeSec !== null) {
      for (let i = computedIndicators.rsi.length - 1; i >= 0; i--) {
        if (computedIndicators.rsi[i].time <= hoverTimeSec) {
          return computedIndicators.rsi[i].value
        }
      }
    }
    return computedIndicators.rsi[computedIndicators.rsi.length - 1].value
  }, [showRsiPane, computedIndicators.rsi, hoverTimeSec])

  const macdReadout = useMemo(() => {
    if (!showMacdPane || computedIndicators.macd.length === 0) return null
    if (hoverTimeSec !== null) {
      for (let i = computedIndicators.macd.length - 1; i >= 0; i--) {
        if (computedIndicators.macd[i].time <= hoverTimeSec) {
          return computedIndicators.macd[i]
        }
      }
    }
    return computedIndicators.macd[computedIndicators.macd.length - 1]
  }, [showMacdPane, computedIndicators.macd, hoverTimeSec])

  const toggleOverlay = (id: OverlayIndicatorId) => {
    setWorkspace((prev) => {
      const exists = prev.activeOverlays.includes(id)
      return {
        ...prev,
        activeOverlays: exists
          ? prev.activeOverlays.filter((x) => x !== id)
          : [...prev.activeOverlays, id],
        hiddenOverlays: prev.hiddenOverlays.filter((x) => x !== id),
      }
    })
  }

  const toggleOverlayVisibility = (id: OverlayIndicatorId) => {
    setWorkspace((prev) => {
      const hidden = prev.hiddenOverlays.includes(id)
      return {
        ...prev,
        hiddenOverlays: hidden
          ? prev.hiddenOverlays.filter((x) => x !== id)
          : [...prev.hiddenOverlays, id],
      }
    })
  }

  const setOverlayColor = (id: OverlayIndicatorId, color: string) => {
    setWorkspace((prev) => ({
      ...prev,
      overlayColors: { ...prev.overlayColors, [id]: color },
    }))
  }

  const toggleOscillator = (id: OscillatorId) => {
    setWorkspace((prev) => {
      const exists = prev.activeOscillators.includes(id)
      return {
        ...prev,
        activeOscillators: exists
          ? prev.activeOscillators.filter((x) => x !== id)
          : [...prev.activeOscillators, id],
      }
    })
  }

  const activeOhlc = hoverOhlc ?? latestOhlc
  const candleUp = activeOhlc ? activeOhlc.close >= activeOhlc.open : true
  const ohlcColorCls = candleUp ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'
  const activeIndicatorCount =
    workspace.activeOverlays.length + workspace.activeOscillators.length

  // ============================================================================
  // 1. COLLAPSED INLINE VIEW (STRICTLY MINIMAL — ZERO PRO CONTROLS OR OVERLAYS)
  // ============================================================================
  if (!isExpanded) {
    return (
      <section className="glass-panel rounded-xl p-3.5 space-y-2.5">
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 border-b border-[#1E2538]/60 pb-2.5 font-mono text-xs tabular-nums">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-[#F1F5F9]">{displayName}</span>
              <span className="rounded bg-[#171D2B] border border-[#1E2538] px-1.5 py-0.5 text-[10px] font-semibold text-[#38BDF8]">
                {TIMEFRAME_OPTIONS.find((t) => t.id === interval)?.label ?? interval} · IST
              </span>
              {loading && (
                <span className="text-[10px] font-semibold text-[#A855F7]">LOADING...</span>
              )}
            </div>

            {activeOhlc && (
              <div className="flex flex-wrap items-center gap-2.5 text-[11px]">
                <span className="text-[#94A3B8]">
                  O <strong className={ohlcColorCls}>{formatStrike(activeOhlc.open, 2)}</strong>
                </span>
                <span className="text-[#94A3B8]">
                  H <strong className="text-[#00E5A0]">{formatStrike(activeOhlc.high, 2)}</strong>
                </span>
                <span className="text-[#94A3B8]">
                  L <strong className="text-[#FF3B5C]">{formatStrike(activeOhlc.low, 2)}</strong>
                </span>
                <span className="text-[#94A3B8]">
                  C <strong className={ohlcColorCls}>{formatStrike(activeOhlc.close, 2)}</strong>
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="hidden md:flex items-center gap-2.5 text-[10px] text-[#94A3B8]">
              {maxCallOiStrike && oiVisibility.resVisible && (
                <span className="flex items-center gap-1 text-[#FF3B5C]">
                  <span className="inline-block w-3 border-t border-dashed border-[#FF3B5C]" />
                  RES {formatStrike(maxCallOiStrike, 0)}
                </span>
              )}
              {maxPutOiStrike && oiVisibility.supVisible && (
                <span className="flex items-center gap-1 text-[#00E5A0]">
                  <span className="inline-block w-3 border-t border-dashed border-[#00E5A0]" />
                  SUP {formatStrike(maxPutOiStrike, 0)}
                </span>
              )}
              {maxPainStrike && oiVisibility.painVisible && (
                <span className="flex items-center gap-1 text-[#C084FC]">
                  <span className="inline-block w-3 border-t border-dotted border-[#A855F7]" />
                  PAIN {formatStrike(maxPainStrike, 0)}
                </span>
              )}
            </div>

            {(maxCallOiStrike || maxPutOiStrike || maxPainStrike) && (
              <button
                type="button"
                onClick={() => setAutoFitOiLevels((prev) => !prev)}
                title={
                  autoFitOiLevels
                    ? 'Collapse Y-axis back to tight intraday candle range'
                    : 'Expand Y-axis to fit Call OI Resistance, Put OI Support, and Max Pain strikes'
                }
                className={`rounded-md border px-2 py-1 text-[10px] font-semibold transition-colors cursor-pointer ${
                  autoFitOiLevels
                    ? 'border-[#00B4D8]/60 bg-[#00B4D8]/15 text-[#38BDF8]'
                    : 'border-[#1E2538] bg-[#090B10] text-[#94A3B8] hover:text-[#F1F5F9]'
                }`}
              >
                Auto-fit OI Levels{!autoFitOiLevels && oiVisibility.hasOffscreenOi ? ' (+)' : ''}
              </button>
            )}

            <div className="flex items-center rounded-md border border-[#1E2538] bg-[#090B10] p-0.5">
              {TIMEFRAME_OPTIONS.map((tf) => (
                <button
                  key={tf.id}
                  type="button"
                  onClick={() => setIntervalState(tf.id)}
                  className={`rounded px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                    interval === tf.id
                      ? 'bg-[#00B4D8] text-[#090B10]'
                      : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                  }`}
                >
                  {tf.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="relative pl-5 pr-1 rounded-lg bg-[#080B14] border border-[#1E2538]/40">
          <div ref={containerRef} className="h-[360px] w-full overflow-hidden rounded-lg" />

          <div
            title="Cash spot indices have no direct exchange share volume; bars reflect constituent / activity proxy volume."
            className="pointer-events-none absolute bottom-[52px] left-7 z-10 rounded bg-[#090B10]/80 px-1.5 py-0.5 font-mono text-[9px] font-medium tracking-wide text-[#64748B]"
          >
            Constituent / Proxy Volume
          </div>

          <button
            type="button"
            onClick={() => setIsExpanded(true)}
            title="Expand Chart"
            aria-label="Expand Chart"
            className="absolute bottom-10 right-[84px] z-20 bg-[#111520]/85 hover:bg-[#1E2538] border border-[#2A334D] hover:border-[#00B4D8]/60 text-slate-200 rounded-lg p-2 backdrop-blur-sm shadow-lg transition-all cursor-pointer"
          >
            <Maximize2 className="h-4 w-4" />
          </button>
        </div>
      </section>
    )
  }

  // ============================================================================
  // 2. FULLSCREEN PRO TERMINAL WORKSPACE (REACT PORTAL)
  // ============================================================================
  const showBbPolygon =
    workspace.activeOverlays.includes('bb') && !workspace.hiddenOverlays.includes('bb')

  const fullscreenModal = (
    <section
      role="dialog"
      aria-modal="true"
      aria-label={`${displayName} Pro Fullscreen Charting Workspace`}
      className="fixed inset-0 z-50 bg-[#05070c] flex flex-col p-3.5 gap-2.5 select-none"
      onClick={() => {
        if (openMenu !== null) setOpenMenu(null)
      }}
    >
      {/* TOP PRO TOOLBAR */}
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#1E2538] bg-[#0B0E17] px-3.5 py-2 font-mono text-xs tabular-nums">
        {/* Left: Symbol, Timeframe Pill, & Live OHLC Readout */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold text-[#F1F5F9]">{displayName}</span>
            <span className="rounded bg-[#171D2B] border border-[#1E2538] px-1.5 py-0.5 text-[10px] font-semibold text-[#38BDF8]">
              {TIMEFRAME_OPTIONS.find((t) => t.id === interval)?.label ?? interval} · PRO
            </span>
            {loading && (
              <span className="text-[10px] font-semibold text-[#A855F7]">LOADING...</span>
            )}
          </div>

          {activeOhlc && (
            <div className="flex flex-wrap items-center gap-2.5 text-[11px]">
              <span className="text-[#94A3B8]">
                O <strong className={ohlcColorCls}>{formatStrike(activeOhlc.open, 2)}</strong>
              </span>
              <span className="text-[#94A3B8]">
                H <strong className="text-[#00E5A0]">{formatStrike(activeOhlc.high, 2)}</strong>
              </span>
              <span className="text-[#94A3B8]">
                L <strong className="text-[#FF3B5C]">{formatStrike(activeOhlc.low, 2)}</strong>
              </span>
              <span className="text-[#94A3B8]">
                C <strong className={ohlcColorCls}>{formatStrike(activeOhlc.close, 2)}</strong>
              </span>
            </div>
          )}
        </div>

        {/* Right: Timeframe | Chart Type | Indicators (fx) | F&O Levels | Magnet | Minimize (Esc) */}
        <div
          className="flex flex-wrap items-center gap-2"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Timeframe Switcher */}
          <div className="flex items-center rounded-md border border-[#1E2538] bg-[#070A12] p-0.5">
            {TIMEFRAME_OPTIONS.map((tf) => (
              <button
                key={tf.id}
                type="button"
                onClick={() => setIntervalState(tf.id)}
                className={`rounded px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                  interval === tf.id
                    ? 'bg-[#00B4D8] text-[#05070c]'
                    : 'text-[#94A3B8] hover:text-[#F1F5F9]'
                }`}
              >
                {tf.label}
              </button>
            ))}
          </div>

          {/* Chart Type Selector (Candles | Hollow | Heikin-Ashi | Line) */}
          <div className="relative">
            <button
              type="button"
              onClick={() =>
                setOpenMenu((cur) => (cur === 'chart_type' ? null : 'chart_type'))
              }
              className="inline-flex items-center gap-1.5 rounded-md border border-[#1E2538] bg-[#111520] hover:border-[#00B4D8]/60 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 cursor-pointer"
            >
              <Activity className="h-3.5 w-3.5 text-[#38BDF8]" />
              <span>
                {CHART_TYPE_OPTIONS.find((c) => c.id === workspace.chartType)?.label ?? 'Candles'}
              </span>
              <ChevronDown className="h-3 w-3 text-[#94A3B8]" />
            </button>

            {openMenu === 'chart_type' && (
              <div className="absolute right-0 mt-1.5 z-40 w-40 rounded-lg border border-[#2A334D] bg-[#0B0E17] p-1 shadow-2xl">
                {CHART_TYPE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setWorkspace((prev) => ({ ...prev, chartType: opt.id }))
                      setOpenMenu(null)
                    }}
                    className={`flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-[11px] font-medium cursor-pointer ${
                      workspace.chartType === opt.id
                        ? 'bg-[#00B4D8]/15 text-[#38BDF8]'
                        : 'text-slate-300 hover:bg-[#171D2B]'
                    }`}
                  >
                    <span>{opt.label}</span>
                    {workspace.chartType === opt.id && (
                      <span className="h-1.5 w-1.5 rounded-full bg-[#00B4D8]" />
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Indicators (fx) Popover */}
          <div className="relative">
            <button
              type="button"
              onClick={() =>
                setOpenMenu((cur) => (cur === 'indicators' ? null : 'indicators'))
              }
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] font-semibold cursor-pointer ${
                activeIndicatorCount > 0
                  ? 'border-[#00B4D8]/60 bg-[#00B4D8]/12 text-[#38BDF8]'
                  : 'border-[#1E2538] bg-[#111520] text-slate-200 hover:border-[#00B4D8]/60'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span className="italic font-serif text-xs">fx</span>
              <span>Indicators</span>
              {activeIndicatorCount > 0 && (
                <span className="rounded-full bg-[#00B4D8]/25 px-1.5 py-0.2 text-[10px] text-[#38BDF8]">
                  {activeIndicatorCount}
                </span>
              )}
            </button>

            {openMenu === 'indicators' && (
              <div className="absolute right-0 mt-1.5 z-40 w-80 max-h-[78vh] overflow-y-auto rounded-xl border border-[#2A334D] bg-[#0B0E17] p-3 shadow-2xl space-y-3">
                <div>
                  <div className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8] mb-1.5">
                    Price-Pane Overlays
                  </div>
                  <div className="space-y-1">
                    {OVERLAY_CATALOG.map((item) => {
                      const active = workspace.activeOverlays.includes(item.id)
                      const activeColor =
                        workspace.overlayColors[item.id] ?? item.defaultColor
                      return (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-[#171D2B]"
                        >
                          <label className="flex items-center gap-2 text-[11px] text-slate-200 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={active}
                              onChange={() => toggleOverlay(item.id)}
                              className="accent-[#00B4D8] cursor-pointer"
                            />
                            <span>{item.label}</span>
                          </label>
                          {item.id !== 'supertrend' && (
                            <div className="flex items-center gap-1">
                              {COLOR_SWATCHES.slice(0, 4).map((sw) => (
                                <button
                                  key={sw}
                                  type="button"
                                  title={`Color ${sw}`}
                                  onClick={() => setOverlayColor(item.id, sw)}
                                  className={`h-3 w-3 rounded-full border cursor-pointer ${
                                    activeColor === sw
                                      ? 'border-white scale-110'
                                      : 'border-transparent opacity-70 hover:opacity-100'
                                  }`}
                                  style={{ backgroundColor: sw }}
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div className="border-t border-[#1E2538] pt-2.5">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8] mb-1.5">
                    Oscillator Sub-Panes
                  </div>
                  <div className="space-y-1">
                    {(
                      [
                        { id: 'rsi', label: 'RSI (14) · 70 / 30 Bands', badge: '#C084FC' },
                        { id: 'macd', label: 'MACD (12, 26, 9) · Histogram', badge: '#38BDF8' },
                      ] as const
                    ).map((osc) => {
                      const active = workspace.activeOscillators.includes(osc.id)
                      return (
                        <label
                          key={osc.id}
                          className="flex items-center justify-between rounded-lg px-2 py-1.5 text-[11px] text-slate-200 hover:bg-[#171D2B] cursor-pointer"
                        >
                          <span className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={active}
                              onChange={() => toggleOscillator(osc.id)}
                              className="accent-[#00B4D8] cursor-pointer"
                            />
                            <span>{osc.label}</span>
                          </span>
                          <span
                            className="h-2.5 w-2.5 rounded-full"
                            style={{ backgroundColor: osc.badge }}
                          />
                        </label>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* F&O Session Levels Popover */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((cur) => (cur === 'fno' ? null : 'fno'))}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#1E2538] bg-[#111520] hover:border-[#00B4D8]/60 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 cursor-pointer"
            >
              <Layers className="h-3.5 w-3.5 text-[#A855F7]" />
              <span>F&amp;O Levels</span>
              <ChevronDown className="h-3 w-3 text-[#94A3B8]" />
            </button>

            {openMenu === 'fno' && (
              <div className="absolute right-0 mt-1.5 z-40 w-64 rounded-xl border border-[#2A334D] bg-[#0B0E17] p-3 shadow-2xl space-y-2">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8]">
                  Options &amp; Session Levels
                </div>
                <label className="flex items-center justify-between rounded px-2 py-1.5 text-[11px] text-slate-200 hover:bg-[#171D2B] cursor-pointer">
                  <span>Call / Put OI Walls (RES / SUP)</span>
                  <input
                    type="checkbox"
                    checked={workspace.fnoLevels.oiWalls}
                    onChange={(e) =>
                      setWorkspace((prev) => ({
                        ...prev,
                        fnoLevels: { ...prev.fnoLevels, oiWalls: e.target.checked },
                      }))
                    }
                    className="accent-[#00B4D8] cursor-pointer"
                  />
                </label>
                <label className="flex items-center justify-between rounded px-2 py-1.5 text-[11px] text-slate-200 hover:bg-[#171D2B] cursor-pointer">
                  <span>Max Pain Strike</span>
                  <input
                    type="checkbox"
                    checked={workspace.fnoLevels.maxPain}
                    onChange={(e) =>
                      setWorkspace((prev) => ({
                        ...prev,
                        fnoLevels: { ...prev.fnoLevels, maxPain: e.target.checked },
                      }))
                    }
                    className="accent-[#00B4D8] cursor-pointer"
                  />
                </label>
                <label className="flex items-center justify-between rounded px-2 py-1.5 text-[11px] text-slate-200 hover:bg-[#171D2B] cursor-pointer">
                  <span>Prev Day High / Low / Close</span>
                  <input
                    type="checkbox"
                    checked={workspace.fnoLevels.prevDayLevels}
                    onChange={(e) =>
                      setWorkspace((prev) => ({
                        ...prev,
                        fnoLevels: { ...prev.fnoLevels, prevDayLevels: e.target.checked },
                      }))
                    }
                    className="accent-[#00B4D8] cursor-pointer"
                  />
                </label>
                {computedIndicators.prevDay && (
                  <div className="rounded-lg border border-[#1E2538] bg-[#070A12] px-2.5 py-1.5 text-[10px] text-[#94A3B8] space-y-0.5">
                    <div className="flex justify-between">
                      <span>PDH:</span>
                      <strong className="text-[#38BDF8]">
                        {formatStrike(computedIndicators.prevDay.pdh, 2)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span>PDL:</span>
                      <strong className="text-[#F59E0B]">
                        {formatStrike(computedIndicators.prevDay.pdl, 2)}
                      </strong>
                    </div>
                    <div className="flex justify-between">
                      <span>PDC:</span>
                      <strong className="text-slate-200">
                        {formatStrike(computedIndicators.prevDay.pdc, 2)}
                      </strong>
                    </div>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => setAutoFitOiLevels((prev) => !prev)}
                  className={`w-full rounded-md border px-2.5 py-1.5 text-[10.5px] font-semibold cursor-pointer ${
                    autoFitOiLevels
                      ? 'border-[#00B4D8]/60 bg-[#00B4D8]/15 text-[#38BDF8]'
                      : 'border-[#1E2538] bg-[#111520] text-[#94A3B8] hover:text-slate-100'
                  }`}
                >
                  {autoFitOiLevels
                    ? 'Auto-fit All Levels: ON'
                    : 'Auto-fit Y-Axis to Offscreen Levels'}
                </button>
              </div>
            )}
          </div>

          {/* Magnet Mode (OHLC Snap) Toggle */}
          <button
            type="button"
            onClick={() =>
              setWorkspace((prev) => ({
                ...prev,
                magnetEnabled: !prev.magnetEnabled,
              }))
            }
            title="Magnet Mode: Snap drawings & crosshair to nearest candle Open / High / Low / Close (14px)"
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-[11px] font-semibold cursor-pointer ${
              workspace.magnetEnabled
                ? 'border-[#00B4D8]/65 bg-[#00B4D8]/18 text-[#38BDF8]'
                : 'border-[#1E2538] bg-[#111520] text-[#94A3B8] hover:text-slate-100'
            }`}
          >
            <Magnet className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Magnet</span>
          </button>

          {/* Minimize (Esc) Button */}
          <button
            type="button"
            onClick={() => setIsExpanded(false)}
            title="Minimize Chart (Esc)"
            className="inline-flex items-center gap-1.5 rounded-md border border-[#2A334D] bg-[#111520] hover:border-[#00B4D8]/60 hover:bg-[#1E2538] px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 transition-colors cursor-pointer"
          >
            <Minimize2 className="h-3.5 w-3.5 text-[#38BDF8]" />
            <span>Minimize</span>
            <kbd className="rounded border border-[#1E2538] bg-[#090B10] px-1 py-0.2 text-[9.5px] font-medium text-[#94A3B8]">
              Esc
            </kbd>
          </button>
        </div>
      </header>

      {/* WORKSPACE BODY: 44px Left Vertical Drawing Rail + Right Stacked Charts Column */}
      <div className="flex-1 min-h-0 w-full flex gap-2.5">
        {/* LEFT VERTICAL DRAWING RAIL (44px wide, Midnight Obsidian #0B0E17) */}
        <aside
          aria-label="Drawing Tools Rail"
          className="w-[44px] shrink-0 rounded-xl border border-[#1E2538] bg-[#0B0E17] py-2 flex flex-col items-center justify-between"
        >
          <div className="flex flex-col items-center gap-1">
            {DRAWING_RAIL_TOOLS.map((tool) => {
              const Icon = tool.icon
              const isActive = activeTool === tool.id
              return (
                <button
                  key={tool.id}
                  type="button"
                  title={tool.label}
                  aria-label={tool.label}
                  onClick={() => {
                    setActiveTool(tool.id)
                    setDraftStart(null)
                    if (tool.id !== 'cursor') {
                      setSelectedDrawingId(null)
                    }
                  }}
                  className={`h-8 w-8 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-[#00B4D8] text-[#05070c] shadow-[0_0_10px_rgba(0,180,216,0.45)]'
                      : 'text-[#94A3B8] hover:bg-[#171D2B] hover:text-[#F1F5F9]'
                  }`}
                >
                  <Icon className="h-4 w-4" />
                </button>
              )
            })}
          </div>

          <div className="flex flex-col items-center gap-1 border-t border-[#1E2538] pt-2">
            <button
              type="button"
              title={
                stayInDrawingMode
                  ? 'Stay in Drawing Mode: ON'
                  : 'Stay in Drawing Mode: OFF (returns to Cursor after drawing)'
              }
              onClick={() => setStayInDrawingMode((v) => !v)}
              className={`h-8 w-8 rounded-lg flex items-center justify-center cursor-pointer ${
                stayInDrawingMode
                  ? 'bg-[#00B4D8]/20 text-[#38BDF8] border border-[#00B4D8]/50'
                  : 'text-[#94A3B8] hover:bg-[#171D2B] hover:text-[#F1F5F9]'
              }`}
            >
              {stayInDrawingMode ? (
                <Lock className="h-3.5 w-3.5" />
              ) : (
                <Unlock className="h-3.5 w-3.5" />
              )}
            </button>

            <button
              type="button"
              title="Undo Last Drawing Action (Ctrl+Z)"
              disabled={undoStack.length === 0}
              onClick={handleUndoDrawing}
              className="h-8 w-8 rounded-lg flex items-center justify-center text-[#94A3B8] hover:bg-[#171D2B] hover:text-[#F1F5F9] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              title={drawingsVisible ? 'Hide All Drawings' : 'Show All Drawings'}
              onClick={() => setDrawingsVisible((v) => !v)}
              className={`h-8 w-8 rounded-lg flex items-center justify-center cursor-pointer ${
                !drawingsVisible
                  ? 'bg-amber-500/15 text-amber-300'
                  : 'text-[#94A3B8] hover:bg-[#171D2B] hover:text-[#F1F5F9]'
              }`}
            >
              {drawingsVisible ? (
                <Eye className="h-3.5 w-3.5" />
              ) : (
                <EyeOff className="h-3.5 w-3.5" />
              )}
            </button>

            <button
              type="button"
              title="Clear All Drawings"
              disabled={workspace.drawings.length === 0}
              onClick={handleClearAllDrawings}
              className="h-8 w-8 rounded-lg flex items-center justify-center text-[#94A3B8] hover:bg-[#FF3B5C]/15 hover:text-[#FF3B5C] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </aside>

        {/* MAIN CHART + STACKED OSCILLATOR SUB-PANES */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col gap-2">
          {/* Main Price + Volume Canvas + Top-Left Dynamic Legend + SVG Drawing Overlay */}
          <div className="relative flex-1 min-h-[240px] pl-5 pr-1 rounded-xl bg-[#080B14] border border-[#1E2538]/70 flex flex-col overflow-hidden">
            <div ref={containerRef} className="flex-1 min-h-0 w-full overflow-hidden rounded-lg" />

            {/* Top-Left Dynamic Overlay Legend Strip */}
            {legendEntries.length > 0 && (
              <div className="pointer-events-auto absolute top-2.5 left-7 z-20 flex flex-wrap items-center gap-1.5 max-w-[78%]">
                {legendEntries.map((item) => (
                  <div
                    key={item.id}
                    className={`inline-flex items-center gap-1.5 rounded-md border border-[#1E2538] bg-[#090B10]/90 px-2 py-0.5 font-mono text-[10px] backdrop-blur-sm ${
                      item.hidden ? 'opacity-50' : ''
                    }`}
                  >
                    <span
                      className="h-2 w-2 rounded-full shrink-0"
                      style={{ backgroundColor: item.color }}
                    />
                    <span className="font-semibold text-slate-200">{item.shortLabel}:</span>
                    <span className="font-bold tabular-nums" style={{ color: item.color }}>
                      {item.valueText}
                    </span>
                    <button
                      type="button"
                      title={item.hidden ? `Show ${item.shortLabel}` : `Hide ${item.shortLabel}`}
                      onClick={() => toggleOverlayVisibility(item.id)}
                      className="text-[#64748B] hover:text-slate-200 cursor-pointer ml-0.5"
                    >
                      {item.hidden ? (
                        <EyeOff className="h-2.5 w-2.5" />
                      ) : (
                        <Eye className="h-2.5 w-2.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      title={`Remove ${item.shortLabel}`}
                      onClick={() => toggleOverlay(item.id)}
                      className="text-[#64748B] hover:text-[#FF3B5C] cursor-pointer"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Active Tool Helper Banner while placing 1st / 2nd point */}
            {activeTool !== 'cursor' && (
              <div className="pointer-events-none absolute top-2.5 right-[92px] z-20 rounded-md border border-[#00B4D8]/50 bg-[#0B0E17]/92 px-2.5 py-1 font-mono text-[10px] font-semibold text-[#38BDF8] shadow-md">
                {activeTool === 'horizontal' || activeTool === 'vertical'
                  ? `Click chart to place ${activeTool} line · Esc to cancel`
                  : draftStart
                    ? 'Click 2nd anchor point to finish · Esc to cancel'
                    : `Click 1st anchor point (${activeTool}) · Esc to cancel`}
              </div>
            )}

            {/* Coordinate-Synced SVG Drawing & Bollinger Fill Overlay */}
            <ChartDrawingOverlay
              chart={overlayHandles?.chart ?? null}
              candleSeries={overlayHandles?.candleSeries ?? null}
              containerEl={overlayHandles?.containerEl ?? null}
              bars={displayBars}
              activeTool={activeTool}
              onToolChange={setActiveTool}
              stayInDrawingMode={stayInDrawingMode}
              magnetEnabled={workspace.magnetEnabled}
              drawingsVisible={drawingsVisible}
              drawings={workspace.drawings}
              selectedDrawingId={selectedDrawingId}
              onSelectDrawing={setSelectedDrawingId}
              onAddDrawing={handleAddDrawing}
              onUpdateDrawing={handleUpdateDrawing}
              onDeleteDrawing={handleDeleteDrawing}
              draftStart={draftStart}
              onDraftStartChange={setDraftStart}
              projectionTick={projectionTick}
              bollingerBands={showBbPolygon ? computedIndicators.bb : undefined}
            />

            <div
              title="Cash spot indices have no direct exchange share volume; bars reflect constituent / activity proxy volume."
              className="pointer-events-none absolute bottom-[52px] left-7 z-10 rounded bg-[#090B10]/80 px-1.5 py-0.5 font-mono text-[9px] font-medium tracking-wide text-[#64748B]"
            >
              Constituent / Proxy Volume
            </div>

            {/* Floating Bottom-Right Minimize Button */}
            <button
              type="button"
              onClick={() => setIsExpanded(false)}
              title="Minimize Chart (Esc)"
              aria-label="Minimize Chart (Esc)"
              className="absolute bottom-10 right-[84px] z-20 bg-[#111520]/85 hover:bg-[#1E2538] border border-[#2A334D] hover:border-[#00B4D8]/60 text-slate-200 rounded-lg p-2 backdrop-blur-sm shadow-lg transition-all cursor-pointer"
            >
              <Minimize2 className="h-4 w-4" />
            </button>
          </div>

          {/* OSCILLATOR SUB-PANE 1: RSI (14) */}
          {showRsiPane && (
            <div className="relative h-[126px] shrink-0 pl-5 pr-1 rounded-xl bg-[#080B14] border border-[#1E2538]/70 overflow-hidden">
              <div ref={rsiContainerRef} className="h-full w-full" />
              <div className="pointer-events-auto absolute top-1.5 left-7 z-20 inline-flex items-center gap-2 rounded border border-[#1E2538] bg-[#090B10]/90 px-2 py-0.5 font-mono text-[10px] tabular-nums">
                <span className="font-semibold text-[#C084FC]">RSI (14):</span>
                <strong className="text-[#F1F5F9]">
                  {rsiReadout !== null ? rsiReadout.toFixed(2) : '—'}
                </strong>
                <span className="text-[9px] text-[#64748B]">(70 / 30)</span>
                <button
                  type="button"
                  title="Close RSI (14) pane"
                  onClick={() => toggleOscillator('rsi')}
                  className="text-[#64748B] hover:text-[#FF3B5C] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            </div>
          )}

          {/* OSCILLATOR SUB-PANE 2: MACD (12, 26, 9) */}
          {showMacdPane && (
            <div className="relative h-[134px] shrink-0 pl-5 pr-1 rounded-xl bg-[#080B14] border border-[#1E2538]/70 overflow-hidden">
              <div ref={macdContainerRef} className="h-full w-full" />
              <div className="pointer-events-auto absolute top-1.5 left-7 z-20 inline-flex items-center gap-2 rounded border border-[#1E2538] bg-[#090B10]/90 px-2 py-0.5 font-mono text-[10px] tabular-nums">
                <span className="font-semibold text-slate-200">MACD (12,26,9)</span>
                {macdReadout && (
                  <>
                    <span className="text-[#38BDF8]">M: {macdReadout.macd.toFixed(2)}</span>
                    <span className="text-[#F59E0B]">S: {macdReadout.signal.toFixed(2)}</span>
                    <span
                      className={
                        macdReadout.histogram >= 0 ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'
                      }
                    >
                      H: {macdReadout.histogram.toFixed(2)}
                    </span>
                  </>
                )}
                <button
                  type="button"
                  title="Close MACD pane"
                  onClick={() => toggleOscillator('macd')}
                  className="text-[#64748B] hover:text-[#FF3B5C] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  )

  return (
    <>
      <div
        className="h-[416px] w-full rounded-xl border border-[#1E2538]/40 bg-[#080B14]/40"
        aria-hidden="true"
      />
      {typeof document !== 'undefined' ? createPortal(fullscreenModal, document.body) : null}
    </>
  )
}
