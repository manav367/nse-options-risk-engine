import { AlertTriangle, CheckCircle2, RefreshCw, ShieldCheck, X } from 'lucide-react'
import {
  formatINR,
  formatStrike,
  type OptionChainAuditCheck,
  type OptionChainAuditResponse,
} from '../api/client'
import { DeltaPsiLogo } from './DeltaPsiLogo'

interface InvariantAuditSlideOverProps {
  open: boolean
  onClose: () => void
  symbol: string
  expiryDate: string
  marketStatus?: 'OPEN' | 'CLOSED'
  dataSource?: string
  audit: OptionChainAuditResponse | null
  loading: boolean
  onRefresh: () => void
}

export function InvariantAuditSlideOver({
  open,
  onClose,
  symbol,
  expiryDate,
  marketStatus = 'CLOSED',
  dataSource,
  audit,
  loading,
  onRefresh,
}: InvariantAuditSlideOverProps) {
  if (!open) return null

  const isFallbackSnapshot =
    dataSource === 'CACHED_CLOSE' || dataSource === 'OFFLINE SKEW FALLBACK'
  const isLiveExchangeSource =
    !isFallbackSnapshot &&
    (dataSource === 'LIVE_EXCHANGE' ||
      Boolean(dataSource && /LIVE/i.test(dataSource)))
  const feedStatusSubtitle = isFallbackSnapshot
    ? 'CACHED CLOSE SNAPSHOT'
    : marketStatus === 'OPEN' && isLiveExchangeSource
      ? 'NSE/BSE OFFICIAL · LIVE'
      : 'NSE/BSE OFFICIAL · LAST CLOSE (3:30 PM IST)'

  const isHealthy = audit ? audit.is_healthy : true
  const checks: OptionChainAuditCheck[] =
    audit?.checks && audit.checks.length > 0
      ? audit.checks
      : [
          {
            id: 'IMPLIED_FORWARD_CARRY',
            label: 'Synthetic Forward Implied Carry',
            formula: '((F − S) / S) × (365 / DTE)',
            status: audit?.carry_skew_warning ? 'WARN' : 'PASS',
            observed: audit
              ? `${audit.annualized_implied_carry_pct >= 0 ? '+' : ''}${audit.annualized_implied_carry_pct.toFixed(2)}% ann.`
              : 'Evaluating...',
            threshold: '[-2.00%, +10.00%]',
          },
          {
            id: 'SPOT_CANDLE_SYNC',
            label: 'Spot ↔ Final Candlestick Close',
            formula: '|S_chain − C_last|',
            status:
              audit?.spot_candle_divergence !== null &&
              audit?.spot_candle_divergence !== undefined &&
              audit.spot_candle_divergence > 0.5
                ? 'WARN'
                : 'PASS',
            observed:
              audit?.spot_candle_divergence !== null &&
              audit?.spot_candle_divergence !== undefined
                ? `${audit.spot_candle_divergence.toFixed(2)} pts`
                : 'Synced',
            threshold: '≤ 0.50 pts',
          },
          {
            id: 'PREV_CLOSE_PCT_BASE',
            label: 'Previous-Close % Change Base',
            formula: '(LTP − PrevClose) / PrevClose',
            status: (audit?.parity_base_warnings ?? 0) > 0 ? 'WARN' : 'PASS',
            observed: `${audit?.parity_base_warnings ?? 0} mismatches`,
            threshold: '0 mismatches',
          },
        ]

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label="Real-Time Market-Data Invariant Audit"
    >
      {/* Translucent Backdrop */}
      <div
        className="fixed inset-0 bg-black/65 backdrop-blur-xs transition-opacity"
        onClick={onClose}
      />

      {/* Slide-Over Glass Panel */}
      <aside className="relative z-10 flex h-full w-full max-w-xl flex-col border-l border-[#1E2538]/80 bg-[#070A12]/92 backdrop-blur-xl shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[#1E2538]/70 px-5 py-4">
          <div className="flex items-center gap-3 min-w-0">
            <DeltaPsiLogo size={32} />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate text-sm font-bold tracking-wide text-[#F1F5F9]">
                  Market-Data Invariant Audit
                </h2>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold glass-badge ${
                    isHealthy
                      ? 'border-[#00E5A0]/45 text-[#00E5A0]'
                      : 'border-[#FF3B5C]/50 text-[#FF3B5C]'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      isHealthy ? 'bg-[#00E5A0]' : 'bg-[#FF3B5C]'
                    }`}
                  />
                  {isHealthy ? 'PASS' : `WARN (${audit?.warnings.length ?? 1})`}
                </span>
              </div>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-[#94A3B8]">
                <span>{symbol}</span>
                <span>·</span>
                <span>{expiryDate || 'Active Expiry'}</span>
                <span>·</span>
                <span
                  className={
                    isFallbackSnapshot
                      ? 'text-amber-200/90'
                      : marketStatus === 'OPEN' && isLiveExchangeSource
                        ? 'text-[#00E5A0]'
                        : 'text-amber-200/90'
                  }
                >
                  {feedStatusSubtitle}
                </span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onRefresh}
              title="Re-run invariant reconciliation audit"
              className="inline-flex items-center gap-1 rounded-lg border border-[#1E2538] bg-[#111520]/80 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-[#38BDF8] hover:border-[#00B4D8]/60 hover:bg-[#00B4D8]/10 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Audit</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Invariant Audit panel"
              className="rounded-lg border border-[#1E2538] bg-[#111520]/80 p-1.5 text-[#94A3B8] hover:text-[#F1F5F9] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5 font-mono text-xs tabular-nums">
          {/* Quantitative Basis & Synchronization Snapshot */}
          <div className="glass-panel rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-[#94A3B8]">
              <span className="flex items-center gap-1.5 font-semibold text-[#38BDF8]">
                <ShieldCheck className="h-3.5 w-3.5" />
                Cross-Feed Reconciliation Telemetry
              </span>
              <span>DTE: {audit ? `${audit.dte_days.toFixed(2)}d` : '—'}</span>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div className="glass-subpanel rounded-lg p-2.5">
                <div className="text-[10px] text-[#94A3B8]">Authoritative Spot (S)</div>
                <div className="mt-0.5 text-sm font-bold text-[#F1F5F9]">
                  {audit ? formatINR(audit.spot_price) : '—'}
                </div>
              </div>
              <div className="glass-subpanel rounded-lg p-2.5">
                <div className="text-[10px] text-[#94A3B8]">Synthetic Future (F)</div>
                <div className="mt-0.5 text-sm font-bold text-[#38BDF8]">
                  {audit ? formatINR(audit.synthetic_future) : '—'}
                </div>
              </div>
              <div className="glass-subpanel rounded-lg p-2.5">
                <div className="text-[10px] text-[#94A3B8]">Forward Basis (F − S)</div>
                <div className="mt-0.5 text-sm font-bold text-[#F1F5F9]">
                  {audit
                    ? `${audit.basis >= 0 ? '+' : ''}${formatStrike(audit.basis, 2)} pts`
                    : '—'}
                </div>
              </div>
              <div className="glass-subpanel rounded-lg p-2.5">
                <div className="text-[10px] text-[#94A3B8]">Implied Carry (Ann.)</div>
                <div
                  className={`mt-0.5 text-sm font-bold ${
                    audit?.carry_skew_warning ? 'text-[#FF3B5C]' : 'text-[#00E5A0]'
                  }`}
                >
                  {audit
                    ? `${audit.annualized_implied_carry_pct >= 0 ? '+' : ''}${audit.annualized_implied_carry_pct.toFixed(2)}%`
                    : '—'}
                </div>
              </div>
              <div className="glass-subpanel rounded-lg p-2.5">
                <div className="text-[10px] text-[#94A3B8]">Final Candle Close</div>
                <div className="mt-0.5 text-sm font-bold text-[#F1F5F9]">
                  {audit?.last_candle_close ? formatINR(audit.last_candle_close) : 'Synced'}
                </div>
              </div>
              <div className="glass-subpanel rounded-lg p-2.5">
                <div className="text-[10px] text-[#94A3B8]">Spot ↔ Candle Δ</div>
                <div
                  className={`mt-0.5 text-sm font-bold ${
                    (audit?.spot_candle_divergence ?? 0) > 0.5
                      ? 'text-[#FF3B5C]'
                      : 'text-[#00E5A0]'
                  }`}
                >
                  {audit?.spot_candle_divergence !== null &&
                  audit?.spot_candle_divergence !== undefined
                    ? `${audit.spot_candle_divergence.toFixed(2)} pts`
                    : '0.00 pts'}
                </div>
              </div>
            </div>
          </div>

          {/* 5 Automated No-Arbitrage & Timestamp Invariant Checks */}
          <div className="space-y-2">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-[#94A3B8]">
              Automated Quantitative Invariants ({checks.length})
            </div>
            {checks.map((chk) => {
              const pass = chk.status === 'PASS'
              return (
                <div
                  key={chk.id}
                  className="glass-panel rounded-xl p-3.5 flex items-start justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2">
                      {pass ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#00E5A0]" />
                      ) : (
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#FF3B5C]" />
                      )}
                      <span className="font-sans text-xs font-semibold text-[#F1F5F9]">
                        {chk.label}
                      </span>
                    </div>
                    <div className="text-[10px] text-[#64748B]">
                      Formula: <span className="text-[#94A3B8]">{chk.formula}</span> · Bound:{' '}
                      <span className="text-[#94A3B8]">{chk.threshold}</span>
                    </div>
                  </div>

                  <div className="shrink-0 text-right space-y-1">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[9.5px] font-semibold glass-badge ${
                        pass
                          ? 'border-[#00E5A0]/40 text-[#00E5A0]'
                          : 'border-[#FF3B5C]/45 text-[#FF3B5C]'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          pass ? 'bg-[#00E5A0]' : 'bg-[#FF3B5C]'
                        }`}
                      />
                      {chk.status}
                    </span>
                    <div className="text-[11px] font-semibold text-[#F1F5F9]">{chk.observed}</div>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Detailed Warning Alerts (when any invariant flags a skew/mismatch) */}
          {audit && audit.warnings.length > 0 && (
            <div className="space-y-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[#FF3B5C]">
                Active Diagnostic Warnings
              </div>
              {audit.warnings.map((w, idx) => (
                <div
                  key={`${w.code}-${idx}`}
                  className="rounded-xl border border-[#FF3B5C]/40 bg-[#FF3B5C]/10 p-3 text-[11px] leading-relaxed text-[#F1F5F9]"
                >
                  <div className="font-bold text-[#FF3B5C]">{w.code}</div>
                  <p className="mt-1 font-sans text-xs text-[#F1F5F9]/90">{w.message}</p>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Slide-Over Footer */}
        <div className="border-t border-[#1E2538]/70 px-5 py-3 font-mono text-[10px] text-[#64748B]">
          nse-options-pricing-engine Invariant Engine · Continuous Black-76 put-call parity, carry, &amp; OHLC close verification.
        </div>
      </aside>
    </div>
  )
}
