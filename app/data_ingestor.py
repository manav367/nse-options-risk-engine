"""NSE option chain ETL pipeline with BSM Greeks enrichment and calibrated skew fallback."""

from __future__ import annotations

import logging
import math
from datetime import datetime, timezone
from typing import Any

import pandas as pd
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

STRIKE_WINDOW_POINTS: float = 800.0
FALLBACK_SPOT_PRICE: float = 24200.0
FALLBACK_STRIKE_STEP: int = 50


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
    strike_window: float = STRIKE_WINDOW_POINTS,
) -> tuple[float, list[dict[str, Any]]]:
    """Extract spot price and +/- strike_window contracts for the nearest expiry."""
    records = payload.get("records")
    if not isinstance(records, dict):
        raise ValueError("Missing 'records' dictionary in NSE payload.")

    raw_spot = records.get("underlyingValue")
    if raw_spot is None or float(raw_spot) <= 0.0:
        raise ValueError(f"Invalid underlying spot value: {raw_spot}")
    spot = float(raw_spot)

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

    return spot, contracts


def _generate_calibrated_skew_chain(
    days_to_expiry: float,
    spot: float = FALLBACK_SPOT_PRICE,
    strike_window: float = STRIKE_WINDOW_POINTS,
    strike_step: int = FALLBACK_STRIKE_STEP,
) -> tuple[float, list[dict[str, Any]]]:
    """Generate a calibrated equity-index volatility-skew option chain around ``24200.0``.

    Models negative downside put skew and convex wing curvature typical of NSE NIFTY
    index options, alongside realistic Open Interest concentrations at key round-number
    support (``24000 PE``) and resistance (``24500 CE``) strikes.
    """
    time_to_expiry = max(float(days_to_expiry), 0.0) / 365.0
    min_strike = int(round(spot - strike_window))
    max_strike = int(round(spot + strike_window))

    atm_vol = 0.145
    skew_slope = 1.10
    smile_curvature = 8.0

    contracts: list[dict[str, Any]] = []
    for strike_int in range(min_strike, max_strike + 1, strike_step):
        strike = float(strike_int)
        moneyness = (strike - spot) / spot
        skew_iv = min(
            max(atm_vol - skew_slope * moneyness + smile_curvature * (moneyness**2), 0.08),
            0.50,
        )

        # Bell-shaped OI profile centered near 24500 for Calls (resistance) and 24000 for Puts (support)
        call_dist = (strike - 24500.0) / 250.0
        put_dist = (strike - 24000.0) / 250.0
        round_bonus = 1.35 if strike_int % 500 == 0 else (1.15 if strike_int % 100 == 0 else 1.0)

        call_oi = int(round(95_000 * math.exp(-0.5 * call_dist * call_dist) * round_bonus)) * 65
        put_oi = int(round(108_000 * math.exp(-0.5 * put_dist * put_dist) * round_bonus)) * 65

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
                    "open_interest": max(oi, 65),
                    "raw_iv": skew_iv * 100.0,
                }
            )

    return spot, contracts


def ingest_nse_option_chain(
    symbol: str = "NIFTY",
    days_to_expiry: int | float = 7,
    db: Session | None = None,
) -> dict[str, Any]:
    """Fetch/fallback NSE option chain, enrich with IV & Greeks, and persist to SQL.

    Attempts live ingestion via ``nsepython.nse_optionchain_scrapper`` filtered to
    strikes within ``+/- 800`` points of spot. Automatically falls back to a calibrated
    volatility-skew option chain centered at ``24200.0`` if NSE blocks, rate-limits,
    or fails offline/in CI.

    Args:
        symbol: NSE index symbol (default ``"NIFTY"``).
        days_to_expiry: Calendar days to expiry used for BSM IV and Greeks enrichment.
        db: Optional SQLAlchemy ``Session``. Creates and commits a standalone session if omitted.

    Returns:
        JSON-serializable ingestion summary dictionary.
    """
    if days_to_expiry < 0:
        raise ValueError(f"days_to_expiry cannot be negative, got {days_to_expiry}.")

    clean_symbol = symbol.strip().upper()
    if not clean_symbol:
        raise ValueError("symbol must be a non-empty string.")

    time_to_expiry = float(days_to_expiry) / 365.0

    try:
        payload = fetch_option_chain(clean_symbol)
        spot, raw_contracts = _extract_live_contracts(payload, strike_window=STRIKE_WINDOW_POINTS)
        source = "nse_live"
    except Exception as exc:
        logger.warning(
            "Live NSE fetch failed for %s (%s); generating calibrated volatility-skew fallback chain.",
            clean_symbol,
            exc,
        )
        spot, raw_contracts = _generate_calibrated_skew_chain(
            days_to_expiry=float(days_to_expiry),
            spot=FALLBACK_SPOT_PRICE,
            strike_window=STRIKE_WINDOW_POINTS,
        )
        source = "fallback_calibrated_skew"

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
        "source": source,
        "spot_price": float(spot),
        "days_to_expiry": float(days_to_expiry),
        "contracts_ingested": len(snapshots),
        "captured_at": batch_timestamp.isoformat(),
    }
