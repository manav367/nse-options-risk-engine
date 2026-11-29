"""NSE option chain ETL pipeline with Yahoo Finance live spot/volatility and BSM Greeks enrichment."""

from __future__ import annotations

import logging
import math
from datetime import datetime, timezone
from typing import Any

import numpy as np
import pandas as pd
import yfinance as yf
from sqlalchemy.orm import Session

from app.database import OptionChainSnapshot, SessionLocal, init_db
from app.quant_math import (
    DEFAULT_RISK_FREE_RATE,
    OptionType,
    black_scholes_price,
    calculate_greeks,
    implied_volatility,
)

try:
    from nsepython import nse_optionchain_scrapper
except ImportError:  # pragma: no cover
    nse_optionchain_scrapper = None

logger = logging.getLogger(__name__)

YFINANCE_TICKER_MAP: dict[str, str] = {
    "NIFTY": "^NSEI",
    "BANKNIFTY": "^NSEBANK",
}

FALLBACK_MARKET_CONTEXT: dict[str, tuple[float, float]] = {
    "NIFTY": (24200.0, 0.145),
    "BANKNIFTY": (52000.0, 0.160),
}

SYMBOL_CHAIN_SPECS: dict[str, tuple[int, float, int]] = {
    # symbol: (strike_step, strike_window_points, lot_size)
    "NIFTY": (50, 800.0, 65),
    "BANKNIFTY": (100, 1500.0, 30),
}


def _get_chain_spec(symbol: str) -> tuple[int, float, int]:
    """Return (strike_step, strike_window, lot_size) for the given NSE index symbol."""
    return SYMBOL_CHAIN_SPECS.get(symbol.strip().upper(), (50, 800.0, 65))


def fetch_yfinance_market_context(symbol: str = "NIFTY") -> dict[str, Any]:
    """Fetch latest underlying spot price and 30-day annualized realized volatility via ``yfinance``.

    Maps ``"NIFTY"`` -> ``"^NSEI"`` and ``"BANKNIFTY"`` -> ``"^NSEBANK"``, pulls 1 month of
    daily bars (``period="1mo"``, ``interval="1d"``), extracts the latest ``Close`` price,
    and computes annualized realized volatility ``std(log_returns) * sqrt(252)``. Safely
    falls back to calibrated defaults (``24200.0`` for NIFTY, ``52000.0`` for BANKNIFTY)
    if offline or unavailable.
    """
    clean_symbol = symbol.strip().upper()
    ticker_symbol = YFINANCE_TICKER_MAP.get(clean_symbol, f"{clean_symbol}.NS")
    default_spot, default_vol = FALLBACK_MARKET_CONTEXT.get(clean_symbol, (24200.0, 0.145))

    try:
        ticker = yf.Ticker(ticker_symbol)
        try:
            hist = ticker.history(period="1mo", interval="1d", multi_level_index=False)
        except TypeError:
            hist = ticker.history(period="1mo", interval="1d")

        if hist is None or hist.empty:
            raise ValueError(f"Empty history returned by yfinance for {ticker_symbol}.")

        if isinstance(hist.columns, pd.MultiIndex):
            hist = hist.copy()
            hist.columns = hist.columns.get_level_values(0)

        if "Close" not in hist.columns:
            raise ValueError(f"'Close' column missing in yfinance data for {ticker_symbol}.")

        closes = pd.to_numeric(hist["Close"], errors="coerce").dropna()
        if closes.empty or float(closes.iloc[-1]) <= 0.0:
            raise ValueError(f"No valid positive Close prices for {ticker_symbol}.")

        spot_price = round(float(closes.iloc[-1]), 2)

        realized_vol = default_vol
        if len(closes) >= 3:
            log_returns = np.log(closes / closes.shift(1)).dropna()
            if len(log_returns) >= 2:
                raw_vol = float(log_returns.std(ddof=1) * math.sqrt(252.0))
                if math.isfinite(raw_vol) and raw_vol > 0.0:
                    realized_vol = min(max(raw_vol, 0.06), 1.50)

        return {
            "symbol": clean_symbol,
            "ticker": ticker_symbol,
            "spot_price": spot_price,
            "realized_vol": round(realized_vol, 4),
            "yfinance_live": True,
        }
    except Exception as exc:
        logger.warning(
            "yfinance market context fallback triggered for %s (%s): %s",
            clean_symbol,
            ticker_symbol,
            exc,
        )
        return {
            "symbol": clean_symbol,
            "ticker": ticker_symbol,
            "spot_price": default_spot,
            "realized_vol": round(default_vol, 4),
            "yfinance_live": False,
        }


def fetch_option_chain(symbol: str = "NIFTY") -> dict[str, Any]:
    """Fetch raw option chain JSON payload from NSE via ``nsepython``."""
    if nse_optionchain_scrapper is None:
        raise RuntimeError("nsepython is not installed.")

    clean_symbol = symbol.strip().upper()
    logger.info("Fetching live NSE option chain for symbol=%s", clean_symbol)
    payload: dict[str, Any] = nse_optionchain_scrapper(clean_symbol)
    if not isinstance(payload, dict) or "records" not in payload:
        raise RuntimeError(f"Invalid option chain payload received for {clean_symbol}.")
    return payload


def normalize_option_chain(payload: dict[str, Any]) -> pd.DataFrame:
    """Normalize raw NSE option chain JSON payload into a flat pandas DataFrame."""
    records = payload.get("records", {})
    underlying_value = records.get("underlyingValue")
    rows: list[dict[str, Any]] = []

    for entry in records.get("data", []):
        strike = entry.get("strikePrice")
        expiry = entry.get("expiryDate")
        for opt_type in ("CE", "PE"):
            leg = entry.get(opt_type)
            if not leg:
                continue
            rows.append(
                {
                    "strikePrice": strike,
                    "expiryDate": expiry,
                    "optionType": opt_type,
                    "underlyingValue": leg.get("underlyingValue", underlying_value),
                    "lastPrice": leg.get("lastPrice", 0.0),
                    "impliedVolatility": leg.get("impliedVolatility", 0.0),
                    "openInterest": leg.get("openInterest", 0),
                    "totalTradedVolume": leg.get("totalTradedVolume", 0),
                }
            )

    return pd.DataFrame(rows)


def _extract_live_contracts(
    payload: dict[str, Any],
    strike_window: float,
    fallback_spot: float,
) -> tuple[float, list[dict[str, Any]]]:
    """Extract spot price and +/- strike_window contracts for the nearest expiry."""
    records = payload.get("records")
    if not isinstance(records, dict):
        raise ValueError("Missing 'records' dictionary in NSE payload.")

    raw_spot = records.get("underlyingValue")
    spot = float(raw_spot) if raw_spot is not None and float(raw_spot) > 0.0 else fallback_spot

    expiry_dates = records.get("expiryDates") or []
    nearest_expiry = expiry_dates[0] if expiry_dates else None

    seen_keys: set[tuple[float, OptionType]] = set()
    contracts: list[dict[str, Any]] = []

    for entry in records.get("data", []):
        if nearest_expiry is not None and entry.get("expiryDate") != nearest_expiry:
            continue
        raw_strike = entry.get("strikePrice")
        if raw_strike is None:
            continue
        strike = float(raw_strike)
        if strike <= 0.0 or abs(strike - spot) > strike_window:
            continue

        for opt_type in ("CE", "PE"):
            leg = entry.get(opt_type)
            if not isinstance(leg, dict):
                continue
            key: tuple[float, OptionType] = (strike, opt_type)
            if key in seen_keys:
                continue
            seen_keys.add(key)

            contracts.append(
                {
                    "strike_price": strike,
                    "option_type": opt_type,
                    "ltp": float(leg.get("lastPrice") or 0.0),
                    "open_interest": int(leg.get("openInterest") or 0),
                    "raw_iv": float(leg.get("impliedVolatility") or 0.0),
                }
            )

    if not contracts:
        raise ValueError("No option contracts found within strike window from live NSE payload.")

    return round(spot, 2), contracts


def _generate_calibrated_skew_chain(
    days_to_expiry: float,
    spot: float,
    realized_vol: float,
    strike_step: int,
    strike_window: float,
    lot_size: int,
) -> tuple[float, list[dict[str, Any]]]:
    """Generate a calibrated volatility-skew option chain centered around ``spot``.

    Uses NSE index strike intervals (``50`` for NIFTY within ``+/- 800`` pts; ``100`` for
    BANKNIFTY within ``+/- 1500`` pts), anchors ATM volatility to ``realized_vol``, and
    places institutional Call resistance and Put support OI walls around ``spot``.
    """
    time_to_expiry = max(float(days_to_expiry), 0.0) / 365.0
    first_strike = int(math.ceil((spot - strike_window) / strike_step)) * strike_step
    last_strike = int(math.floor((spot + strike_window) / strike_step)) * strike_step

    atm_vol = min(max(float(realized_vol), 0.08), 0.80)
    skew_slope = 1.10
    smile_curvature = 8.0

    # Institutional round-number OI centers dynamically anchored above/below live spot
    round_anchor = strike_step * 10  # 500 for NIFTY, 1000 for BANKNIFTY
    call_center = float(int(round((spot + strike_step * 6) / round_anchor)) * round_anchor)
    if call_center <= spot:
        call_center += float(strike_step * 5)
    put_center = float(int(round((spot - strike_step * 4) / round_anchor)) * round_anchor)
    if put_center >= spot:
        put_center -= float(strike_step * 5)

    oi_dispersion = float(strike_step * 5)  # 250 pts for NIFTY, 500 pts for BANKNIFTY

    contracts: list[dict[str, Any]] = []
    for strike_int in range(first_strike, last_strike + 1, strike_step):
        strike = float(strike_int)
        moneyness = (strike - spot) / spot
        skew_iv = min(
            max(atm_vol - skew_slope * moneyness + smile_curvature * (moneyness**2), 0.06),
            1.20,
        )

        call_dist = (strike - call_center) / oi_dispersion
        put_dist = (strike - put_center) / oi_dispersion
        round_bonus = (
            1.35
            if strike_int % round_anchor == 0
            else (1.15 if strike_int % (strike_step * 2) == 0 else 1.0)
        )

        call_oi = int(round(95_000 * math.exp(-0.5 * call_dist * call_dist) * round_bonus)) * lot_size
        put_oi = int(round(108_000 * math.exp(-0.5 * put_dist * put_dist) * round_bonus)) * lot_size

        for opt_type, oi in (("CE", call_oi), ("PE", put_oi)):
            opt_lit: OptionType = "CE" if opt_type == "CE" else "PE"
            theo_price = black_scholes_price(
                S=spot,
                K=strike,
                T=time_to_expiry,
                r=DEFAULT_RISK_FREE_RATE,
                sigma=skew_iv,
                option_type=opt_lit,
            )
            ltp = max(theo_price, 0.05) if time_to_expiry > 0.0 else theo_price
            contracts.append(
                {
                    "strike_price": strike,
                    "option_type": opt_lit,
                    "ltp": round(ltp, 2),
                    "open_interest": max(oi, lot_size),
                    "raw_iv": skew_iv * 100.0,
                }
            )

    return round(spot, 2), contracts


def ingest_nse_option_chain(
    symbol: str = "NIFTY",
    days_to_expiry: int | float = 7,
    db: Session | None = None,
) -> dict[str, Any]:
    """Fetch live ``yfinance`` spot/vol + NSE chain (or calibrated skew chain) and persist to SQL.

    1. Fetches real ``spot_price`` and 30-day ``realized_vol`` via ``fetch_yfinance_market_context``.
    2. Attempts live NSE option chain scraping via ``nsepython``; if unavailable or off-market,
       generates a calibrated volatility-skew chain centered around the ``yfinance`` ``spot_price``
       (``50``-pt strikes within ``+/- 800`` for NIFTY; ``100``-pt strikes within ``+/- 1500`` for BANKNIFTY).
    3. Enriches every contract with BSM implied volatility and analytical Greeks and stores to SQL.
    """
    if days_to_expiry < 0:
        raise ValueError(f"days_to_expiry cannot be negative, got {days_to_expiry}.")

    clean_symbol = symbol.strip().upper()
    if not clean_symbol:
        raise ValueError("symbol must be a non-empty string.")

    market_ctx = fetch_yfinance_market_context(clean_symbol)
    yf_spot = float(market_ctx["spot_price"])
    realized_vol = float(market_ctx["realized_vol"])
    strike_step, strike_window, lot_size = _get_chain_spec(clean_symbol)

    time_to_expiry = float(days_to_expiry) / 365.0

    try:
        payload = fetch_option_chain(clean_symbol)
        spot, raw_contracts = _extract_live_contracts(
            payload,
            strike_window=strike_window,
            fallback_spot=yf_spot,
        )
        source_label = "NSE LIVE + YFINANCE"
    except Exception as exc:
        logger.warning(
            "Live NSE option chain unavailable for %s (%s); building calibrated skew chain around spot=%.2f (vol=%.4f).",
            clean_symbol,
            exc,
            yf_spot,
            realized_vol,
        )
        spot, raw_contracts = _generate_calibrated_skew_chain(
            days_to_expiry=float(days_to_expiry),
            spot=yf_spot,
            realized_vol=realized_vol,
            strike_step=strike_step,
            strike_window=strike_window,
            lot_size=lot_size,
        )
        source_label = "YFINANCE SPOT + SKEW"

    batch_timestamp = datetime.now(timezone.utc)
    snapshots: list[OptionChainSnapshot] = []

    for contract in raw_contracts:
        strike = float(contract["strike_price"])
        opt_type: OptionType = contract["option_type"]
        ltp = float(contract["ltp"])
        oi = int(contract["open_interest"])
        raw_iv_pct = float(contract.get("raw_iv", 0.0))

        solved_iv = implied_volatility(
            market_price=ltp,
            S=spot,
            K=strike,
            T=time_to_expiry,
            r=DEFAULT_RISK_FREE_RATE,
            option_type=opt_type,
        )
        if solved_iv <= 0.0 and raw_iv_pct > 0.0:
            solved_iv = raw_iv_pct / 100.0 if raw_iv_pct > 1.0 else raw_iv_pct
        if solved_iv <= 0.0:
            solved_iv = realized_vol

        greeks = calculate_greeks(
            S=spot,
            K=strike,
            T=time_to_expiry,
            r=DEFAULT_RISK_FREE_RATE,
            sigma=solved_iv,
            option_type=opt_type,
        )

        snapshots.append(
            OptionChainSnapshot(
                symbol=clean_symbol,
                spot_price=spot,
                strike_price=strike,
                option_type=opt_type,
                ltp=ltp,
                open_interest=oi,
                implied_volatility=solved_iv,
                delta=greeks["delta"],
                gamma=greeks["gamma"],
                realized_vol=round(realized_vol, 4),
                data_source=source_label,
                captured_at=batch_timestamp,
            )
        )

    owns_session = db is None
    if owns_session:
        init_db()
        session = SessionLocal()
    else:
        session = db
    assert session is not None

    try:
        session.add_all(snapshots)
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        if owns_session:
            session.close()

    return {
        "symbol": clean_symbol,
        "rows_inserted": len(snapshots),
        "contracts_ingested": len(snapshots),
        "spot_price": round(float(spot), 2),
        "realized_vol": round(realized_vol, 4),
        "data_source": source_label,
        "source": source_label,
        "days_to_expiry": float(days_to_expiry),
        "captured_at": batch_timestamp.isoformat(),
    }
