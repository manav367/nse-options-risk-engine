import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CandleBar } from '../src/api/client.ts'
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
} from '../src/utils/indicators.ts'

function makeSessionCandles(): CandleBar[] {
  // Session 1: 2026-12-17 09:15 IST (03:45 UTC)
  const day1Base = Math.floor(Date.UTC(2026, 11, 17, 3, 45, 0) / 1000)
  // Session 2: 2026-12-18 09:15 IST (03:45 UTC)
  const day2Base = Math.floor(Date.UTC(2026, 11, 18, 3, 45, 0) / 1000)

  const bars: CandleBar[] = []
  for (let i = 0; i < 20; i++) {
    const px = 25500 + i * 10
    bars.push({
      time: day1Base + i * 300,
      open: px - 5,
      high: px + 15,
      low: px - 12,
      close: px,
      volume: 10000 + i * 500,
    })
  }
  for (let i = 0; i < 20; i++) {
    const px = 25700 + (i < 10 ? i * 12 : (20 - i) * 8)
    bars.push({
      time: day2Base + i * 300,
      open: px - 4,
      high: px + 18,
      low: px - 14,
      close: px,
      volume: 15000 + i * 400,
    })
  }
  return bars
}

describe('Technical Indicator Engine (indicators.ts)', () => {
  it('computes SMA & EMA deterministically without mutating input bars', () => {
    const candles = makeSessionCandles()
    const snapshot = JSON.stringify(candles)
    const sma5 = calculateSMA(candles, 5)
    const ema9 = calculateEMA(candles, 9)

    assert.equal(JSON.stringify(candles), snapshot)
    assert.equal(sma5.length, candles.length - 4)
    assert.equal(ema9.length, candles.length - 8)
    assert.equal(sma5[0].value, 25520)
    assert.equal(ema9[0].value, 25540)
  })

  it('resets Intraday VWAP cleanly at 09:15 IST on a new trading session', () => {
    const candles = makeSessionCandles()
    const vwap = calculateIntradayVWAP(candles)
    assert.equal(vwap.length, candles.length)

    const s2First = candles[20]
    const expectedTp = Number(((s2First.high + s2First.low + s2First.close) / 3).toFixed(2))
    assert.equal(vwap[20].value, expectedTp)
  })

  it('computes Bollinger Bands, Supertrend, RSI(14), MACD(12,26,9), PDH/PDL/PDC, & Heikin-Ashi', () => {
    const candles = makeSessionCandles()

    const bb = calculateBollingerBands(candles, 20, 2)
    assert.equal(bb.length, candles.length - 19)
    assert.ok(bb[0].upper > bb[0].basis && bb[0].basis > bb[0].lower)

    const st = calculateSupertrend(candles, 10, 3)
    assert.ok(st.length > 0)
    for (const pt of st) {
      assert.ok(pt.direction === 1 || pt.direction === -1)
      assert.equal(pt.color, pt.direction === 1 ? '#00E5A0' : '#FF3B5C')
    }

    const rsi = calculateRSI(candles, 14)
    assert.ok(rsi.length > 0)
    assert.equal(rsi[0].value, 100)
    for (const pt of rsi) {
      assert.ok(pt.value >= 0 && pt.value <= 100)
    }

    const macd = calculateMACD(candles, 12, 26, 9)
    assert.ok(macd.length > 0)
    for (const pt of macd) {
      assert.ok(Math.abs(pt.macd - pt.signal - pt.histogram) <= 0.02)
    }

    const pdLevels = computePreviousDayLevels(candles)
    if (!pdLevels) {
      assert.fail('Expected computePreviousDayLevels to return non-null levels')
    }
    assert.equal(pdLevels.pdc, 25690)
    assert.equal(pdLevels.pdh, 25705)
    assert.equal(pdLevels.pdl, 25488)

    const ha = toHeikinAshi(candles)
    assert.equal(ha.length, candles.length)
    for (const b of ha) {
      assert.ok(b.high >= Math.max(b.open, b.close))
      assert.ok(b.low <= Math.min(b.open, b.close))
    }
  })
})
