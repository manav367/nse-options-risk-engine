import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  LineStyle,
  TickMarkType,
  createChart,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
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
  const [loading, setLoading] = useState<boolean>(true)
  const [autoFitOiLevels, setAutoFitOiLevels] = useState<boolean>(false)
  const [priceBounds, setPriceBounds] = useState<{ min: number; max: number } | null>(null)
  const [hoverOhlc, setHoverOhlc] = useState<OhlcReadout | null>(null)
  const [latestOhlc, setLatestOhlc] = useState<OhlcReadout | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null)
  const priceLinesRef = useRef<IPriceLine[]>([])
  const lastBarRef = useRef<CandleBar | null>(null)
  const liveSpotRef = useRef<number>(liveSpot)
  liveSpotRef.current = liveSpot
  const isHoveringRef = useRef<boolean>(false)
  const intervalRef = useRef<CandleInterval>(interval)
  intervalRef.current = interval

  const oiVisibility = useMemo(() => {
    const checkStrike = (strike: number | null): boolean => {
      if (!strike || strike <= 0) return false
      if (autoFitOiLevels) return true
      if (!priceBounds) return false
      const span = Math.max(priceBounds.max - priceBounds.min, priceBounds.max * 0.002)
      const margin = span * 0.08
      return strike >= priceBounds.min - margin && strike <= priceBounds.max + margin
    }

    const resVisible = checkStrike(maxCallOiStrike)
    const supVisible = checkStrike(maxPutOiStrike)
    const painVisible = checkStrike(maxPainStrike)
    const hasOffscreenOi =
      Boolean(maxCallOiStrike && !resVisible) ||
      Boolean(maxPutOiStrike && !supVisible) ||
      Boolean(maxPainStrike && !painVisible)

    return {
      resVisible,
      supVisible,
      painVisible,
      hasOffscreenOi,
    }
  }, [autoFitOiLevels, priceBounds, maxCallOiStrike, maxPutOiStrike, maxPainStrike])

  // 1. Mount Lightweight Charts v5 instance once with full StrictMode cleanup
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const chart = createChart(container, {
      height: 300,
      autoSize: true,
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
        scaleMargins: { top: 0.08, bottom: 0.08 },
      },
      timeScale: {
        borderColor: '#1E2538',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 4,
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
    chart.panes()[1]?.setHeight(72)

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
            dedup.set(Math.trunc(bar.time), { ...bar })
          }
        }
        const sorted = Array.from(dedup.values()).sort((a, b) => a.time - b.time)

        // Merge any flat O=H=L=C trailing stub bar into the preceding session candle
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
          // Synchronize final candle close 1:1 with authoritative Option Chain / Header spot
          const finalBar = sorted[sorted.length - 1]
          const syncedClose = Number(currentAuthSpot.toFixed(2))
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

        let minLow = Number.POSITIVE_INFINITY
        let maxHigh = Number.NEGATIVE_INFINITY
        for (const b of sorted) {
          if (b.low < minLow) minLow = b.low
          if (b.high > maxHigh) maxHigh = b.high
        }
        if (Number.isFinite(minLow) && Number.isFinite(maxHigh)) {
          setPriceBounds({ min: minLow, max: maxHigh })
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
        chart.applyOptions({
          timeScale: {
            timeVisible: interval !== '1d',
            secondsVisible: false,
            tickMarkFormatter: (timeVal: Time, tickMarkType: TickMarkType) =>
              formatIstTickMark(timeVal, tickMarkType, interval === '1d'),
          },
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
  }, [symbol, interval, previousClose])

  // 3. Configure autoscale expansion & conditional Option Chain OI price lines
  useEffect(() => {
    const cSeries = candleSeriesRef.current
    if (!cSeries) return

    cSeries.applyOptions({
      autoscaleInfoProvider: autoFitOiLevels
        ? (baseImplementation: () => AutoscaleInfo | null): AutoscaleInfo | null => {
            const base = baseImplementation()
            if (!base || !base.priceRange) return base
            let minVal = base.priceRange.minValue
            let maxVal = base.priceRange.maxValue
            for (const lvl of [maxCallOiStrike, maxPutOiStrike, maxPainStrike]) {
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
    if (maxCallOiStrike && maxCallOiStrike > 0 && oiVisibility.resVisible) {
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
    if (maxPutOiStrike && maxPutOiStrike > 0 && oiVisibility.supVisible) {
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
    if (maxPainStrike && maxPainStrike > 0 && oiVisibility.painVisible) {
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
  }, [
    maxCallOiStrike,
    maxPutOiStrike,
    maxPainStrike,
    oiVisibility.resVisible,
    oiVisibility.supVisible,
    oiVisibility.painVisible,
    autoFitOiLevels,
    symbol,
    interval,
    loading,
  ])

  // 4. Synchronize final candle to authoritative liveSpot (both post-close anchor & live 9:15–15:30 IST ticks)
  useEffect(() => {
    if (liveSpot <= 0) return
    const cSeries = candleSeriesRef.current
    const vSeries = volumeSeriesRef.current
    const prev = lastBarRef.current
    if (!cSeries || !prev) return

    const syncedSpot = Number(liveSpot.toFixed(2))
    const marketOpen = isMarketOpenIstClient()
    if (!marketOpen && Math.abs(prev.close - syncedSpot) < 0.01) return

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
    setPriceBounds((cur) =>
      cur
        ? {
            min: Math.min(cur.min, nextBar.low),
            max: Math.max(cur.max, nextBar.high),
          }
        : { min: nextBar.low, max: nextBar.high },
    )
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
    <section className="glass-panel rounded-xl p-3.5 space-y-2.5">
      {/* Compact Chart Header Bar: Index Title, Live Crosshair OHLC Readout, Conditional OI Legend, & Timeframe Pills */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E2538]/60 pb-2.5 font-mono text-xs tabular-nums">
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
          {/* Conditional OI Price Line Legend (only renders lines currently inside visible Y-axis range) */}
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

          {/* Auto-fit OI Levels Toggle so off-screen OI walls never clutter default intraday scale unless requested */}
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

      {/* TradingView Lightweight Charts v5 Canvas Container (300px height, pl-3 left margin so 1st X-tick never clips) */}
      <div className="relative pl-3 rounded-lg bg-[#080B14] border border-[#1E2538]/40">
        <div ref={containerRef} className="h-[300px] w-full overflow-hidden rounded-lg" />
        <div
          title="Cash spot indices have no direct exchange share volume; bars reflect constituent / activity proxy volume."
          className="pointer-events-none absolute bottom-[52px] left-5 z-10 rounded bg-[#090B10]/80 px-1.5 py-0.5 font-mono text-[9px] font-medium tracking-wide text-[#64748B]"
        >
          Constituent / Proxy Volume
        </div>
      </div>
    </section>
  )
}
