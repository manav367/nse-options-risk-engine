import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Trash2 } from 'lucide-react'
import type { IChartApi, ISeriesApi, Logical, UTCTimestamp } from 'lightweight-charts'
import { formatStrike, type CandleBar } from '../api/client'
import type { BollingerPoint } from '../utils/indicators'

export type DrawingToolId =
  | 'cursor'
  | 'trendline'
  | 'horizontal'
  | 'vertical'
  | 'zone'
  | 'fib'
  | 'measure'
  | 'risk_reward'

export interface DrawingAnchor {
  time: number
  price: number
}

export interface ChartDrawing {
  id: string
  tool: Exclude<DrawingToolId, 'cursor'>
  p1: DrawingAnchor
  p2?: DrawingAnchor
  stopPrice?: number
  extendRay?: boolean
  color: string
}

interface ChartDrawingOverlayProps {
  chart: IChartApi | null
  candleSeries: ISeriesApi<'Candlestick'> | null
  containerEl: HTMLDivElement | null
  bars: readonly CandleBar[]
  activeTool: DrawingToolId
  onToolChange: (tool: DrawingToolId) => void
  stayInDrawingMode: boolean
  magnetEnabled: boolean
  drawingsVisible: boolean
  drawings: ChartDrawing[]
  selectedDrawingId: string | null
  onSelectDrawing: (id: string | null) => void
  onAddDrawing: (drawing: ChartDrawing) => void
  onUpdateDrawing: (id: string, patch: Partial<ChartDrawing>) => void
  onDeleteDrawing: (id: string) => void
  draftStart: DrawingAnchor | null
  onDraftStartChange: (anchor: DrawingAnchor | null) => void
  projectionTick: number
  bollingerBands?: readonly BollingerPoint[]
}

const FIB_LEVELS: ReadonlyArray<{ ratio: number; label: string; color: string }> = [
  { ratio: 0, label: '0%', color: '#94A3B8' },
  { ratio: 0.236, label: '23.6%', color: '#F59E0B' },
  { ratio: 0.382, label: '38.2%', color: '#38BDF8' },
  { ratio: 0.5, label: '50%', color: '#00E5A0' },
  { ratio: 0.618, label: '61.8%', color: '#00B4D8' },
  { ratio: 0.786, label: '78.6%', color: '#A855F7' },
  { ratio: 1, label: '100%', color: '#FF3B5C' },
]

const SWATCH_COLORS = ['#00B4D8', '#00E5A0', '#FF3B5C', '#F59E0B', '#A855F7'] as const

const IST_SHORT_TS = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function defaultColorForTool(tool: Exclude<DrawingToolId, 'cursor'>): string {
  switch (tool) {
    case 'trendline':
      return '#00B4D8'
    case 'horizontal':
      return '#F59E0B'
    case 'vertical':
      return '#A855F7'
    case 'zone':
      return '#00B4D8'
    case 'fib':
      return '#38BDF8'
    case 'measure':
      return '#00B4D8'
    case 'risk_reward':
      return '#00E5A0'
  }
}

export function ChartDrawingOverlay({
  chart,
  candleSeries,
  containerEl,
  bars,
  activeTool,
  onToolChange,
  stayInDrawingMode,
  magnetEnabled,
  drawingsVisible,
  drawings,
  selectedDrawingId,
  onSelectDrawing,
  onAddDrawing,
  onUpdateDrawing,
  onDeleteDrawing,
  draftStart,
  onDraftStartChange,
  projectionTick,
  bollingerBands,
}: ChartDrawingOverlayProps) {
  const [hoverPoint, setHoverPoint] = useState<{
    anchor: DrawingAnchor
    x: number
    y: number
    snapped: boolean
  } | null>(null)

  const [dragHandle, setDragHandle] = useState<{
    drawingId: string
    kind: 'p1' | 'p2' | 'stop'
  } | null>(null)

  const svgRef = useRef<SVGSVGElement | null>(null)

  // Compute exact Pane-0 candlestick plot bounds synchronously (excluding right Y-axis and bottom X-axis / volume pane)
  const plotBox = useMemo(() => {
    void projectionTick
    void bars.length
    if (!chart || !containerEl) return { width: 0, height: 0 }
    const totalW = containerEl.clientWidth
    const totalH = containerEl.clientHeight
    const rightAxisW = chart.priceScale('right').width() || 72
    const timeAxisH = chart.timeScale().height() || 28
    const pane0H = chart.panes()[0]?.getHeight()
    const resolvedH =
      typeof pane0H === 'number' && pane0H > 40
        ? pane0H
        : Math.max(80, totalH - timeAxisH - 92)
    const resolvedW = Math.max(80, totalW - rightAxisW)
    return { width: resolvedW, height: resolvedH }
  }, [chart, containerEl, projectionTick, bars.length])

  // Pause chart drag-panning while actively placing a drawing or dragging an R:R handle
  useEffect(() => {
    if (!chart) return
    const lockPan = activeTool !== 'cursor' || dragHandle !== null
    chart.applyOptions({
      handleScroll: !lockPan,
      handleScale: !lockPan,
    })
    return () => {
      try {
        chart.applyOptions({
          handleScroll: true,
          handleScale: true,
        })
      } catch {
        // Ignore if chart instance already disposed
      }
    }
  }, [chart, activeTool, dragHandle])

  // Bidirectional Time <-> Screen X & Price <-> Screen Y helpers
  const barStepSec = useMemo(() => {
    if (bars.length >= 2) {
      const diffs: number[] = []
      for (let i = Math.max(1, bars.length - 12); i < bars.length; i++) {
        const d = bars[i].time - bars[i - 1].time
        if (d > 0) diffs.push(d)
      }
      if (diffs.length > 0) {
        diffs.sort((a, b) => a - b)
        return diffs[Math.floor(diffs.length / 2)]
      }
    }
    return 300
  }, [bars])

  const timeToX = useCallback(
    (epochSec: number): number | null => {
      if (!chart) return null
      const direct = chart.timeScale().timeToCoordinate(epochSec as UTCTimestamp)
      if (direct !== null && Number.isFinite(direct)) return direct
      if (bars.length === 0) return null

      const first = bars[0].time
      const last = bars[bars.length - 1].time
      let logicalIdx: number
      if (epochSec > last) {
        logicalIdx = bars.length - 1 + (epochSec - last) / Math.max(barStepSec, 1)
      } else if (epochSec < first) {
        logicalIdx = (epochSec - first) / Math.max(barStepSec, 1)
      } else {
        // Binary search nearest bar index for timeframe transitions (e.g. 5m drawing viewed on 15m)
        let lo = 0
        let hi = bars.length - 1
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (bars[mid].time < epochSec) lo = mid + 1
          else hi = mid
        }
        logicalIdx = lo
      }
      const fromLogical = chart.timeScale().logicalToCoordinate(logicalIdx as Logical)
      return fromLogical !== null && Number.isFinite(fromLogical) ? fromLogical : null
    },
    [chart, bars, barStepSec],
  )

  const priceToY = useCallback(
    (price: number): number | null => {
      if (!candleSeries) return null
      const y = candleSeries.priceToCoordinate(price)
      return y !== null && Number.isFinite(y) ? y : null
    },
    [candleSeries],
  )

  const resolvePointerAnchor = useCallback(
    (clientX: number, clientY: number): {
      anchor: DrawingAnchor
      x: number
      y: number
      snapped: boolean
    } | null => {
      if (!chart || !candleSeries || !svgRef.current || bars.length === 0) return null
      const rect = svgRef.current.getBoundingClientRect()
      const localX = Math.max(0, Math.min(rect.width, clientX - rect.left))
      const localY = Math.max(0, Math.min(rect.height, clientY - rect.top))

      const rawPrice = candleSeries.coordinateToPrice(localY)
      if (rawPrice === null || !Number.isFinite(rawPrice)) return null

      const logical = chart.timeScale().coordinateToLogical(localX)
      let resolvedTime = bars[bars.length - 1].time
      let nearestBar: CandleBar | null = null

      if (logical !== null && Number.isFinite(logical)) {
        const roundedIdx = Math.round(logical)
        if (roundedIdx >= 0 && roundedIdx < bars.length) {
          nearestBar = bars[roundedIdx]
          resolvedTime = nearestBar.time
        } else if (roundedIdx >= bars.length) {
          resolvedTime =
            bars[bars.length - 1].time + (roundedIdx - (bars.length - 1)) * barStepSec
        } else {
          resolvedTime = bars[0].time + roundedIdx * barStepSec
        }
      }

      let finalPrice = Number(rawPrice.toFixed(2))
      let finalY = localY
      let snapped = false

      if (magnetEnabled && nearestBar) {
        const candidates = [
          nearestBar.open,
          nearestBar.high,
          nearestBar.low,
          nearestBar.close,
        ]
        let bestDist = 14.0001
        let bestPrice: number | null = null
        let bestCoordY = localY

        for (const candP of candidates) {
          const cy = candleSeries.priceToCoordinate(candP)
          if (cy !== null && Number.isFinite(cy)) {
            const dist = Math.abs(cy - localY)
            if (dist <= 14 && dist < bestDist) {
              bestDist = dist
              bestPrice = candP
              bestCoordY = cy
            }
          }
        }
        if (bestPrice !== null) {
          finalPrice = Number(bestPrice.toFixed(2))
          finalY = bestCoordY
          snapped = true
        }
      }

      const snappedX = timeToX(resolvedTime) ?? localX
      return {
        anchor: { time: resolvedTime, price: finalPrice },
        x: snappedX,
        y: finalY,
        snapped,
      }
    },
    [chart, candleSeries, bars, barStepSec, magnetEnabled, timeToX],
  )

  const countBarsBetween = useCallback(
    (t1: number, t2: number): number => {
      if (bars.length === 0) return 0
      const minT = Math.min(t1, t2)
      const maxT = Math.max(t1, t2)
      let count = 0
      for (const b of bars) {
        if (b.time >= minT && b.time <= maxT) count++
      }
      if (count > 1) return count - 1
      return Math.max(1, Math.round((maxT - minT) / Math.max(barStepSec, 1)))
    },
    [bars, barStepSec],
  )

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragHandle) {
      const resolved = resolvePointerAnchor(e.clientX, e.clientY)
      if (!resolved) return
      if (dragHandle.kind === 'stop') {
        onUpdateDrawing(dragHandle.drawingId, {
          stopPrice: resolved.anchor.price,
        })
      } else if (dragHandle.kind === 'p1') {
        onUpdateDrawing(dragHandle.drawingId, {
          p1: resolved.anchor,
        })
      } else {
        onUpdateDrawing(dragHandle.drawingId, {
          p2: resolved.anchor,
        })
      }
      return
    }

    if (activeTool === 'cursor') {
      if (hoverPoint !== null) setHoverPoint(null)
      return
    }
    const resolved = resolvePointerAnchor(e.clientX, e.clientY)
    setHoverPoint(resolved)
  }

  const handleSvgPointerUp = () => {
    if (dragHandle) {
      setDragHandle(null)
    }
  }

  const handleSvgClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (dragHandle) return
    if (activeTool === 'cursor') {
      if (e.target === svgRef.current) {
        onSelectDrawing(null)
      }
      return
    }

    const resolved = resolvePointerAnchor(e.clientX, e.clientY)
    if (!resolved) return
    const clickedAnchor = resolved.anchor

    // 1-click tools: Horizontal Level & Vertical Session Line
    if (activeTool === 'horizontal' || activeTool === 'vertical') {
      const created: ChartDrawing = {
        id: crypto.randomUUID(),
        tool: activeTool,
        p1: clickedAnchor,
        color: defaultColorForTool(activeTool),
      }
      onAddDrawing(created)
      onSelectDrawing(created.id)
      onDraftStartChange(null)
      if (!stayInDrawingMode) {
        onToolChange('cursor')
      }
      return
    }

    // 2-click tools: first click sets p1, second click commits p2
    if (!draftStart) {
      onDraftStartChange(clickedAnchor)
      return
    }

    let p2Anchor: DrawingAnchor = clickedAnchor
    let stopPrice: number | undefined
    if (activeTool === 'risk_reward') {
      if (Math.abs(p2Anchor.price - draftStart.price) < 0.5) {
        const bump = Math.max(draftStart.price * 0.004, 30)
        p2Anchor = {
          time:
            p2Anchor.time === draftStart.time
              ? draftStart.time + barStepSec * 10
              : p2Anchor.time,
          price: Number((draftStart.price + bump).toFixed(2)),
        }
      } else if (p2Anchor.time === draftStart.time) {
        p2Anchor = {
          ...p2Anchor,
          time: draftStart.time + barStepSec * 10,
        }
      }
      const rewardDelta = p2Anchor.price - draftStart.price
      stopPrice = Number((draftStart.price - rewardDelta * 0.5).toFixed(2))
    }

    const created: ChartDrawing = {
      id: crypto.randomUUID(),
      tool: activeTool,
      p1: draftStart,
      p2: p2Anchor,
      stopPrice,
      extendRay: false,
      color: defaultColorForTool(activeTool),
    }
    onAddDrawing(created)
    onSelectDrawing(created.id)
    onDraftStartChange(null)
    if (!stayInDrawingMode) {
      onToolChange('cursor')
    }
  }

  // Force re-evaluation when projectionTick increments (pan/zoom/resize)
  void projectionTick

  const renderSingleDrawing = (d: ChartDrawing, isPreview: boolean = false) => {
    const x1 = timeToX(d.p1.time)
    const y1 = priceToY(d.p1.price)
    if (x1 === null || y1 === null) return null

    const isSelected = !isPreview && selectedDrawingId === d.id
    const selectProps = isPreview
      ? {}
      : {
          onClick: (ev: React.MouseEvent) => {
            ev.stopPropagation()
            if (activeTool === 'cursor') {
              onSelectDrawing(d.id)
            }
          },
        }

    if (d.tool === 'horizontal') {
      return (
        <g
          key={d.id}
          className={isPreview ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'}
          {...selectProps}
        >
          <line
            x1={0}
            y1={y1}
            x2={plotBox.width}
            y2={y1}
            stroke="transparent"
            strokeWidth={12}
          />
          <line
            x1={0}
            y1={y1}
            x2={plotBox.width}
            y2={y1}
            stroke={d.color}
            strokeWidth={isSelected ? 2 : 1.5}
            strokeDasharray={isPreview ? '4 4' : undefined}
          />
          <g transform={`translate(${Math.max(8, plotBox.width - 82)}, ${y1 - 9})`}>
            <rect
              width={78}
              height={18}
              rx={4}
              fill="rgba(9, 11, 16, 0.92)"
              stroke={d.color}
              strokeWidth={1}
            />
            <text
              x={39}
              y={12.5}
              textAnchor="middle"
              fill={d.color}
              fontSize={10}
              fontWeight={700}
              fontFamily="JetBrains Mono, monospace"
            >
              {formatStrike(d.p1.price, 2)}
            </text>
          </g>
        </g>
      )
    }

    if (d.tool === 'vertical') {
      let tsLabel = ''
      try {
        tsLabel = `${IST_SHORT_TS.format(new Date(d.p1.time * 1000))} IST`
      } catch {
        tsLabel = ''
      }
      const pillW = 104
      const pillX = Math.max(4, Math.min(plotBox.width - pillW - 4, x1 - pillW / 2))
      return (
        <g
          key={d.id}
          className={isPreview ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'}
          {...selectProps}
        >
          <line
            x1={x1}
            y1={0}
            x2={x1}
            y2={plotBox.height}
            stroke="transparent"
            strokeWidth={12}
          />
          <line
            x1={x1}
            y1={0}
            x2={x1}
            y2={plotBox.height}
            stroke={d.color}
            strokeWidth={isSelected ? 2 : 1.5}
            strokeDasharray="4 3"
          />
          <g transform={`translate(${pillX}, ${Math.max(6, plotBox.height - 24)})`}>
            <rect
              width={pillW}
              height={18}
              rx={4}
              fill="rgba(9, 11, 16, 0.92)"
              stroke={d.color}
              strokeWidth={1}
            />
            <text
              x={pillW / 2}
              y={12.5}
              textAnchor="middle"
              fill={d.color}
              fontSize={9.5}
              fontWeight={700}
              fontFamily="JetBrains Mono, monospace"
            >
              {tsLabel}
            </text>
          </g>
        </g>
      )
    }

    if (!d.p2) return null
    const x2 = timeToX(d.p2.time)
    const y2 = priceToY(d.p2.price)
    if (x2 === null || y2 === null) return null

    if (d.tool === 'trendline') {
      let endX = x2
      let endY = y2
      if (d.extendRay && Math.abs(x2 - x1) > 0.5) {
        const slope = (y2 - y1) / (x2 - x1)
        endX = x2 >= x1 ? plotBox.width : 0
        endY = y1 + slope * (endX - x1)
      }
      return (
        <g
          key={d.id}
          className={isPreview ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'}
          {...selectProps}
        >
          <line x1={x1} y1={y1} x2={endX} y2={endY} stroke="transparent" strokeWidth={14} />
          <line
            x1={x1}
            y1={y1}
            x2={endX}
            y2={endY}
            stroke={d.color}
            strokeWidth={isSelected ? 2.4 : 1.8}
            strokeDasharray={isPreview ? '5 4' : undefined}
          />
          <circle cx={x1} cy={y1} r={isSelected ? 4.5 : 3} fill={d.color} />
          <circle cx={x2} cy={y2} r={isSelected ? 4.5 : 3} fill={d.color} />
        </g>
      )
    }

    if (d.tool === 'zone') {
      const left = Math.min(x1, x2)
      const top = Math.min(y1, y2)
      const width = Math.max(Math.abs(x2 - x1), 4)
      const height = Math.max(Math.abs(y2 - y1), 4)
      return (
        <g
          key={d.id}
          className={isPreview ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'}
          {...selectProps}
        >
          <rect
            x={left}
            y={top}
            width={width}
            height={height}
            fill={d.color}
            fillOpacity={isSelected ? 0.22 : 0.14}
            stroke={d.color}
            strokeOpacity={0.85}
            strokeWidth={isSelected ? 1.8 : 1.2}
          />
          {isSelected && (
            <>
              <circle cx={x1} cy={y1} r={4} fill={d.color} />
              <circle cx={x2} cy={y2} r={4} fill={d.color} />
            </>
          )}
        </g>
      )
    }

    if (d.tool === 'fib') {
      const left = Math.min(x1, x2)
      const right = Math.max(x1, x2, left + 60)
      const priceSpan = d.p1.price - d.p2.price
      return (
        <g
          key={d.id}
          className={isPreview ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'}
          {...selectProps}
        >
          <line
            x1={x1}
            y1={y1}
            x2={x2}
            y2={y2}
            stroke="#64748B"
            strokeWidth={1}
            strokeDasharray="3 3"
          />
          {FIB_LEVELS.map((lvl, idx) => {
            const lvlPrice = d.p2!.price + priceSpan * (1 - lvl.ratio)
            const ly = priceToY(lvlPrice)
            if (ly === null) return null
            const nextLvl = FIB_LEVELS[idx + 1]
            const nextPrice = nextLvl ? d.p2!.price + priceSpan * (1 - nextLvl.ratio) : null
            const nextY = nextPrice !== null ? priceToY(nextPrice) : null

            return (
              <g key={lvl.label}>
                {nextY !== null && (
                  <rect
                    x={left}
                    y={Math.min(ly, nextY)}
                    width={right - left}
                    height={Math.abs(nextY - ly)}
                    fill={lvl.color}
                    fillOpacity={0.045}
                  />
                )}
                <line
                  x1={left}
                  y1={ly}
                  x2={right}
                  y2={ly}
                  stroke={lvl.color}
                  strokeWidth={isSelected ? 1.5 : 1.1}
                />
                <text
                  x={left + 4}
                  y={ly - 3}
                  fill={lvl.color}
                  fontSize={9.5}
                  fontWeight={600}
                  fontFamily="JetBrains Mono, monospace"
                >
                  {lvl.label} ({formatStrike(lvlPrice, 2)})
                </text>
              </g>
            )
          })}
        </g>
      )
    }

    if (d.tool === 'measure') {
      const left = Math.min(x1, x2)
      const top = Math.min(y1, y2)
      const width = Math.max(Math.abs(x2 - x1), 8)
      const height = Math.max(Math.abs(y2 - y1), 8)
      const deltaPts = d.p2.price - d.p1.price
      const pct = d.p1.price > 0 ? (deltaPts / d.p1.price) * 100 : 0
      const barCount = countBarsBetween(d.p1.time, d.p2.time)
      const isUp = deltaPts >= 0
      const accent = isUp ? '#00E5A0' : '#FF3B5C'
      const sign = isUp ? '+' : ''
      const labelText = `${sign}${formatStrike(deltaPts, 2)} pts (${sign}${pct.toFixed(2)}%) · ${barCount} bars`
      const pillW = Math.max(178, labelText.length * 6.2 + 16)
      const pillX = Math.max(4, Math.min(plotBox.width - pillW - 4, left + width / 2 - pillW / 2))
      const pillY = top > 28 ? top - 24 : Math.min(plotBox.height - 22, top + height + 6)

      return (
        <g
          key={d.id}
          className={isPreview ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'}
          {...selectProps}
        >
          <rect
            x={left}
            y={top}
            width={width}
            height={height}
            fill={accent}
            fillOpacity={0.13}
            stroke={accent}
            strokeWidth={1.4}
            strokeDasharray="4 3"
          />
          <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={accent} strokeWidth={1.2} />
          <g transform={`translate(${pillX}, ${pillY})`}>
            <rect
              width={pillW}
              height={20}
              rx={4}
              fill="rgba(9, 11, 16, 0.94)"
              stroke={accent}
              strokeWidth={1}
            />
            <text
              x={pillW / 2}
              y={13.5}
              textAnchor="middle"
              fill={accent}
              fontSize={10}
              fontWeight={700}
              fontFamily="JetBrains Mono, monospace"
            >
              {labelText}
            </text>
          </g>
        </g>
      )
    }

    if (d.tool === 'risk_reward') {
      const entryPrice = d.p1.price
      const targetPrice = d.p2.price
      const resolvedStop =
        d.stopPrice !== undefined
          ? d.stopPrice
          : Number((entryPrice - (targetPrice - entryPrice) * 0.5).toFixed(2))
      const yStop = priceToY(resolvedStop)
      if (yStop === null) return null

      const left = Math.min(x1, x2)
      const width = Math.max(Math.abs(x2 - x1), 72)
      const rewardPts = Math.abs(targetPrice - entryPrice)
      const riskPts = Math.max(Math.abs(entryPrice - resolvedStop), 0.05)
      const rrRatio = rewardPts / riskPts
      const isLong = targetPrice >= entryPrice

      const targetTop = Math.min(y1, y2)
      const targetH = Math.max(Math.abs(y2 - y1), 2)
      const stopTop = Math.min(y1, yStop)
      const stopH = Math.max(Math.abs(yStop - y1), 2)

      const badgeText = `${isLong ? 'LONG' : 'SHORT'} · R:R 1:${rrRatio.toFixed(2)} | Tgt +${formatStrike(rewardPts, 1)} / SL -${formatStrike(riskPts, 1)}`
      const badgeW = Math.max(210, badgeText.length * 5.9 + 16)
      const badgeX = Math.max(4, Math.min(plotBox.width - badgeW - 4, left))
      const badgeY = Math.max(4, Math.min(targetTop, stopTop) - 22)

      return (
        <g
          key={d.id}
          className={isPreview ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'}
          {...selectProps}
        >
          {/* Reward / Target Zone */}
          <rect
            x={left}
            y={targetTop}
            width={width}
            height={targetH}
            fill="#00E5A0"
            fillOpacity={0.16}
            stroke="#00E5A0"
            strokeWidth={1.2}
          />
          {/* Risk / Stop-Loss Zone */}
          <rect
            x={left}
            y={stopTop}
            width={width}
            height={stopH}
            fill="#FF3B5C"
            fillOpacity={0.17}
            stroke="#FF3B5C"
            strokeWidth={1.2}
          />
          {/* Entry Baseline */}
          <line
            x1={left}
            y1={y1}
            x2={left + width}
            y2={y1}
            stroke="#F1F5F9"
            strokeWidth={1.6}
            strokeDasharray="4 2"
          />

          {/* Summary R:R Header Badge */}
          <g transform={`translate(${badgeX}, ${badgeY})`}>
            <rect
              width={badgeW}
              height={19}
              rx={4}
              fill="rgba(9, 11, 16, 0.94)"
              stroke="#00B4D8"
              strokeWidth={1}
            />
            <text
              x={badgeW / 2}
              y={13}
              textAnchor="middle"
              fill="#F1F5F9"
              fontSize={9.5}
              fontWeight={700}
              fontFamily="JetBrains Mono, monospace"
            >
              {badgeText}
            </text>
          </g>

          {/* Draggable Entry / Target / Stop Handles when selected in Cursor mode */}
          {!isPreview && isSelected && (
            <>
              <circle
                cx={left + width / 2}
                cy={y2}
                r={5}
                fill="#00E5A0"
                stroke="#05070c"
                strokeWidth={1.5}
                className="cursor-ns-resize"
                onPointerDown={(ev) => {
                  ev.stopPropagation()
                  setDragHandle({ drawingId: d.id, kind: 'p2' })
                }}
              />
              <circle
                cx={left + width / 2}
                cy={y1}
                r={5}
                fill="#F1F5F9"
                stroke="#05070c"
                strokeWidth={1.5}
                className="cursor-move"
                onPointerDown={(ev) => {
                  ev.stopPropagation()
                  setDragHandle({ drawingId: d.id, kind: 'p1' })
                }}
              />
              <circle
                cx={left + width / 2}
                cy={yStop}
                r={5}
                fill="#FF3B5C"
                stroke="#05070c"
                strokeWidth={1.5}
                className="cursor-ns-resize"
                onPointerDown={(ev) => {
                  ev.stopPropagation()
                  setDragHandle({ drawingId: d.id, kind: 'stop' })
                }}
              />
            </>
          )}
        </g>
      )
    }

    return null
  }

  // Live rubber-band preview while placing 2-point or 1-point drawing
  const previewDrawing: ChartDrawing | null = useMemo(() => {
    if (activeTool === 'cursor' || !hoverPoint) return null
    if (activeTool === 'horizontal' || activeTool === 'vertical') {
      return {
        id: '__preview__',
        tool: activeTool,
        p1: hoverPoint.anchor,
        color: defaultColorForTool(activeTool),
      }
    }
    if (!draftStart) return null
    const rewardDelta = hoverPoint.anchor.price - draftStart.price
    return {
      id: '__preview__',
      tool: activeTool,
      p1: draftStart,
      p2: hoverPoint.anchor,
      stopPrice:
        activeTool === 'risk_reward'
          ? Number((draftStart.price - rewardDelta * 0.5).toFixed(2))
          : undefined,
      color: defaultColorForTool(activeTool),
    }
  }, [activeTool, hoverPoint, draftStart])

  const selectedDrawing = useMemo(
    () => drawings.find((d) => d.id === selectedDrawingId) ?? null,
    [drawings, selectedDrawingId],
  )

  const bollingerPolygonPoints = useMemo(() => {
    void projectionTick
    if (!bollingerBands || bollingerBands.length < 2) return null
    const upperCoords: string[] = []
    const lowerCoords: string[] = []
    for (const pt of bollingerBands) {
      const x = timeToX(pt.time)
      const yu = priceToY(pt.upper)
      const yl = priceToY(pt.lower)
      if (x === null || yu === null || yl === null) continue
      if (x < -80 || x > plotBox.width + 80) continue
      upperCoords.push(`${x.toFixed(1)},${yu.toFixed(1)}`)
      lowerCoords.push(`${x.toFixed(1)},${yl.toFixed(1)}`)
    }
    if (upperCoords.length < 2) return null
    lowerCoords.reverse()
    return [...upperCoords, ...lowerCoords].join(' ')
  }, [bollingerBands, timeToX, priceToY, plotBox.width, projectionTick])

  if (plotBox.width <= 0 || plotBox.height <= 0) return null

  const captureCanvasEvents = activeTool !== 'cursor' || dragHandle !== null

  return (
    <div
      className="pointer-events-none absolute top-0 left-5 z-10 overflow-hidden"
      style={{ width: `${plotBox.width}px`, height: `${plotBox.height}px` }}
    >
      <svg
        ref={svgRef}
        width={plotBox.width}
        height={plotBox.height}
        onPointerMove={handleSvgPointerMove}
        onPointerUp={handleSvgPointerUp}
        onClick={handleSvgClick}
        className={
          captureCanvasEvents
            ? 'pointer-events-auto cursor-crosshair select-none'
            : 'pointer-events-none select-none'
        }
      >
        {bollingerPolygonPoints && (
          <polygon
            points={bollingerPolygonPoints}
            fill="#38BDF8"
            fillOpacity={0.065}
            stroke="none"
            className="pointer-events-none"
          />
        )}
        {drawingsVisible && drawings.map((d) => renderSingleDrawing(d, false))}
        {previewDrawing && renderSingleDrawing(previewDrawing, true)}

        {/* Magnet Mode OHLC Snap Ring Indicator */}
        {activeTool !== 'cursor' && hoverPoint?.snapped && (
          <circle
            cx={hoverPoint.x}
            cy={hoverPoint.y}
            r={5}
            fill="none"
            stroke="#00B4D8"
            strokeWidth={1.8}
          />
        )}
      </svg>

      {/* Floating Selection Action Pill (Color Swatches + Ray Toggle + Delete) */}
      {drawingsVisible && selectedDrawing && activeTool === 'cursor' && (
        <div className="pointer-events-auto absolute top-2.5 right-3 z-20 flex items-center gap-1.5 rounded-lg border border-[#2A334D] bg-[#0B0E17]/95 px-2.5 py-1.5 font-mono text-[10px] text-slate-200 shadow-xl backdrop-blur-md">
          <span className="uppercase text-[#94A3B8] mr-0.5">{selectedDrawing.tool}</span>
          {SWATCH_COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              title={`Set color ${swatch}`}
              onClick={() => onUpdateDrawing(selectedDrawing.id, { color: swatch })}
              className={`h-3.5 w-3.5 rounded-full border cursor-pointer ${
                selectedDrawing.color === swatch
                  ? 'border-white scale-110'
                  : 'border-transparent opacity-80 hover:opacity-100'
              }`}
              style={{ backgroundColor: swatch }}
            />
          ))}
          {selectedDrawing.tool === 'trendline' && (
            <button
              type="button"
              title="Toggle infinite ray extension"
              onClick={() =>
                onUpdateDrawing(selectedDrawing.id, {
                  extendRay: !selectedDrawing.extendRay,
                })
              }
              className={`ml-1 inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 cursor-pointer ${
                selectedDrawing.extendRay
                  ? 'border-[#00B4D8]/60 bg-[#00B4D8]/15 text-[#38BDF8]'
                  : 'border-[#1E2538] bg-[#111520] text-[#94A3B8]'
              }`}
            >
              <ArrowUpRight className="h-3 w-3" />
              Ray
            </button>
          )}
          <button
            type="button"
            title="Delete selected drawing (Del)"
            onClick={() => onDeleteDrawing(selectedDrawing.id)}
            className="ml-1 inline-flex items-center gap-1 rounded border border-[#FF3B5C]/45 bg-[#FF3B5C]/12 px-1.5 py-0.5 text-[#FF3B5C] hover:bg-[#FF3B5C]/25 cursor-pointer"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  )
}
