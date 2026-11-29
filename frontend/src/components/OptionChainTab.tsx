import { Fragment, useEffect, useMemo, useState } from 'react'
import {
  BarChart3,
  Database,
  Radio,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import {
  NSE_LOT_SIZES,
  STRIKE_INTERVALS,
  formatCompactNumber,
  snapStrikeToAtm,
  type ChainAnalyticsResponse,
  type IndexSymbol,
} from '../api/client'

interface OptionChainTabProps {
  symbol: IndexSymbol
  dte: number
  onDteChange: (dte: number) => void
  analytics: ChainAnalyticsResponse | null
  liveSpot: number
  livePolling: boolean
  onToggleLivePolling: () => void
  lastTickTime: string | null
  loading: boolean
  onRunEtl: () => void
}

export function OptionChainTab({
  symbol,
  dte,
  onDteChange,
  analytics,
  liveSpot,
  livePolling,
  onToggleLivePolling,
  lastTickTime,
  loading,
  onRunEtl,
}: OptionChainTabProps) {
  const lotSize = NSE_LOT_SIZES[symbol]
  const strikeWindow = symbol === 'NIFTY' ? 1000 : 2000
  const strikeStep = STRIKE_INTERVALS[symbol]
  const simSpan = symbol === 'NIFTY' ? 600 : 1200

  // Spot Tick Simulator override (null = tracking live official spot)
  const [simulatedSpot, setSimulatedSpot] = useState<number | null>(null)

  // Reset simulator whenever user switches index symbol
  useEffect(() => {
    setSimulatedSpot(null)
  }, [symbol])

  const baseSpot = liveSpot || analytics?.spot_price || (symbol === 'NIFTY' ? 25600 : 63000)
  const activeSpot = simulatedSpot ?? baseSpot
  const isSimulated = simulatedSpot !== null

  const strikes = useMemo(() => analytics?.strikes_oi ?? [], [analytics])

  // Compute dynamic ATM & bracketing strikes from activeSpot so divider line glides live across rows
  const spotBracket = useMemo(() => {
    if (strikes.length === 0) {
      const atm = snapStrikeToAtm(activeSpot, symbol)
      const lower = Math.floor(activeSpot / strikeStep) * strikeStep
      return { atmStrike: atm, lowerStrike: lower, upperStrike: lower + strikeStep }
    }
    const vals = strikes.map((s) => s.strike_price ?? s.strike)
    let atmStrike = vals[0]
    let minDiff = Math.abs(vals[0] - activeSpot)
    for (const v of vals) {
      const diff = Math.abs(v - activeSpot)
      if (diff < minDiff) {
        minDiff = diff
        atmStrike = v
      }
    }
    const below = vals.filter((v) => v <= activeSpot)
    const above = vals.filter((v) => v > activeSpot)
    const lowerStrike = below.length > 0 ? below[below.length - 1] : null
    const upperStrike = above.length > 0 ? above[0] : null
    return { atmStrike, lowerStrike, upperStrike }
  }, [strikes, activeSpot, symbol, strikeStep])

  const maxSingleOi = useMemo(() => {
    if (!analytics) return 1
    if (analytics.max_single_strike_oi > 0) return analytics.max_single_strike_oi
    let maxVal = 1
    for (const r of strikes) {
      if (r.call_oi > maxVal) maxVal = r.call_oi
      if (r.put_oi > maxVal) maxVal = r.put_oi
    }
    return maxVal
  }, [analytics, strikes])

  const pcrSentiment = useMemo(() => {
    const pcr = analytics?.pcr_oi ?? 1.0
    if (pcr >= 1.1) {
      return {
        label: 'BULLISH PUT SUPPORT',
        cls: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
      }
    }
    if (pcr <= 0.85) {
      return {
        label: 'BEARISH CALL SUPPLY',
        cls: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
      }
    }
    return {
      label: 'BALANCED OI REGIME',
      cls: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
    }
  }, [analytics])

  const dataSource = analytics?.data_source ?? 'NSE OFFICIAL LIVE'
  const isLiveNse = dataSource.toUpperCase().includes('NSE')

  const nudgeSpot = (deltaPoints: number) => {
    setSimulatedSpot((prev) => Number(((prev ?? baseSpot) + deltaPoints).toFixed(2)))
  }

  const renderSpotDividerRow = (key: string) => (
    <tr key={key} className="select-none">
      <td colSpan={9} className="p-0">
        <div className="relative flex items-center justify-center py-1.5 bg-[#070b14]">
          {/* Full-width glowing horizontal divider line */}
          <div
            className={`absolute inset-x-0 h-[2px] ${
              isSimulated
                ? 'bg-gradient-to-r from-transparent via-amber-400 to-transparent shadow-[0_0_12px_rgba(251,191,36,0.65)]'
                : 'bg-gradient-to-r from-transparent via-cyan-400 to-transparent shadow-[0_0_12px_rgba(34,211,238,0.65)]'
            }`}
          />
          {/* Centered Floating Spot + ATM Pill */}
          <div
            className={`relative z-10 flex items-center gap-2 rounded-full border px-3.5 py-0.5 font-mono text-[11px] font-bold tracking-wide shadow-lg backdrop-blur-md ${
              isSimulated
                ? 'border-amber-400/60 bg-slate-950/95 text-amber-300 shadow-amber-500/10'
                : 'border-cyan-400/60 bg-slate-950/95 text-cyan-200 shadow-cyan-500/10'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full animate-pulse ${
                isSimulated ? 'bg-amber-400' : 'bg-emerald-400'
              }`}
            />
            <span>
              {isSimulated ? 'SIM SPOT' : 'SPOT'} ₹
              {activeSpot.toLocaleString('en-IN', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </span>
            <span className="text-slate-500">•</span>
            <span className={isSimulated ? 'text-amber-200' : 'text-cyan-300'}>
              ATM {spotBracket.atmStrike.toLocaleString('en-IN')}
            </span>
          </div>
        </div>
      </td>
    </tr>
  )

  return (
    <div className="space-y-4">
      {/* ETL & Live Polling Toolbar */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0b1120] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Database className="h-4 w-4 text-cyan-400" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                SQL CTE Option Chain Warehouse ({symbol})
              </span>
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                  isLiveNse
                    ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                    : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                }`}
              >
                {dataSource}
              </span>
              {analytics?.expiry_date && (
                <span className="rounded border border-cyan-500/35 bg-cyan-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-cyan-300">
                  Expiry: {analytics.expiry_date}
                </span>
              )}
            </div>
            <p className="mt-0.5 font-mono text-[11px] text-slate-400">
              PCR Scope: Full Active Expiry · Chart Window: ±{strikeWindow} pts · Step: {strikeStep} pts · Lot:{' '}
              {lotSize}u
              {lastTickTime
                ? ` · Live Tick: ${new Date(lastTickTime).toLocaleTimeString()}`
                : analytics?.captured_at
                  ? ` · Snapshot: ${new Date(analytics.captured_at).toLocaleTimeString()}`
                  : ''}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5">
            <span className="text-[11px] uppercase tracking-wider text-slate-400">ETL DTE</span>
            <input
              type="number"
              min={1}
              max={90}
              value={dte}
              onChange={(e) => onDteChange(Math.max(1, Number(e.target.value) || 7))}
              className="w-12 bg-transparent text-right font-mono text-xs text-slate-100 tabular-nums focus:outline-none"
            />
            <span className="font-mono text-[11px] text-slate-500">d</span>
          </label>

          {/* LIVE POLLING (15s) Toggle */}
          <button
            type="button"
            onClick={onToggleLivePolling}
            className={`flex items-center gap-2 rounded-lg border px-3 py-2 font-mono text-xs font-semibold transition cursor-pointer ${
              livePolling
                ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300 shadow-[0_0_12px_rgba(16,185,129,0.2)]'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600'
            }`}
          >
            <Radio className={`h-3.5 w-3.5 ${livePolling ? 'text-emerald-400 animate-pulse' : 'text-slate-400'}`} />
            LIVE POLLING (15s): {livePolling ? 'ON' : 'OFF'}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={onRunEtl}
            className="flex items-center gap-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 px-3.5 py-2 text-xs font-semibold text-slate-950 transition cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Run NSE ETL &amp; Refresh SQL
          </button>
        </div>
      </section>

      {/* SQL CTE Analytics KPI Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-4">
          <div className="flex items-center justify-between text-[11px] uppercase tracking-wider text-slate-400">
            <span>{symbol} Underlying Spot</span>
            {isSimulated && (
              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-amber-300">
                SIMULATED
              </span>
            )}
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-50 tabular-nums">
            ₹{activeSpot.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div className="mt-1.5 font-mono text-xs text-slate-400 tabular-nums">
            ATM Strike:{' '}
            <span className="text-cyan-300 font-semibold">
              {spotBracket.atmStrike.toLocaleString('en-IN')}
            </span>{' '}
            · IV:{' '}
            <span className="text-slate-200">
              {analytics ? `${(analytics.realized_vol * 100).toFixed(2)}%` : '—'}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-400">
            Put-Call Ratio (PCR)
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-50 tabular-nums">
            {analytics ? analytics.pcr_oi.toFixed(3) : '—'}
          </div>
          <div className="mt-1.5">
            <span className={`inline-block rounded border px-2 py-0.5 font-mono text-[10px] ${pcrSentiment.cls}`}>
              {pcrSentiment.label}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-4">
          <div className="flex items-center justify-between text-[11px] uppercase tracking-wider text-slate-400">
            <span>Resistance (Max Call OI)</span>
            <TrendingDown className="h-4 w-4 text-rose-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-rose-400 tabular-nums">
            {analytics?.max_call_oi_strike
              ? analytics.max_call_oi_strike.toLocaleString('en-IN')
              : '—'}
          </div>
          <div className="mt-1.5 font-mono text-xs text-slate-400 tabular-nums">
            Total Call OI: {analytics ? formatCompactNumber(analytics.total_call_oi) : '—'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-4">
          <div className="flex items-center justify-between text-[11px] uppercase tracking-wider text-slate-400">
            <span>Support (Max Put OI)</span>
            <TrendingUp className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-emerald-400 tabular-nums">
            {analytics?.max_put_oi_strike
              ? analytics.max_put_oi_strike.toLocaleString('en-IN')
              : '—'}
          </div>
          <div className="mt-1.5 font-mono text-xs text-slate-400 tabular-nums">
            Total Put OI: {analytics ? formatCompactNumber(analytics.total_put_oi) : '—'}
          </div>
        </div>
      </section>

      {/* Recharts Grouped BarChart with Synchronized Live Spot Reference Line */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-cyan-400" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
              Call vs. Put Open Interest Wall (Synchronized Spot Reference)
            </h2>
          </div>
          <span className="font-mono text-[11px] text-slate-400 tabular-nums">
            Spot ₹{activeSpot.toFixed(2)} · ATM {spotBracket.atmStrike} · {strikes.length} strikes
          </span>
        </div>

        <div className="mt-4 h-[340px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={strikes} margin={{ top: 18, right: 20, left: 8, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
              <XAxis
                dataKey="strike_price"
                type="number"
                domain={['dataMin', 'dataMax']}
                stroke="#64748b"
                tick={{ fill: '#94a3b8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
              />
              <YAxis
                stroke="#64748b"
                tickFormatter={(v: number) => formatCompactNumber(v)}
                tick={{ fill: '#94a3b8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#090e1a',
                  borderColor: '#1e293b',
                  borderRadius: '0.5rem',
                  fontSize: '12px',
                  fontFamily: 'JetBrains Mono',
                }}
                formatter={(value, name) => [
                  Number(value).toLocaleString('en-IN'),
                  String(name),
                ]}
                labelFormatter={(label) => `Strike ${label}`}
              />
              <Legend wrapperStyle={{ fontSize: '12px', fontFamily: 'JetBrains Mono' }} />
              <ReferenceLine
                x={activeSpot}
                stroke={isSimulated ? '#fbbf24' : '#22d3ee'}
                strokeWidth={2}
                strokeDasharray="4 4"
                label={{
                  value: `SPOT ₹${activeSpot.toFixed(0)} • ATM ${spotBracket.atmStrike}`,
                  fill: isSimulated ? '#fbbf24' : '#22d3ee',
                  fontSize: 10,
                  fontFamily: 'JetBrains Mono',
                  position: 'top',
                }}
              />
              <Bar dataKey="call_oi" name="Call OI (Resistance)" fill="#f43f5e" radius={[2, 2, 0, 0]} />
              <Bar dataKey="put_oi" name="Put OI (Support)" fill="#10b981" radius={[2, 2, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </section>

      {/* Sensibull / Dhan Institutional Option Chain Matrix + Spot Tick Simulator */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-4 space-y-3">
        {/* Compact Interactive Spot Tick Simulator Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800/90 bg-[#070b14] px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-amber-400" />
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-200">
              Spot Tick Simulator
            </span>
            <span className="hidden sm:inline font-mono text-[11px] text-slate-400">
              (Test live ITM/OTM quadrant shading &amp; floating Spot Divider across strikes)
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
            <button
              type="button"
              onClick={() => nudgeSpot(-100)}
              className="rounded border border-slate-700 bg-slate-900 hover:border-amber-500/50 px-2 py-1 text-[11px] text-slate-200 transition cursor-pointer"
            >
              -100
            </button>
            <button
              type="button"
              onClick={() => nudgeSpot(-25)}
              className="rounded border border-slate-700 bg-slate-900 hover:border-amber-500/50 px-2 py-1 text-[11px] text-slate-200 transition cursor-pointer"
            >
              -25 pt
            </button>

            <input
              type="range"
              min={Math.round(baseSpot - simSpan)}
              max={Math.round(baseSpot + simSpan)}
              step={5}
              value={activeSpot}
              onChange={(e) => setSimulatedSpot(Number(e.target.value))}
              className="w-32 sm:w-44 accent-cyan-400 cursor-pointer"
            />

            <button
              type="button"
              onClick={() => nudgeSpot(25)}
              className="rounded border border-slate-700 bg-slate-900 hover:border-amber-500/50 px-2 py-1 text-[11px] text-slate-200 transition cursor-pointer"
            >
              +25 pt
            </button>
            <button
              type="button"
              onClick={() => nudgeSpot(100)}
              className="rounded border border-slate-700 bg-slate-900 hover:border-amber-500/50 px-2 py-1 text-[11px] text-slate-200 transition cursor-pointer"
            >
              +100
            </button>

            <button
              type="button"
              disabled={!isSimulated}
              onClick={() => setSimulatedSpot(null)}
              className="flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 hover:bg-cyan-500/20 disabled:opacity-40 px-2.5 py-1 text-[11px] font-semibold text-cyan-300 transition cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              Reset to Live Spot
            </button>
          </div>
        </div>

        {/* Legend Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] font-mono text-slate-400">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-amber-500/25 border border-amber-500/40" />
              ITM Quadrant
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-[#0B0F19] border border-slate-700" />
              OTM Quadrant
            </span>
          </div>
          <div>
            <span className="text-rose-400">■ Call OI Bar</span> ·{' '}
            <span className="text-emerald-400">■ Put OI Bar</span> (scaled to max strike OI:{' '}
            {formatCompactNumber(maxSingleOi)})
          </div>
        </div>

        {/* Institutional Option Chain Table */}
        <div className="max-h-[520px] overflow-auto rounded-lg border border-slate-800/90 bg-[#0B0F19]">
          <table className="w-full border-collapse text-right font-mono text-xs tabular-nums">
            <thead className="sticky top-0 z-20 bg-slate-900/95 backdrop-blur text-[10px] uppercase tracking-wider text-slate-400 shadow-sm">
              <tr>
                <th className="px-3 py-2.5 text-left text-rose-300">CALL OI</th>
                <th className="px-2.5 py-2.5">CALL IV</th>
                <th className="px-2.5 py-2.5">CALL Δ</th>
                <th className="px-3 py-2.5 text-slate-200">CALL LTP</th>
                <th className="px-3.5 py-2.5 bg-slate-800 text-center text-cyan-300">STRIKE</th>
                <th className="px-3 py-2.5 text-slate-200">PUT LTP</th>
                <th className="px-2.5 py-2.5">PUT Δ</th>
                <th className="px-2.5 py-2.5">PUT IV</th>
                <th className="px-3 py-2.5 text-right text-emerald-300">PUT OI</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {strikes.length > 0 &&
                spotBracket.lowerStrike === null &&
                renderSpotDividerRow('spot-divider-top')}

              {strikes.map((row) => {
                const strikeVal = row.strike_price ?? row.strike
                const callIsItm = strikeVal < activeSpot
                const putIsItm = strikeVal > activeSpot
                const isAtmStrike = strikeVal === spotBracket.atmStrike

                const callOiPct = Math.min(100, (row.call_oi / maxSingleOi) * 100)
                const putOiPct = Math.min(100, (row.put_oi / maxSingleOi) * 100)

                const callBg = callIsItm ? 'bg-amber-500/[0.06]' : 'bg-[#0B0F19]'
                const putBg = putIsItm ? 'bg-amber-500/[0.06]' : 'bg-[#0B0F19]'

                const showDividerAfterRow =
                  spotBracket.lowerStrike !== null && strikeVal === spotBracket.lowerStrike

                return (
                  <Fragment key={strikeVal}>
                    <tr className="group transition-colors hover:brightness-125">
                      {/* CALL OI with inline proportional crimson/rose bar */}
                      <td className={`relative overflow-hidden px-3 py-2 text-left ${callBg}`}>
                        <div
                          className="pointer-events-none absolute inset-y-1 left-0 rounded-r bg-rose-500/25 transition-all duration-300"
                          style={{ width: `${callOiPct}%` }}
                        />
                        <span className="relative z-10 font-medium text-rose-200">
                          {formatCompactNumber(row.call_oi)}
                        </span>
                      </td>

                      <td className={`px-2.5 py-2 text-slate-400 ${callBg}`}>
                        {row.call_iv > 0 ? `${(row.call_iv * 100).toFixed(1)}%` : '—'}
                      </td>

                      <td className={`px-2.5 py-2 text-slate-300 ${callBg}`}>
                        {row.call_delta.toFixed(2)}
                      </td>

                      <td className={`px-3 py-2 font-semibold text-slate-100 ${callBg}`}>
                        ₹{row.call_ltp.toFixed(2)}
                      </td>

                      {/* Center STRIKE Spine */}
                      <td
                        className={`px-3.5 py-2 text-center font-bold border-x border-slate-800/90 ${
                          isAtmStrike
                            ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-inset ring-cyan-400/50'
                            : 'bg-slate-900/95 text-slate-200'
                        }`}
                      >
                        {strikeVal.toLocaleString('en-IN')}
                      </td>

                      <td className={`px-3 py-2 font-semibold text-slate-100 ${putBg}`}>
                        ₹{row.put_ltp.toFixed(2)}
                      </td>

                      <td className={`px-2.5 py-2 text-slate-300 ${putBg}`}>
                        {row.put_delta.toFixed(2)}
                      </td>

                      <td className={`px-2.5 py-2 text-slate-400 ${putBg}`}>
                        {row.put_iv > 0 ? `${(row.put_iv * 100).toFixed(1)}%` : '—'}
                      </td>

                      {/* PUT OI with inline proportional emerald bar */}
                      <td className={`relative overflow-hidden px-3 py-2 text-right ${putBg}`}>
                        <div
                          className="pointer-events-none absolute inset-y-1 right-0 rounded-l bg-emerald-500/25 transition-all duration-300"
                          style={{ width: `${putOiPct}%` }}
                        />
                        <span className="relative z-10 font-medium text-emerald-200">
                          {formatCompactNumber(row.put_oi)}
                        </span>
                      </td>
                    </tr>

                    {showDividerAfterRow && renderSpotDividerRow(`spot-divider-${strikeVal}`)}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
