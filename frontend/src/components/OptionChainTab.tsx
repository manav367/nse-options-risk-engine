import { useMemo } from 'react'
import { BarChart3, Database, RefreshCw, TrendingDown, TrendingUp } from 'lucide-react'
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
  loading: boolean
  onRunEtl: () => void
}

export function OptionChainTab({
  symbol,
  dte,
  onDteChange,
  analytics,
  loading,
  onRunEtl,
}: OptionChainTabProps) {
  const lotSize = NSE_LOT_SIZES[symbol]
  const strikeWindow = symbol === 'NIFTY' ? 800 : 1500
  const strikeStep = STRIKE_INTERVALS[symbol]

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

  const dataSource = analytics?.data_source ?? 'YFINANCE SPOT + SKEW'
  const isLiveNse = dataSource.toUpperCase().includes('NSE LIVE')

  return (
    <div className="space-y-4">
      {/* ETL Action Toolbar */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0b1120] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Database className="h-4 w-4 text-cyan-400" />
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                SQL CTE Option Chain Warehouse ({symbol})
              </span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  isLiveNse
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300'
                }`}
              >
                {dataSource}
              </span>
            </div>
            <p className="font-mono text-[11px] text-slate-400">
              Window: ±{strikeWindow} pts · Step: {strikeStep} pts · Lot: {lotSize}u
              {analytics?.captured_at
                ? ` · Snapshot: ${new Date(analytics.captured_at).toLocaleTimeString()}`
                : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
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
          <div className="text-[11px] uppercase tracking-wider text-slate-400">
            {symbol} Underlying Spot
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-50 tabular-nums">
            {analytics
              ? analytics.spot_price.toLocaleString('en-IN', { minimumFractionDigits: 2 })
              : '—'}
          </div>
          <div className="mt-1.5 font-mono text-xs text-slate-400 tabular-nums">
            30D Realized Vol:{' '}
            <span className="text-cyan-300 font-semibold">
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

      {/* Recharts Grouped BarChart: Call vs Put Open Interest Across Strikes */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-4">
        <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-cyan-400" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
              Call vs. Put Open Interest Distribution Across Strikes
            </h2>
          </div>
          <span className="font-mono text-[11px] text-slate-400">
            {analytics ? `${analytics.strikes_oi.length} strikes ingested` : '0 strikes'}
          </span>
        </div>

        <div className="mt-4 h-[360px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              data={analytics?.strikes_oi ?? []}
              margin={{ top: 12, right: 20, left: 8, bottom: 8 }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
              <XAxis
                dataKey="strike"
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
              {analytics && (
                <ReferenceLine
                  x={snapStrikeToAtm(analytics.spot_price, symbol)}
                  stroke="#22d3ee"
                  strokeDasharray="4 4"
                  label={{ value: 'ATM', fill: '#22d3ee', fontSize: 10, position: 'top' }}
                />
              )}
              <Bar dataKey="call_oi" name="Call OI (Resistance)" fill="#f43f5e" radius={[2, 2, 0, 0]} />
              <Bar dataKey="put_oi" name="Put OI (Support)" fill="#10b981" radius={[2, 2, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </section>

      {/* Strike-by-Strike Enriched SQL Snapshot Matrix */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0b1120] p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Enriched Option Chain Snapshot Matrix (LTP · BSM IV · Delta · Open Interest)
          </h3>
          <span className="font-mono text-[11px] text-slate-500">Highlighted Row = ATM Strike</span>
        </div>

        <div className="max-h-[300px] overflow-auto rounded-lg border border-slate-800/80">
          <table className="w-full text-right font-mono text-xs tabular-nums">
            <thead className="sticky top-0 bg-slate-900 text-[10px] uppercase text-slate-400">
              <tr>
                <th className="px-3 py-2">Call OI</th>
                <th className="px-3 py-2">Call IV</th>
                <th className="px-3 py-2">Call Δ</th>
                <th className="px-3 py-2">Call LTP</th>
                <th className="px-3 py-2 bg-slate-800 text-center text-cyan-300">Strike</th>
                <th className="px-3 py-2">Put LTP</th>
                <th className="px-3 py-2">Put Δ</th>
                <th className="px-3 py-2">Put IV</th>
                <th className="px-3 py-2">Put OI</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {(analytics?.strikes_oi ?? []).map((row) => {
                const isAtm =
                  analytics !== null &&
                  row.strike === snapStrikeToAtm(analytics.spot_price, symbol)
                return (
                  <tr
                    key={row.strike}
                    className={isAtm ? 'bg-cyan-500/10' : 'hover:bg-slate-900/60'}
                  >
                    <td className="px-3 py-1.5 text-rose-300">{formatCompactNumber(row.call_oi)}</td>
                    <td className="px-3 py-1.5 text-slate-400">{(row.call_iv * 100).toFixed(1)}%</td>
                    <td className="px-3 py-1.5 text-slate-300">{row.call_delta.toFixed(2)}</td>
                    <td className="px-3 py-1.5 text-slate-100">₹{row.call_ltp.toFixed(2)}</td>
                    <td className="px-3 py-1.5 bg-slate-900/90 text-center font-bold text-cyan-300">
                      {row.strike}
                    </td>
                    <td className="px-3 py-1.5 text-slate-100">₹{row.put_ltp.toFixed(2)}</td>
                    <td className="px-3 py-1.5 text-slate-300">{row.put_delta.toFixed(2)}</td>
                    <td className="px-3 py-1.5 text-slate-400">{(row.put_iv * 100).toFixed(1)}%</td>
                    <td className="px-3 py-1.5 text-emerald-300">{formatCompactNumber(row.put_oi)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
