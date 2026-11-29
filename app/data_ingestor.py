"""Official NSE Option Chain ETL pipeline via curl_cffi with yfinance/skew offline fallback."""

from __future__ import annotations

import logging
import math
from datetime import date, datetime, timedelta, timezone
from typing import Any

import numpy as np
import pandas as pd
import yfinance as yf
from curl_cffi import requests as cffi_requests
from sqlalchemy.orm import Session

from app.database import OptionChainSnapshot, SessionLocal, compute_spot_bracket, init_db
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

IST = timezone(timedelta(hours=5, minutes=30))

NSE_BASE_URL = "https://www.nseindia.com/option-chain"
NSE_ALL_INDICES_URL = "https://www.nseindia.com/api/allIndices"
NSE_OPTION_CHAIN_INDICES_URL = "https://www.nseindia.com/api/option-chain-indices"
NSE_CONTRACT_INFO_URL = "https://www.nseindia.com/api/option-chain-contract-info"
NSE_OPTION_CHAIN_V3_URL = "https://www.nseindia.com/api/option-chain-v3"

NSE_INDEX_NAME_MAP: dict[str, str] = {
    "NIFTY": "NIFTY 50",
    "BANKNIFTY": "NIFTY BANK",
}

NSE_BROWSER_HEADERS: dict[str, str] = {
    "Accept": "application/json",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.nseindia.com/option-chain",
}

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


def _parse_nse_expiry_days(expiry_str: str, reference_date: date | None = None) -> int:
    """Calculate calendar days to expiry from an NSE expiry date string (minimum 1 day)."""
    today = reference_date or datetime.now(IST).date()
    cleaned = expiry_str.strip()
    for fmt in ("%d-%b-%Y", "%d-%m-%Y", "%Y-%m-%d"):
        try:
            exp_date = datetime.strptime(cleaned, fmt).date()
            return max((exp_date - today).days, 1)
        except ValueError:
            continue
    return 7


def fetch_live_nse_option_chain(symbol: str = "NIFTY") -> dict[str, Any]:
    """Fetch official live NSE option chain for the nearest active expiry via ``curl_cffi``.

    1. Acquires genuine NSE Akamai session cookies via ``GET https://www.nseindia.com/option-chain``.
    2. Requests ``https://www.nseindia.com/api/option-chain-indices?symbol={symbol}`` (and
       seamlessly supports NSE's v3 contract-info + ``option-chain-v3`` JSON endpoint if NSE's
       legacy path returns 404/empty).
    3. Filters strictly to ``nearest_expiry = expiryDates[0]`` so Total Put/Call OI and PCR
       match NSE India and Groww's active expiry view.
    4. Enriches every contract with IV (``impliedVolatility / 100`` or BSM ``implied_volatility``)
       and analytical ``delta`` / ``gamma`` via ``calculate_greeks``.
    """
    clean_symbol = symbol.strip().upper()
    if not clean_symbol:
        raise ValueError("symbol must be a non-empty string.")

    with cffi_requests.Session(impersonate="chrome") as http:
        cookie_resp = http.get(NSE_BASE_URL, headers=NSE_BROWSER_HEADERS, timeout=10)
        cookie_resp.raise_for_status()

        api_resp = http.get(
            f"{NSE_OPTION_CHAIN_INDICES_URL}?symbol={clean_symbol}",
            headers=NSE_BROWSER_HEADERS,
            timeout=10,
        )

        data: dict[str, Any] | None = None
        nearest_expiry: str | None = None

        if api_resp.status_code == 200:
            try:
                candidate = api_resp.json()
                if (
                    isinstance(candidate, dict)
                    and isinstance(candidate.get("records"), dict)
                    and candidate["records"].get("data")
                ):
                    data = candidate
            except Exception:
                data = None

        if data is None:
            info_resp = http.get(
                f"{NSE_CONTRACT_INFO_URL}?symbol={clean_symbol}",
                headers=NSE_BROWSER_HEADERS,
                timeout=10,
            )
            info_resp.raise_for_status()
            info_json = info_resp.json()
            expiry_dates = info_json.get("expiryDates") or []
            if not expiry_dates:
                raise RuntimeError(f"No expiryDates returned by NSE for {clean_symbol}.")
            nearest_expiry = str(expiry_dates[0])

            v3_resp = http.get(
                f"{NSE_OPTION_CHAIN_V3_URL}?type=Indices&symbol={clean_symbol}&expiry={nearest_expiry}",
                headers=NSE_BROWSER_HEADERS,
                timeout=10,
            )
            v3_resp.raise_for_status()
            data = v3_resp.json()

    if not isinstance(data, dict) or "records" not in data:
        raise RuntimeError(f"Malformed NSE option chain payload for {clean_symbol}.")

    records = data["records"]
    raw_spot = records.get("underlyingValue")
    if raw_spot is None or float(raw_spot) <= 0.0:
        raise ValueError(f"Invalid underlyingValue in NSE payload: {raw_spot}")
    spot_price = round(float(raw_spot), 2)

    if nearest_expiry is None:
        exp_list = records.get("expiryDates") or []
        if not exp_list:
            raise ValueError(f"Missing expiryDates in NSE payload for {clean_symbol}.")
        nearest_expiry = str(exp_list[0])

    dte_days = _parse_nse_expiry_days(nearest_expiry)
    time_to_expiry = float(dte_days) / 365.0

    contracts: list[dict[str, Any]] = []
    seen_keys: set[tuple[float, OptionType]] = set()
    atm_ivs: list[float] = []

    for item in records.get("data", []):
        item_expiry = item.get("expiryDate") or item.get("expiryDates")
        if item_expiry != nearest_expiry:
            continue

        raw_strike = item.get("strikePrice")
        if raw_strike is None or float(raw_strike) <= 0.0:
            continue
        strike = float(raw_strike)

        for opt_key in ("CE", "PE"):
            leg = item.get(opt_key)
            if not isinstance(leg, dict):
                continue
            opt_type: OptionType = "CE" if opt_key == "CE" else "PE"
            dedup_key = (strike, opt_type)
            if dedup_key in seen_keys:
                continue
            seen_keys.add(dedup_key)

            oi = int(round(float(leg.get("openInterest") or 0)))
            ltp = float(leg.get("lastPrice") or 0.0)
            nse_iv_raw = float(leg.get("impliedVolatility") or 0.0)
            iv = nse_iv_raw / 100.0 if nse_iv_raw > 0.0 else 0.0

            if iv <= 0.0 and ltp > 0.0:
                iv = implied_volatility(
                    market_price=ltp,
                    S=spot_price,
                    K=strike,
                    T=time_to_expiry,
                    r=DEFAULT_RISK_FREE_RATE,
                    option_type=opt_type,
                )

            greeks = calculate_greeks(
                S=spot_price,
                K=strike,
                T=time_to_expiry,
                r=DEFAULT_RISK_FREE_RATE,
                sigma=iv if iv > 0.0 else 0.145,
                option_type=opt_type,
            )

            if iv > 0.0 and abs(strike - spot_price) <= (150.0 if clean_symbol == "NIFTY" else 300.0):
                atm_ivs.append(iv)

            contracts.append(
                {
                    "strike_price": strike,
                    "option_type": opt_type,
                    "ltp": ltp,
                    "open_interest": oi,
                    "implied_volatility": round(iv, 6),
                    "delta": greeks["delta"],
                    "gamma": greeks["gamma"],
                }
            )

    if not contracts:
        raise RuntimeError(f"Zero option contracts extracted for {clean_symbol} expiry {nearest_expiry}.")

    atm_vol = round(float(sum(atm_ivs) / len(atm_ivs)), 4) if atm_ivs else 0.145

    return {
        "symbol": clean_symbol,
        "spot_price": spot_price,
        "expiry_date": nearest_expiry,
        "days_to_expiry": dte_days,
        "realized_vol": atm_vol,
        "contracts": contracts,
    }


def fetch_live_spot_tick(symbol: str = "NIFTY") -> dict[str, Any]:
    """Fetch fast live underlying spot tick and ATM/bracket strikes without a DB rebuild.

    Queries NSE's lightweight ``/api/allIndices`` endpoint via ``curl_cffi`` first, and
    falls back cleanly to ``fetch_yfinance_market_context`` if NSE is unreachable.
    """
    clean_symbol = symbol.strip().upper()
    if not clean_symbol:
        raise ValueError("symbol must be a non-empty string.")

    target_index_name = NSE_INDEX_NAME_MAP.get(clean_symbol, clean_symbol)
    spot_price: float | None = None
    data_source = "NSE OFFICIAL LIVE"

    try:
        with cffi_requests.Session(impersonate="chrome") as http:
            http.get(NSE_BASE_URL, headers=NSE_BROWSER_HEADERS, timeout=6)
            resp = http.get(NSE_ALL_INDICES_URL, headers=NSE_BROWSER_HEADERS, timeout=6)
            resp.raise_for_status()
            payload = resp.json()
            for item in payload.get("data", []):
                if item.get("index") == target_index_name and float(item.get("last") or 0.0) > 0.0:
                    spot_price = round(float(item["last"]), 2)
                    break
    except Exception as exc:
        logger.debug("NSE allIndices tick lookup fell back for %s: %s", clean_symbol, exc)

    if spot_price is None:
        ctx = fetch_yfinance_market_context(clean_symbol)
        spot_price = float(ctx["spot_price"])
        data_source = "YFINANCE LIVE" if ctx.get("yfinance_live") else "OFFLINE SKEW FALLBACK"

    atm_strike, lower_strike, upper_strike = compute_spot_bracket(spot_price, clean_symbol)
    return {
        "symbol": clean_symbol,
        "spot_price": round(spot_price, 2),
        "atm_strike": atm_strike,
        "lower_strike": lower_strike,
        "upper_strike": upper_strike,
        "data_source": data_source,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


def fetch_yfinance_market_context(symbol: str = "NIFTY") -> dict[str, Any]:
    """Fetch latest underlying spot price and 30-day annualized realized volatility via ``yfinance``."""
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
    """Legacy wrapper for raw NSE option chain retrieval."""
    if nse_optionchain_scrapper is None:
        raise RuntimeError("nsepython is not installed.")
    clean_symbol = symbol.strip().upper()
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
        expiry = entry.get("expiryDate") or entry.get("expiryDates")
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


def _generate_calibrated_skew_chain(
    days_to_expiry: float,
    spot: float,
    realized_vol: float,
    strike_step: int,
    strike_window: float,
    lot_size: int,
) -> list[dict[str, Any]]:
    """Generate an offline fallback volatility-skew option chain centered around ``spot``."""
    time_to_expiry = max(float(days_to_expiry), 1.0) / 365.0
    first_strike = int(math.ceil((spot - strike_window) / strike_step)) * strike_step
    last_strike = int(math.floor((spot + strike_window) / strike_step)) * strike_step

    atm_vol = min(max(float(realized_vol), 0.08), 0.80)
    skew_slope = 1.10
    smile_curvature = 8.0

    round_anchor = strike_step * 10
    call_center = float(int(round((spot + strike_step * 6) / round_anchor)) * round_anchor)
    if call_center <= spot:
        call_center += float(strike_step * 5)
    put_center = float(int(round((spot - strike_step * 4) / round_anchor)) * round_anchor)
    if put_center >= spot:
        put_center -= float(strike_step * 5)

    oi_dispersion = float(strike_step * 5)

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

        call_oi = int(round(95_000 * math.exp(-0.5 * call_dist * call_dist) * round_bonus))
        put_oi = int(round(108_000 * math.exp(-0.5 * put_dist * put_dist) * round_bonus))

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
            ltp = round(max(theo_price, 0.05), 2)
            greeks = calculate_greeks(
                S=spot,
                K=strike,
                T=time_to_expiry,
                r=DEFAULT_RISK_FREE_RATE,
                sigma=skew_iv,
                option_type=opt_lit,
            )
            contracts.append(
                {
                    "strike_price": strike,
                    "option_type": opt_lit,
                    "ltp": ltp,
                    "open_interest": max(oi, lot_size),
                    "implied_volatility": round(skew_iv, 6),
                    "delta": greeks["delta"],
                    "gamma": greeks["gamma"],
                }
            )

    return contracts


def ingest_nse_option_chain(
    symbol: str = "NIFTY",
    days_to_expiry: int | float | None = None,
    db: Session | None = None,
) -> dict[str, Any]:
    """Ingest official live NSE option chain for the nearest active expiry into SQL.

    Calls ``fetch_live_nse_option_chain(symbol)`` first (``data_source = "NSE OFFICIAL LIVE"``),
    dynamically computing ``days_to_expiry`` from ``nearest_expiry`` vs today's IST date
    (``max(days, 1)``). Falls back to ``fetch_yfinance_market_context`` + synthetic skew
    (``data_source = "OFFLINE SKEW FALLBACK"``) only if NSE is unreachable.
    """
    if days_to_expiry is not None and days_to_expiry < 0:
        raise ValueError(f"days_to_expiry cannot be negative, got {days_to_expiry}.")

    clean_symbol = symbol.strip().upper()
    if not clean_symbol:
        raise ValueError("symbol must be a non-empty string.")

    try:
        live_chain = fetch_live_nse_option_chain(clean_symbol)
        spot_price = float(live_chain["spot_price"])
        nearest_expiry = str(live_chain["expiry_date"])
        eff_dte = (
            max(float(days_to_expiry), 1.0)
            if days_to_expiry is not None
            else float(live_chain["days_to_expiry"])
        )
        realized_vol = float(live_chain["realized_vol"])
        enriched_contracts = live_chain["contracts"]
        data_source = "NSE OFFICIAL LIVE"
    except Exception as exc:
        logger.warning(
            "Official NSE option chain unreachable for %s (%s); using OFFLINE SKEW FALLBACK.",
            clean_symbol,
            exc,
        )
        market_ctx = fetch_yfinance_market_context(clean_symbol)
        spot_price = float(market_ctx["spot_price"])
        realized_vol = float(market_ctx["realized_vol"])
        eff_dte = max(float(days_to_expiry), 1.0) if days_to_expiry is not None else 7.0
        nearest_expiry = (
            datetime.now(IST).date() + timedelta(days=int(round(eff_dte)))
        ).strftime("%d-%b-%Y")
        strike_step, strike_window, lot_size = _get_chain_spec(clean_symbol)
        enriched_contracts = _generate_calibrated_skew_chain(
            days_to_expiry=eff_dte,
            spot=spot_price,
            realized_vol=realized_vol,
            strike_step=strike_step,
            strike_window=strike_window,
            lot_size=lot_size,
        )
        data_source = "OFFLINE SKEW FALLBACK"

    batch_timestamp = datetime.now(timezone.utc)
    snapshots: list[OptionChainSnapshot] = [
        OptionChainSnapshot(
            symbol=clean_symbol,
            expiry_date=nearest_expiry,
            spot_price=spot_price,
            strike_price=float(c["strike_price"]),
            option_type=c["option_type"],
            ltp=float(c["ltp"]),
            open_interest=int(c["open_interest"]),
            implied_volatility=float(c["implied_volatility"]),
            delta=float(c["delta"]),
            gamma=float(c["gamma"]),
            realized_vol=round(realized_vol, 4),
            data_source=data_source,
            captured_at=batch_timestamp,
        )
        for c in enriched_contracts
    ]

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

    atm_strike, lower_strike, upper_strike = compute_spot_bracket(
        spot_price=spot_price,
        symbol=clean_symbol,
        strike_list=[float(c["strike_price"]) for c in enriched_contracts],
    )

    return {
        "symbol": clean_symbol,
        "rows_inserted": len(snapshots),
        "contracts_ingested": len(snapshots),
        "spot_price": round(spot_price, 2),
        "atm_strike": atm_strike,
        "lower_strike": lower_strike,
        "upper_strike": upper_strike,
        "expiry_date": nearest_expiry,
        "days_to_expiry": eff_dte,
        "realized_vol": round(realized_vol, 4),
        "data_source": data_source,
        "source": data_source,
        "captured_at": batch_timestamp.isoformat(),
    }
