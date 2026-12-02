import { useEffect, useRef, useState } from 'react'
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts'
import {
  apiClient,
  isMarketOpenIstClient,
  type CandleBar,
  type CandleInterval,
  type IndexSymbol,
} from '../api/client'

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

const TIMEFRAME_OPTIONS: Array<{ id: CandleInterval; label: string; seconds: number }> = [
  { id: '1m', label: '1m', seconds: 60 },
  { id: '5m', label: '5m', seconds: 300 },
  { id: '15m', label: '15m', seconds: 900 },
  { id: '1d', label: '1D', seconds: 86400 },
]

function formatEpochIst(epochSec: number, isDaily: boolean): string {
  try {
    const dt = new Date(epochSec * 1000)
    if (isDaily) {
      return new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: '2-digit',
      }).format(dt)
    }
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(dt)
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
  const [loading, setLoading] = useState<boolean>(true)
  const [hoverOhlc, setHoverOhlc] = useState<OhlcReadout | null>(null)
  const [latestOhlc, setLatestOhlc] = useState<OhlcReadout | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null)
  const priceLinesRef = useRef<IPriceLine[]>([])
  const lastBarRef = useRef<CandleBar | null>(null)
  const isHoveringRef = useRef<boolean>(false)
  const intervalRef = useRef<CandleInterval>(interval)
  intervalRef.current = interval

  // 1. Mount Lightweight Charts v5 instance once with full StrictMode cleanup
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const chart = createChart(container, {
      height: 300,
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: '#111520' },
        textColor: '#94A3B8',
        fontFamily: 'JetBrains Mono, ui-monospace, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#1E2538' },
        horzLines: { color: '#1E2538' },
      },
      crosshair: {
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
        scaleMargins: { top: 0.08, bottom: 0.06 },
      },
      timeScale: {
        borderColor: '#1E2538',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 4,
      },
      localization: {
        timeFormatter: (timeVal: number | string) => {
          if (typeof timeVal === 'number') {
            return formatEpochIst(timeVal, intervalRef.current === '1d')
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
    chart.panes()[1]?.setHeight(64)

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.point) {
        isHoveringRef.current = false
        setHoverOhlc(null)
        return
      }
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

    chartRef.current = chart
    candleSeriesRef.current = candleSeries
    volumeSeriesRef.current = volumeSeries

    return () => {
      priceLinesRef.current = []
      candleSeriesRef.current = null
      volumeSeriesRef.current = null
      chartRef.current = null
      lastBarRef.current = null
      chart.remove()
    }
  }, [])

  // 2. Load ascending unique OHLCV candles whenever symbol or timeframe changes
  useEffect(() => {
    let cancelled = false
    setLoading(true)

    const loadCandles = async () => {
      try {
        const res = await apiClient.getCandles(symbol, interval)
        if (cancelled) return
        const cSeries = candleSeriesRef.current
        const vSeries = volumeSeriesRef.current
        const chart = chartRef.current
        if (!cSeries || !vSeries || !chart) return

        // Enforce strictly ascending unique timestamps
        const dedup = new Map<number, CandleBar>()
        for (const bar of res.candles) {
          if (Number.isFinite(bar.time) && bar.close > 0) {
            dedup.set(Math.trunc(bar.time), bar)
          }
        }
        const sorted = Array.from(dedup.values()).sort((a, b) => a.time - b.time)
        if (sorted.length === 0) {
          const anchor = liveSpot > 0 ? liveSpot : previousClose || 25800
          const nowSec = Math.floor(Date.now() / 1000)
          sorted.push({
            time: nowSec,
            open: previousClose > 0 ? previousClose : anchor,
            high: Math.max(anchor, previousClose || anchor),
            low: Math.min(anchor, previousClose || anchor),
            close: anchor,
            volume: 10000,
          })
        }

        cSeries.setData(
          sorted.map((b) => ({
            time: b.time as UTCTimestamp,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
          })),
        )
        vSeries.setData(
          sorted.map((b) => ({
            time: b.time as UTCTimestamp,
            value: Math.max(b.volume, 0),
            color:
              b.close >= b.open ? 'rgba(0, 229, 160, 0.36)' : 'rgba(255, 59, 92, 0.36)',
          })),
        )

        const tail = sorted[sorted.length - 1]
        lastBarRef.current = { ...tail }
        setLatestOhlc({
          open: tail.open,
          high: tail.high,
          low: tail.low,
          close: tail.close,
        })
        chart.timeScale().applyOptions({
          timeVisible: interval !== '1d',
          secondsVisible: false,
        })
        chart.timeScale().fitContent()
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
  }, [symbol, interval])

  // 3. Overlay Option Chain OI Resistance, Support, and Max Pain price lines
  useEffect(() => {
    const cSeries = candleSeriesRef.current
    if (!cSeries) return

    for (const existing of priceLinesRef.current) {
      try {
        cSeries.removePriceLine(existing)
      } catch {
        // Ignore stale handle
      }
    }
    priceLinesRef.current = []

    const nextLines: IPriceLine[] = []
    if (maxCallOiStrike && maxCallOiStrike > 0) {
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
    if (maxPutOiStrike && maxPutOiStrike > 0) {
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
    if (maxPainStrike && maxPainStrike > 0) {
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
    priceLinesRef.current = nextLines
  }, [maxCallOiStrike, maxPutOiStrike, maxPainStrike, symbol, interval, loading])

  // 4. Smooth real-time WebSocket candle updates during open market hours (9:15 AM – 3:30 PM IST)
  useEffect(() => {
    if (liveSpot <= 0 || !isMarketOpenIstClient()) return
    const cSeries = candleSeriesRef.current
    const vSeries = volumeSeriesRef.current
    const prev = lastBarRef.current
    if (!cSeries || !prev) return

    const stepSec =
      TIMEFRAME_OPTIONS.find((opt) => opt.id === interval)?.seconds ?? 300
    const nowSec = Math.floor(Date.now() / 1000)
    const rawBucket =
      interval === '1d' ? prev.time : Math.floor(nowSec / stepSec) * stepSec
    const bucketTime = Math.max(prev.time, rawBucket)

    let nextBar: CandleBar
    if (bucketTime === prev.time) {
      nextBar = {
        time: prev.time,
        open: prev.open,
        high: Number(Math.max(prev.high, liveSpot).toFixed(2)),
        low: Number(Math.min(prev.low, liveSpot).toFixed(2)),
        close: Number(liveSpot.toFixed(2)),
        volume: prev.volume,
      }
    } else {
      nextBar = {
        time: bucketTime,
        open: prev.close,
        high: Number(Math.max(prev.close, liveSpot).toFixed(2)),
        low: Number(Math.min(prev.close, liveSpot).toFixed(2)),
        close: Number(liveSpot.toFixed(2)),
        volume: Math.max(Math.round(prev.volume * 0.25), 1000),
      }
    }

    lastBarRef.current = nextBar
    cSeries.update({
      time: nextBar.time as UTCTimestamp,
      open: nextBar.open,
      high: nextBar.high,
      low: nextBar.low,
      close: nextBar.close,
    })
    vSeries?.update({
      time: nextBar.time as UTCTimestamp,
      value: nextBar.volume,
      color:
        nextBar.close >= nextBar.open
          ? 'rgba(0, 229, 160, 0.36)'
          : 'rgba(255, 59, 92, 0.36)',
    })

    if (!isHoveringRef.current) {
      setLatestOhlc({
        open: nextBar.open,
        high: nextBar.high,
        low: nextBar.low,
        close: nextBar.close,
      })
    }
  }, [liveSpot, interval])

  const activeOhlc = hoverOhlc ?? latestOhlc
  const candleUp = activeOhlc ? activeOhlc.close >= activeOhlc.open : true
  const ohlcColorCls = candleUp ? 'text-[#00E5A0]' : 'text-[#FF3B5C]'

  return (
    <section className="rounded-xl border border-[#1E2538] bg-[#111520] p-3.5 space-y-2.5">
      {/* Compact Chart Header Bar: Index Title, Live Crosshair OHLC Readout, OI Legend, & Timeframe Pills */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E2538] pb-2.5 font-mono text-xs tabular-nums">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-[#F1F5F9]">{displayName}</span>
            <span className="rounded bg-[#171D2B] border border-[#1E2538] px-1.5 py-0.5 text-[10px] font-semibold text-[#38BDF8]">
              {TIMEFRAME_OPTIONS.find((t) => t.id === interval)?.label ?? interval}
            </span>
            {loading && (
              <span className="text-[10px] font-semibold text-[#A855F7]">LOADING...</span>
            )}
          </div>

          {activeOhlc && (
            <div className="flex flex-wrap items-center gap-2.5 text-[11px]">
              <span className="text-[#94A3B8]">
                O <strong className={ohlcColorCls}>{activeOhlc.open.toFixed(2)}</strong>
              </span>
              <span className="text-[#94A3B8]">
                H <strong className="text-[#00E5A0]">{activeOhlc.high.toFixed(2)}</strong>
              </span>
              <span className="text-[#94A3B8]">
                L <strong className="text-[#FF3B5C]">{activeOhlc.low.toFixed(2)}</strong>
              </span>
              <span className="text-[#94A3B8]">
                C <strong className={ohlcColorCls}>{activeOhlc.close.toFixed(2)}</strong>
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* OI Price Line Legend */}
          <div className="hidden md:flex items-center gap-2.5 text-[10px] text-[#94A3B8]">
            {maxCallOiStrike && (
              <span className="flex items-center gap-1 text-[#FF3B5C]">
                <span className="inline-block w-3 border-t border-dashed border-[#FF3B5C]" />
                RES {maxCallOiStrike.toLocaleString('en-IN')}
              </span>
            )}
            {maxPutOiStrike && (
              <span className="flex items-center gap-1 text-[#00E5A0]">
                <span className="inline-block w-3 border-t border-dashed border-[#00E5A0]" />
                SUP {maxPutOiStrike.toLocaleString('en-IN')}
              </span>
            )}
            {maxPainStrike && (
              <span className="flex items-center gap-1 text-[#C084FC]">
                <span className="inline-block w-3 border-t border-dotted border-[#A855F7]" />
                PAIN {maxPainStrike.toLocaleString('en-IN')}
              </span>
            )}
          </div>

          {/* Timeframe Selector Pills: 1m | 5m | 15m | 1D */}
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

      {/* TradingView Lightweight Charts v5 Canvas Container (300px height, autoSize) */}
      <div ref={containerRef} className="h-[300px] w-full overflow-hidden rounded-lg" />
    </section>
  )
}
