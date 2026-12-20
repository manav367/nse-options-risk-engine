import type { ReactElement } from 'react'

interface DeltaPsiLogoProps {
  className?: string
  size?: number
}

/**
 * Minimalist geometric terminal monogram badge (32x32):
 * - Rounded square (#111520) with subtle 1px #00B4D8/30 border
 * - Crisp upward-stepping candlestick & pulse glyph in #00B4D8 and #00E5A0
 */
export function DeltaPsiLogo({ className = '', size = 32 }: DeltaPsiLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-label="nse-options-pricing-engine Monogram"
      className={`shrink-0 ${className}`}
    >
      {/* Rounded obsidian square with subtle 1px border */}
      <rect
        x="0.5"
        y="0.5"
        width="31"
        height="31"
        rx="7.5"
        fill="#111520"
        stroke="#1E2538"
        strokeWidth="1"
      />

      {/* Step 1 candlestick (pixel-aligned) */}
      <line x1="9" y1="17" x2="9" y2="25" stroke="#94A3B8" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="7" y="19" width="4" height="4" rx="0.75" fill="#94A3B8" />

      {/* Step 2 candlestick (pixel-aligned) */}
      <line x1="16" y1="12" x2="16" y2="22" stroke="#E2E8F0" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="14" y="14" width="4" height="5" rx="0.75" fill="#E2E8F0" />

      {/* Step 3 breakout candlestick (pixel-aligned) */}
      <line x1="23" y1="7" x2="23" y2="18" stroke="#00E5A0" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="21" y="9" width="4" height="6" rx="0.75" fill="#00E5A0" />
    </svg>
  )
}

export interface DeltaPsiMarkerProps {
  viewBox?: {
    x?: number
    y?: number
    width?: number
    height?: number
  }
  text: string
  variant: 'spot' | 'bep' | 'var_tail'
  placement?: 'top' | 'bottom'
  align?: 'left' | 'right' | 'center'
}

/**
 * Custom Recharts <ReferenceLine> SVG marker stamping Spot/Forward, Breakeven, and 99% VaR Tail boundaries
 * with Δ triangular endpoints and a mini straddle-V badge.
 */
export function DeltaPsiReferenceMarker({
  viewBox,
  text,
  variant,
  placement = 'top',
  align = 'center',
}: DeltaPsiMarkerProps): ReactElement | null {
  const x = viewBox?.x ?? 0
  const y = viewBox?.y ?? 0
  const height = viewBox?.height ?? 300
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null

  const palette =
    variant === 'bep'
      ? {
          stroke: '#00E5A0',
          text: '#00E5A0',
          bg: 'rgba(5, 7, 12, 0.90)',
          border: 'rgba(0, 229, 160, 0.55)',
        }
      : variant === 'var_tail'
        ? {
            stroke: '#FF3B5C',
            text: '#FF3B5C',
            bg: 'rgba(5, 7, 12, 0.90)',
            border: 'rgba(255, 59, 92, 0.55)',
          }
        : {
            stroke: '#00B4D8',
            text: '#F1F5F9',
            bg: 'rgba(5, 7, 12, 0.90)',
            border: 'rgba(0, 180, 216, 0.60)',
          }

  const badgeWidth = Math.max(76, text.length * 6.2 + 24)
  const badgeHeight = 18
  const anchorY = placement === 'top' ? y + 2 : y + height - badgeHeight - 4
  const triTipY = placement === 'top' ? y + 1 : y + height - 1

  let badgeX = x - badgeWidth / 2
  if (align === 'left') badgeX = x - badgeWidth - 5
  if (align === 'right') badgeX = x + 5

  return (
    <g className="select-none pointer-events-none">
      {/* Signature Δ triangular endpoint stamped directly onto the reference boundary */}
      {placement === 'top' ? (
        <polygon
          points={`${x},${triTipY + 6} ${x - 4.5},${triTipY - 2} ${x + 4.5},${triTipY - 2}`}
          fill={palette.stroke}
        />
      ) : (
        <polygon
          points={`${x},${triTipY - 6} ${x - 4.5},${triTipY + 2} ${x + 4.5},${triTipY + 2}`}
          fill={palette.stroke}
        />
      )}

      {/* Translucent Obsidian Pill with Straddle-V Glyph */}
      <rect
        x={badgeX}
        y={placement === 'top' ? anchorY + 6 : anchorY - 4}
        width={badgeWidth}
        height={badgeHeight}
        rx={4}
        fill={palette.bg}
        stroke={palette.border}
        strokeWidth={1}
      />

      {/* Mini Straddle Payoff V-curve + Δ glyph inside pill */}
      <path
        d={`M ${badgeX + 5} ${(placement === 'top' ? anchorY + 6 : anchorY - 4) + 6} L ${badgeX + 9} ${(placement === 'top' ? anchorY + 6 : anchorY - 4) + 12.5} L ${badgeX + 13.5} ${(placement === 'top' ? anchorY + 6 : anchorY - 4) + 5.5}`}
        stroke={variant === 'var_tail' ? '#FF3B5C' : '#00E5A0'}
        strokeWidth={1.45}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />

      <text
        x={badgeX + 17.5}
        y={(placement === 'top' ? anchorY + 6 : anchorY - 4) + 12.5}
        fill={palette.text}
        fontSize={9.5}
        fontWeight={700}
        fontFamily="JetBrains Mono, ui-monospace, monospace"
      >
        {text}
      </text>
    </g>
  )
}
