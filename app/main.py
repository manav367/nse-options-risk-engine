"""FastAPI entrypoint and Dual-Loop Low-Latency Streaming for the 6-Index F&O Risk Engine."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
import logging
import math
import os
import time
from typing import Any, Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, model_validator
from sqlalchemy.orm import Session

from app import __version__
from app.data_ingestor import (
    CANDLE_INTERVAL_SECONDS_MAP,
    _load_bundled_fallback_candles,
    _synthesize_fallback_candles,
    fetch_fast_spot,
    fetch_intraday_candles,
    fetch_live_spot_tick,
    fetch_yfinance_market_context,
    ingest_nse_option_chain,
    market_stream_manager,
)
from app.database import (
    IST_ZONE,
    get_db,
    get_pcr_and_max_oi_analytics,
    init_db,
    is_analytics_snapshot_stale,
    is_market_open_ist,
    purge_all_snapshots,
)
from app.index_config import INDEX_CONFIGS, SUPPORTED_INDEX_SYMBOLS, get_index_metadata_payload
from app.quant_math import (
    OptionType,
    calculate_black76_greeks,
    implied_volatility,
    solve_black76_iv,
    solve_bsm_iv,
)
from app.reconciliation import run_option_chain_audit
from app.risk_engine import (
    DEFAULT_ANNUAL_VOL,
    DEFAULT_CONFIDENCE_LEVEL,
    DEFAULT_DIVIDEND_YIELD,
    RBI_REPO_RATE,
    OptionPosition,
    PortfolioRiskSummary,
    calculate_black_scholes,
    calculate_merton_bsm,
    calculate_strategy_payoff_and_risk,
    evaluate_portfolio_risk,
)

logger = logging.getLogger(__name__)

# Dual real-time NSE/BSE official loops per active symbol:
# - 1.0s official index spot loop (/api/allIndices / BSE MktCapBoard)
# - 2.0s official option chain loop (NSE option-chain-v3 / BSE live option chain)
_active_ws_clients: dict[str, int] = {sym: 0 for sym in SUPPORTED_INDEX_SYMBOLS}
_active_ws_expiries: dict[str, dict[str, int]] = {sym: {} for sym in SUPPORTED_INDEX_SYMBOLS}
_chain_loop_tasks: dict[str, asyncio.Task[None]] = {}
_spot_loop_tasks: dict[str, asyncio.Task[None]] = {}
_warmup_task: asyncio.Task[None] | None = None


async def _fast_spot_loop(symbol: str) -> None:
    """1.0-second official NSE / BSE live index spot ticker loop preserving authentic option chain LTPs."""
    target_cadence_sec = 1.0
    try:
        while _active_ws_clients.get(symbol, 0) > 0:
            try:
                if not is_market_open_ist():
                    await asyncio.sleep(5.0)
                    continue
                t0 = time.monotonic()
                await asyncio.to_thread(
                    market_stream_manager.refresh_official_spot_only_sync,
                    symbol,
                )
                elapsed = time.monotonic() - t0
                await asyncio.sleep(max(0.15, target_cadence_sec - elapsed))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug("1s official spot sync note for %s: %s", symbol, exc)
                await asyncio.sleep(1.5)
    except asyncio.CancelledError:
        return


async def _option_chain_loop(symbol: str) -> None:
    """2.0-second official NSE option-chain-v3 / BSE live option chain sync per active symbol."""
    target_cadence_sec = 2.0
    try:
        while _active_ws_clients.get(symbol, 0) > 0:
            try:
                if not is_market_open_ist():
                    await asyncio.sleep(5.0)
                    continue
                t0 = time.monotonic()
                exp_map = dict(_active_ws_expiries.get(symbol) or {})
                target_expiries = [exp_k for exp_k, cnt in exp_map.items() if cnt > 0] or [""]
                had_error = False
                for exp_k in target_expiries:
                    if _active_ws_clients.get(symbol, 0) <= 0:
                        break
                    try:
                        await asyncio.to_thread(
                            market_stream_manager.refresh_live_chain_state_sync,
                            symbol,
                            exp_k or None,
                        )
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        had_error = True
                        logger.warning(
                            "Official NSE/BSE option chain sync error for %s (%s) (recovering): %s",
                            symbol,
                            exp_k or "nearest",
                            exc,
                        )
                elapsed = time.monotonic() - t0
                if had_error:
                    await asyncio.sleep(3.0)
                else:
                    await asyncio.sleep(max(0.25, target_cadence_sec - elapsed))
            except asyncio.CancelledError:
                raise
            except Exception as outer_exc:
                logger.warning("Official option chain outer loop error for %s: %s", symbol, outer_exc)
                await asyncio.sleep(2.5)
    except asyncio.CancelledError:
        return


def _start_symbol_dual_loops(symbol: str) -> None:
    """Ensure the 1.0s official spot loop and 2.0s official option-chain loop are running for ``symbol``."""
    if os.getenv("PYTEST_CURRENT_TEST"):
        return
    chain_task = _chain_loop_tasks.get(symbol)
    if chain_task is None or chain_task.done():
        _chain_loop_tasks[symbol] = asyncio.create_task(_option_chain_loop(symbol))
    spot_task = _spot_loop_tasks.get(symbol)
    if spot_task is None or spot_task.done():
        _spot_loop_tasks[symbol] = asyncio.create_task(_fast_spot_loop(symbol))


def _stop_symbol_dual_loops_if_idle(symbol: str) -> None:
    """Cancel background sync tasks when the last WebSocket subscriber for ``symbol`` disconnects."""
    if _active_ws_clients.get(symbol, 0) > 0:
        return
    task = _chain_loop_tasks.pop(symbol, None)
    if task is not None and not task.done():
        task.cancel()
    s_task = _spot_loop_tasks.pop(symbol, None)
    if s_task is not None and not s_task.done():
        s_task.cancel()


async def _initial_startup_warmup() -> None:
    """Pre-warm all 6 NSE & BSE indices in memory without blocking SQLite or event loop."""
    for sym in SUPPORTED_INDEX_SYMBOLS:
        try:
            await asyncio.to_thread(market_stream_manager.refresh_live_chain_state_sync, sym, None)
        except Exception:
            try:
                await asyncio.to_thread(market_stream_manager.ingest_and_sync_sync, sym, None)
            except Exception as exc:
                logger.debug("Initial warmup skipped for %s: %s", sym, exc)
        await asyncio.sleep(0.35)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Initialize SQLite schema, purge stale cache, start GrowwFeed, and pre-warm all 6 indices."""
    global _warmup_task
    init_db()
    if not os.getenv("PYTEST_CURRENT_TEST"):
        purge_all_snapshots()
    market_stream_manager.start_groww_feed_if_configured()
    if not os.getenv("PYTEST_CURRENT_TEST"):
        _warmup_task = asyncio.create_task(_initial_startup_warmup())
    try:
        yield
    finally:
        if _warmup_task is not None and not _warmup_task.done():
            _warmup_task.cancel()
        for sym in list(SUPPORTED_INDEX_SYMBOLS):
            _active_ws_clients[sym] = 0
            _stop_symbol_dual_loops_if_idle(sym)
        market_stream_manager.stop_groww_feed()


# Ensure schema exists even if TestClient is instantiated without a lifespan context block
init_db()

app = FastAPI(
    title="nse-options-pricing-engine — Black-76 Options Pricing & Portfolio VaR API",
    description=(
        "Institutional Black-76 forward pricing, Delta-Gamma VaR, automated market-data "
        "invariant validation, and 250ms NSE + BSE + GrowwFeed option chain streaming."
    ),
    version=__version__,
    lifespan=lifespan,
)

def _build_cors_origins() -> list[str]:
    """Build allowed CORS origins from ALLOWED_ORIGINS (Firebase Hosting + local dev)."""
    raw_allowed = os.getenv("ALLOWED_ORIGINS", "").strip()
    raw_legacy = os.getenv("FRONTEND_URL", "").strip()
    raw_env = raw_allowed or raw_legacy or "http://localhost:5173,http://127.0.0.1:5173"
    configured = [u.strip().rstrip("/") for u in raw_env.split(",") if u.strip()]
    if "*" in configured:
        return ["*"]
    defaults = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]
    merged: list[str] = []
    for origin in [*configured, *defaults]:
        if origin and origin not in merged:
            merged.append(origin)
    return merged


_cors_origins = _build_cors_origins()
app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=("*" not in _cors_origins),
    allow_methods=["*"],
    allow_headers=["*"],
)


def _validate_symbol_or_400(symbol: str) -> str:
    """Validate index symbol against INDEX_CONFIGS or raise HTTP 400."""
    clean = symbol.strip().upper()
    if not clean or clean not in INDEX_CONFIGS:
        supported = ", ".join(SUPPORTED_INDEX_SYMBOLS)
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported index symbol '{symbol}'. Supported indices: {supported}.",
        )
    return clean


class HealthResponse(BaseModel):
    """Cloud Run service liveness, market hours status, and IST clock probe."""

    status: str = "ok"
    market_status: str = "CLOSED"
    timestamp_ist: str
    version: str = __version__


class IndexMetadataResponse(BaseModel):
    """2026 contract specification and market-data metadata for a supported Indian F&O index."""

    symbol: str
    exchange: str
    display_name: str
    lot_size: int
    strike_step: int
    chart_window: int
    yf_ticker: str
    fallback_spot: float


class MarketSpotResponse(BaseModel):
    """Live underlying index spot price and 30-day annualized realized volatility."""

    symbol: str
    exchange: str
    display_name: str
    lot_size: int
    strike_step: int
    ticker: str
    spot_price: float
    previous_close: float | None = None
    day_high: float | None = None
    day_low: float | None = None
    realized_vol: float
    yfinance_live: bool


class LiveTickResponse(BaseModel):
    """Fast live spot tick and bracketing strikes for floating Spot Divider rendering."""

    symbol: str
    exchange: str
    display_name: str
    lot_size: int
    strike_step: int
    spot_price: float
    previous_close: float | None = None
    atm_strike: float
    lower_strike: float
    upper_strike: float
    data_source: str
    timestamp: str


class CandleBar(BaseModel):
    """Single OHLCV candlestick bar with integer UTC epoch seconds for Lightweight Charts v5."""

    time: int
    open: float
    high: float
    low: float
    close: float
    volume: float = 0.0


class IntradayCandlesResponse(BaseModel):
    """Intraday or daily OHLCV candlestick series for a supported Indian F&O index."""

    symbol: str
    interval: str
    candles: list[CandleBar] = Field(default_factory=list)


class GreeksPricingRequest(BaseModel):
    """Request payload for single-contract Black-76 pricing, Greeks, and optional IV solving."""

    model_config = ConfigDict(populate_by_name=True)

    spot: float = Field(
        ...,
        gt=0,
        validation_alias=AliasChoices("spot", "S"),
        description="Underlying index spot price",
    )
    synthetic_future: float | None = Field(
        default=None,
        gt=0,
        validation_alias=AliasChoices("synthetic_future", "F"),
        description="Optional synthetic futures price F = K_atm + C_atm - P_atm (defaults to spot)",
    )
    strike: float = Field(
        ...,
        gt=0,
        validation_alias=AliasChoices("strike", "K"),
        description="Option strike price",
    )
    days_to_expiry: float | None = Field(
        default=None,
        ge=0,
        description="Calendar days to expiry",
    )
    time_to_expiry: float | None = Field(
        default=None,
        ge=0,
        validation_alias=AliasChoices("time_to_expiry", "T"),
        description="Time to expiry in years (alternative to days_to_expiry)",
    )
    risk_free_rate: float = Field(
        default=RBI_REPO_RATE,
        validation_alias=AliasChoices("risk_free_rate", "r"),
        description="Annualized risk-free interest rate (RBI repo benchmark = 0.055)",
    )
    dividend_yield: float | None = Field(
        default=None,
        ge=0.0,
        validation_alias=AliasChoices("dividend_yield", "q"),
        description="Continuous annualized index dividend yield q for Merton BSM (default 0.012)",
    )
    pricing_model: Literal["black_scholes", "merton_bsm", "bsm", "black76"] | None = Field(
        default=None,
        description="'black_scholes' (Standard q=0), 'merton_bsm'/'bsm' (Merton continuous dividend q), or 'black76'",
    )
    volatility: float | None = Field(
        default=None,
        ge=0,
        validation_alias=AliasChoices("volatility", "sigma", "iv"),
        description="Annualized volatility as a decimal (e.g. 0.145)",
    )
    market_price: float | None = Field(
        default=None,
        ge=0,
        description="Optional market premium to solve implied volatility",
    )
    option_type: OptionType = Field(
        default="CE",
        description="'CE' for Call or 'PE' for Put",
    )

    @model_validator(mode="after")
    def _validate_expiry(self) -> GreeksPricingRequest:
        if self.days_to_expiry is None and self.time_to_expiry is None:
            raise ValueError("Provide either 'days_to_expiry' or 'time_to_expiry' ('T').")
        if self.volatility is None and self.market_price is None:
            self.volatility = DEFAULT_ANNUAL_VOL
        return self


class GreeksPricingResponse(BaseModel):
    """Single-contract BSM theoretical price, sensitivities, and implied volatility."""

    price: float
    delta: float
    gamma: float
    theta: float
    vega: float
    rho: float
    implied_volatility: float


class PortfolioLegInput(BaseModel):
    """Single option leg input for portfolio VaR evaluation."""

    strike: float = Field(..., gt=0, description="Option strike price")
    days_to_expiry: float = Field(..., ge=0, description="Calendar days to expiry")
    time_to_expiry: float | None = Field(
        default=None,
        ge=0,
        description="Optional exact time to expiry in years (Asia/Kolkata)",
    )
    expiry_date: str | None = Field(
        default=None,
        description="Optional active expiry date string (e.g. 08-Dec-2026)",
    )
    option_type: OptionType = Field(..., description="'CE' for Call or 'PE' for Put")
    quantity: int | float = Field(
        ...,
        description="Signed unit quantity (+ long, - short; calibrated to INDEX_CONFIGS lot_size)",
    )
    iv: float | None = Field(default=None, ge=0, description="Optional leg implied volatility")


class PortfolioVaRRequest(BaseModel):
    """Request payload for multi-leg portfolio Greeks and 1-day Delta-Normal / Delta-Gamma VaR."""

    spot: float = Field(..., gt=0, description="Current underlying index spot price")
    synthetic_future: float | None = Field(
        default=None,
        gt=0,
        description="Optional synthetic futures price F = K_atm + C_atm - P_atm (defaults to spot)",
    )
    positions: list[PortfolioLegInput] = Field(..., description="Option portfolio legs")
    risk_free_rate: float = Field(default=RBI_REPO_RATE)
    annual_vol: float = Field(default=DEFAULT_ANNUAL_VOL, ge=0)
    confidence_level: float = Field(default=DEFAULT_CONFIDENCE_LEVEL, gt=0, lt=1)


class StrategyLegInput(BaseModel):
    """Single option leg input for unified strategy payoff, live MTM P&L, SEBI margin, & stress matrix."""

    strike: float = Field(..., gt=0, description="Option strike price")
    option_type: OptionType = Field(..., description="'CE' for Call or 'PE' for Put")
    signed_qty: float | None = Field(
        default=None,
        description="Signed unit quantity (+ buy, - sell)",
    )
    quantity: float | None = Field(
        default=None,
        description="Backward-compatible alias for signed_qty",
    )
    entry_price: float | None = Field(
        default=None,
        ge=0,
        description="Executed or simulated entry premium per unit (INR)",
    )
    live_ltp: float | None = Field(
        default=None,
        ge=0,
        description="Current live market LTP per unit (INR)",
    )
    iv: float | None = Field(
        default=None,
        ge=0,
        description="Optional per-strike Black-76 implied volatility (decimal)",
    )
    days_to_expiry: float | None = Field(default=None, ge=0)
    time_to_expiry: float | None = Field(default=None, ge=0)
    expiry_date: str | None = Field(default=None)


class StrategyPayoffRequest(BaseModel):
    """Request payload for unified Black-76 multi-leg payoff, MTM P&L, SEBI margin, VaR, & stress grid."""

    spot: float = Field(..., gt=0, description="Underlying index spot price")
    forward: float | None = Field(
        default=None,
        gt=0,
        description="Synthetic futures price F = K_atm + C_atm - P_atm (defaults to spot)",
    )
    T: float | None = Field(
        default=None,
        ge=0,
        validation_alias=AliasChoices("T", "time_to_expiry"),
        description="Time to expiry in years anchored to 15:30:00 IST on expiry day",
    )
    expiry_date: str | None = Field(default=None)
    is_expiry_day: bool | None = Field(default=None)
    confidence_level: float = Field(default=DEFAULT_CONFIDENCE_LEVEL, gt=0, lt=1)
    daily_vol: float | None = Field(default=None, ge=0)
    annual_vol: float = Field(default=DEFAULT_ANNUAL_VOL, ge=0)
    legs: list[StrategyLegInput] = Field(default_factory=list)


class IngestChainResponse(BaseModel):
    """ETL summary returned after option chain ingestion and SQL persistence."""

    symbol: str
    exchange: str
    display_name: str
    lot_size: int
    strike_step: int
    rows_inserted: int
    contracts_ingested: int
    spot_price: float
    synthetic_future: float = 0.0
    time_to_expiry_years: float = 0.0
    previous_close: float
    spot_change: float
    spot_change_pct: float
    is_positive: bool
    atm_strike: float
    lower_strike: float
    upper_strike: float
    expiry_date: str
    available_expiries: list[str] = Field(default_factory=list)
    realized_vol: float
    data_source: str
    source: str
    days_to_expiry: float
    captured_at: str
    last_updated_ist: str = ""


class StrikeOIBreakdown(BaseModel):
    """Per-strike Call and Put OI, OI change, Volume, LTP, LTP % change, IV, all 4 primary Greeks, and ITM flags."""

    strike: float
    strike_price: float
    call_ltp: float = 0.0
    call_ltp_change: float = 0.0
    call_ltp_chg_pct: float = 0.0
    call_iv: float = 0.0
    call_delta: float = 0.0
    call_gamma: float = 0.0
    call_theta: float = 0.0
    call_vega: float = 0.0
    call_oi: int
    call_oi_change: int = 0
    call_oi_chg_pct: float = 0.0
    call_volume: int = 0
    call_is_itm: bool = False
    put_ltp: float = 0.0
    put_ltp_change: float = 0.0
    put_ltp_chg_pct: float = 0.0
    put_iv: float = 0.0
    put_delta: float = 0.0
    put_gamma: float = 0.0
    put_theta: float = 0.0
    put_vega: float = 0.0
    put_oi: int
    put_oi_change: int = 0
    put_oi_chg_pct: float = 0.0
    put_volume: int = 0
    put_is_itm: bool = False


class ChainAnalyticsResponse(BaseModel):
    """PCR, Max-OI support/resistance, intraday OI change, Buyer Theta & ATM IV, and strike breakdown."""

    symbol: str
    exchange: str
    display_name: str
    lot_size: int
    strike_step: int
    market_status: str = "CLOSED"
    expiry_date: str
    available_expiries: list[str] = Field(default_factory=list)
    spot_price: float
    synthetic_future: float = 0.0
    time_to_expiry_years: float = 0.0
    previous_close: float
    day_high: float | None = None
    day_low: float | None = None
    spot_change: float
    spot_change_pct: float
    is_positive: bool
    atm_strike: float | None = None
    lower_strike: float | None = None
    upper_strike: float | None = None
    max_single_strike_oi: int = 0
    realized_vol: float
    data_source: str
    total_put_oi: int
    total_call_oi: int
    total_put_oi_change: int = 0
    total_call_oi_change: int = 0
    oi_buildup_signal: str = "BALANCED OI FLOW"
    atm_iv: float = 0.0
    atm_call_theta_lot: float = 0.0
    atm_put_theta_lot: float = 0.0
    buyer_regime: str = "MODERATE IV"
    pcr_oi: float
    max_call_oi_strike: float | None
    max_put_oi_strike: float | None
    captured_at: str
    last_updated_ist: str = ""
    strikes_oi: list[StrikeOIBreakdown] = Field(default_factory=list)


@app.get("/", include_in_schema=False)
@app.get("/doc", include_in_schema=False)
def redirect_to_docs() -> RedirectResponse:
    """Redirect root and /doc typo to interactive Swagger UI (/docs)."""
    return RedirectResponse(url="/docs")


@app.get("/favicon.ico", include_in_schema=False)
def favicon() -> Response:
    """Return 204 No Content for browser favicon requests to prevent 404 log noise."""
    return Response(status_code=204)


@app.get("/health", response_model=HealthResponse, tags=["System"])
def health_check() -> HealthResponse:
    """Cloud Run liveness and readiness probe with IST market status."""
    market_status = "OPEN" if is_market_open_ist() else "CLOSED"
    now_ist = datetime.now(IST_ZONE).strftime("%d %b %Y, %I:%M:%S %p IST")
    return HealthResponse(
        status="ok",
        market_status=market_status,
        timestamp_ist=now_ist,
        version=__version__,
    )


@app.get("/indices", response_model=list[IndexMetadataResponse], tags=["Market"])
def list_supported_indices() -> list[IndexMetadataResponse]:
    """Return all 6 supported NSE & BSE index contract specifications for UI dropdown sync."""
    return [
        IndexMetadataResponse(**get_index_metadata_payload(sym))
        for sym in SUPPORTED_INDEX_SYMBOLS
    ]


@app.get("/market/spot/{symbol}", response_model=MarketSpotResponse, tags=["Market"])
async def get_market_spot(symbol: str) -> MarketSpotResponse:
    """Return live underlying index spot price and 30-day realized volatility via yfinance."""
    clean_symbol = _validate_symbol_or_400(symbol)
    ctx = await asyncio.to_thread(fetch_yfinance_market_context, clean_symbol)
    return MarketSpotResponse(**ctx)


@app.get("/market/live-tick/{symbol}", response_model=LiveTickResponse, tags=["Market"])
async def get_live_market_tick(symbol: str) -> LiveTickResponse:
    """Return fast live underlying spot tick and bracketing strikes without rebuilding SQL."""
    clean_symbol = _validate_symbol_or_400(symbol)
    tick = await asyncio.to_thread(fetch_live_spot_tick, clean_symbol)
    return LiveTickResponse(**tick)


@app.get("/candles/{symbol}", response_model=IntradayCandlesResponse, tags=["Market"])
async def get_symbol_candles(
    symbol: str,
    interval: str = Query(
        default="5m",
        description="Candle timeframe: '1m', '5m', '15m', or '1d'",
    ),
) -> IntradayCandlesResponse:
    """Return ascending unique OHLCV candlesticks (UTC epoch seconds) for TradingView Lightweight Charts."""
    clean_symbol = _validate_symbol_or_400(symbol)
    norm_interval = interval.strip().lower()
    if norm_interval not in {"1m", "5m", "15m", "1d"}:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported interval '{interval}'. Supported intervals: 1m, 5m, 15m, 1d.",
        )
    step_sec = CANDLE_INTERVAL_SECONDS_MAP.get(norm_interval, 300)
    is_pytest = bool(os.getenv("PYTEST_CURRENT_TEST"))
    if not is_pytest and market_stream_manager.is_state_stale(
        clean_symbol,
        max_age_seconds=8.0 if is_market_open_ist() else 60.0,
    ):
        try:
            await market_stream_manager.ensure_initialized(clean_symbol)
        except Exception as init_exc:
            logger.debug("Stream state pre-sync before /candles/%s skipped: %s", clean_symbol, init_exc)
    try:
        candles = await asyncio.to_thread(fetch_intraday_candles, clean_symbol, norm_interval)
    except Exception as exc:
        logger.warning("Intraday candles fallback to CACHED_CLOSE for %s (%s): %s", clean_symbol, norm_interval, exc)
        candles = (
            _load_bundled_fallback_candles(clean_symbol, norm_interval, step_sec)
            or _synthesize_fallback_candles(clean_symbol, norm_interval, step_sec)
        )
    if not candles:
        candles = (
            _load_bundled_fallback_candles(clean_symbol, norm_interval, step_sec)
            or _synthesize_fallback_candles(clean_symbol, norm_interval, step_sec)
        )
    return IntradayCandlesResponse(
        symbol=clean_symbol,
        interval=norm_interval,
        candles=[CandleBar(**c) for c in candles],
    )


@app.post("/pricing/greeks", response_model=GreeksPricingResponse, tags=["Pricing"])
def price_option_greeks(payload: GreeksPricingRequest) -> GreeksPricingResponse:
    """Compute Standard Black-Scholes (q=0) or Merton BSM (q>0) theoretical price, Greeks, and bounded IV."""
    if payload.time_to_expiry is not None and payload.time_to_expiry > 0.0:
        t_years = max(float(payload.time_to_expiry), 1e-6)
    elif payload.days_to_expiry is not None:
        raw_days = float(payload.days_to_expiry)
        t_years = max(raw_days / 365.0, 1e-6) if raw_days > 0.0 else 0.0
    else:
        t_years = 1e-6

    resolved_model = (
        payload.pricing_model
        if payload.pricing_model is not None
        else ("black76" if payload.synthetic_future is not None else "black_scholes")
    )

    if resolved_model == "black_scholes":
        if payload.market_price is not None:
            solved_bs_opt = solve_bsm_iv(
                market_price=payload.market_price,
                S=payload.spot,
                K=payload.strike,
                T=max(t_years, 1e-6),
                r=payload.risk_free_rate,
                option_type=payload.option_type,
                q=0.0,
            )
            solved_iv = (
                float(solved_bs_opt)
                if solved_bs_opt is not None
                else implied_volatility(
                    market_price=payload.market_price,
                    S=payload.spot,
                    K=payload.strike,
                    T=t_years,
                    r=payload.risk_free_rate,
                    option_type=payload.option_type,
                    q=0.0,
                )
            )
            sigma = float(payload.volatility) if payload.volatility is not None else solved_iv
        else:
            sigma = float(payload.volatility if payload.volatility is not None else DEFAULT_ANNUAL_VOL)
            solved_iv = sigma

        greeks = calculate_black_scholes(
            S=payload.spot,
            K=payload.strike,
            T=t_years,
            r=payload.risk_free_rate,
            sigma=sigma,
            option_type=payload.option_type,
        )
    elif resolved_model in ("merton_bsm", "bsm"):
        q_eff = (
            float(payload.dividend_yield)
            if payload.dividend_yield is not None
            else (DEFAULT_DIVIDEND_YIELD if resolved_model == "merton_bsm" else 0.0)
        )
        if payload.market_price is not None:
            solved_bsm_opt = solve_bsm_iv(
                market_price=payload.market_price,
                S=payload.spot,
                K=payload.strike,
                T=max(t_years, 1e-6),
                r=payload.risk_free_rate,
                option_type=payload.option_type,
                q=q_eff,
            )
            solved_iv = (
                float(solved_bsm_opt)
                if solved_bsm_opt is not None
                else implied_volatility(
                    market_price=payload.market_price,
                    S=payload.spot,
                    K=payload.strike,
                    T=t_years,
                    r=payload.risk_free_rate,
                    option_type=payload.option_type,
                    q=q_eff,
                )
            )
            sigma = float(payload.volatility) if payload.volatility is not None else solved_iv
        else:
            sigma = float(payload.volatility if payload.volatility is not None else DEFAULT_ANNUAL_VOL)
            solved_iv = sigma

        greeks = calculate_merton_bsm(
            S=payload.spot,
            K=payload.strike,
            T=t_years,
            r=payload.risk_free_rate,
            q=q_eff,
            sigma=sigma,
            option_type=payload.option_type,
        )
    else:
        q_fallback = float(payload.dividend_yield or 0.0)
        forward_price = (
            float(payload.synthetic_future)
            if payload.synthetic_future is not None and payload.synthetic_future > 0.0
            else float(payload.spot)
            * (math.exp((payload.risk_free_rate - q_fallback) * max(t_years, 0.0)) if t_years > 0.0 else 1.0)
        )
        if payload.market_price is not None:
            solved_iv_opt = solve_black76_iv(
                market_price=payload.market_price,
                F=forward_price,
                K=payload.strike,
                T=t_years,
                option_type=payload.option_type,
                r=payload.risk_free_rate,
            )
            solved_iv = float(solved_iv_opt) if solved_iv_opt is not None else 0.0
            sigma = float(payload.volatility) if payload.volatility is not None else solved_iv
        else:
            sigma = float(payload.volatility if payload.volatility is not None else DEFAULT_ANNUAL_VOL)
            solved_iv = sigma

        greeks = calculate_black76_greeks(
            F=forward_price,
            K=payload.strike,
            T=t_years,
            sigma=sigma,
            option_type=payload.option_type,
            r=payload.risk_free_rate,
        )

    return GreeksPricingResponse(
        price=greeks["price"],
        delta=greeks["delta"],
        gamma=greeks["gamma"],
        theta=greeks["theta"],
        vega=greeks["vega"],
        rho=greeks["rho"],
        implied_volatility=solved_iv,
    )


@app.post("/risk/portfolio-var", response_model=PortfolioRiskSummary, tags=["Risk"])
def calculate_portfolio_var(payload: PortfolioVaRRequest) -> dict[str, float]:
    """Evaluate portfolio MTM INR value, Black-76 net Greeks, and 1-day 99% Delta-Normal & Delta-Gamma VaR."""
    raw_positions = [leg.model_dump() for leg in payload.positions]
    return evaluate_portfolio_risk(
        positions=raw_positions,
        spot=payload.spot,
        risk_free_rate=payload.risk_free_rate,
        annual_vol=payload.annual_vol,
        confidence_level=payload.confidence_level,
        synthetic_future=payload.synthetic_future,
    )


@app.post("/risk/strategy-payoff", tags=["Risk"])
def evaluate_strategy_payoff(payload: StrategyPayoffRequest) -> dict[str, Any]:
    """Evaluate multi-leg Black-76 payoff, MTM P&L, 95%/99% VaR, SEBI margin, & 2D Spot x IV stress matrix."""
    raw_legs = [leg.model_dump(exclude_none=True) for leg in payload.legs]
    return calculate_strategy_payoff_and_risk(
        legs=raw_legs,
        spot=payload.spot,
        forward=payload.forward,
        T=payload.T,
        confidence_level=payload.confidence_level,
        daily_vol=payload.daily_vol,
        annual_vol=payload.annual_vol,
        expiry_date=payload.expiry_date,
        is_expiry_day=payload.is_expiry_day,
    )


@app.post("/api/v1/risk/portfolio", response_model=PortfolioRiskSummary, tags=["Risk"])
def calculate_portfolio_risk_legacy(positions: list[OptionPosition]) -> dict[str, float]:
    """Backward-compatible portfolio risk evaluation endpoint."""
    return evaluate_portfolio_risk(positions=positions)


@app.post("/etl/ingest/{symbol}", response_model=IngestChainResponse, tags=["ETL"])
async def ingest_symbol_option_chain(
    symbol: str,
    days_to_expiry: float | None = Query(
        default=None,
        ge=0.0,
        description="Optional days-to-expiry override (defaults to nearest active exchange expiry)",
    ),
    expiry: str | None = Query(
        default=None,
        description="Optional active expiry date string (e.g. 08-Dec-2026)",
    ),
) -> IngestChainResponse:
    """Ingest live NSE/BSE/Groww/yfinance option chain for ``symbol`` into SQL without blocking the event loop."""
    clean_symbol = _validate_symbol_or_400(symbol)
    req_exp = (expiry or "").strip() or None
    override_fn = app.dependency_overrides.get(get_db)

    def _run_ingest() -> dict[str, object]:
        if override_fn is not None:
            gen = override_fn()
            test_db = next(gen)
            try:
                summary_res = ingest_nse_option_chain(
                    symbol=clean_symbol,
                    days_to_expiry=days_to_expiry,
                    db=test_db,
                    expiry=req_exp,
                )
                market_stream_manager.sync_from_db(clean_symbol, db=test_db, expiry=req_exp)
            finally:
                try:
                    next(gen)
                except StopIteration:
                    pass
        else:
            summary_res = ingest_nse_option_chain(
                symbol=clean_symbol,
                days_to_expiry=days_to_expiry,
                db=None,
                expiry=req_exp,
            )
            market_stream_manager.sync_from_db(clean_symbol, db=None, expiry=req_exp)
        s_key = market_stream_manager._state_key(clean_symbol, req_exp)
        if s_key in market_stream_manager._states:
            market_stream_manager._states[s_key].session_ingested = True
        return summary_res

    summary = await asyncio.to_thread(_run_ingest)
    return IngestChainResponse(**summary)


@app.get("/analytics/{symbol}", response_model=ChainAnalyticsResponse, tags=["Analytics"])
async def get_symbol_analytics(
    symbol: str,
    expiry: str | None = Query(
        default=None,
        description="Optional active expiry date string (e.g. 08-Dec-2026)",
    ),
) -> ChainAnalyticsResponse:
    """Return latest PCR, Max-OI support/resistance, Buyer Theta/ATM IV, and strike OI breakdown non-blockingly."""
    clean_symbol = _validate_symbol_or_400(symbol)
    req_exp = (expiry or "").strip() or None
    override_fn = app.dependency_overrides.get(get_db)
    is_pytest = bool(os.getenv("PYTEST_CURRENT_TEST"))

    # Fast-path during live market hours if background 4s sync is keeping state fresh (< 6s)
    if override_fn is None and not is_pytest and not market_stream_manager.is_state_stale(
        clean_symbol,
        max_age_seconds=8.0 if is_market_open_ist() else 60.0,
        expiry=req_exp,
    ):
        live_frame = market_stream_manager.next_tick_frame(
            clean_symbol,
            advance=False,
            expiry=req_exp,
        )
        return ChainAnalyticsResponse(
            **{k: v for k, v in live_frame.items() if k != "timestamp_ms"},
            captured_at=market_stream_manager._states[
                market_stream_manager._state_key(clean_symbol, req_exp)
            ].captured_at_str,
        )

    def _load_analytics() -> dict[str, object]:
        max_age = 8.0 if (is_market_open_ist() and not is_pytest) else 60.0
        if override_fn is not None:
            gen = override_fn()
            test_db = next(gen)
            try:
                analytics_res = get_pcr_and_max_oi_analytics(
                    symbol=clean_symbol,
                    db=test_db,
                    expiry=req_exp,
                )
                if is_analytics_snapshot_stale(
                    analytics_res,
                    max_age_seconds=max_age,
                    requested_expiry=req_exp,
                ):
                    market_stream_manager.ingest_and_sync_sync(
                        clean_symbol,
                        db=test_db,
                        expiry=req_exp,
                    )
                    analytics_res = get_pcr_and_max_oi_analytics(
                        symbol=clean_symbol,
                        db=test_db,
                        expiry=req_exp,
                    )
            finally:
                try:
                    next(gen)
                except StopIteration:
                    pass
        else:
            analytics_res = get_pcr_and_max_oi_analytics(
                symbol=clean_symbol,
                db=None,
                expiry=req_exp,
            )
            if is_analytics_snapshot_stale(
                analytics_res,
                max_age_seconds=max_age,
                requested_expiry=req_exp,
            ):
                market_stream_manager.ingest_and_sync_sync(
                    clean_symbol,
                    db=None,
                    expiry=req_exp,
                )
                analytics_res = get_pcr_and_max_oi_analytics(
                    symbol=clean_symbol,
                    db=None,
                    expiry=req_exp,
                )
        return analytics_res

    try:
        analytics = await asyncio.to_thread(_load_analytics)
    except Exception as exc:
        logger.warning("Analytics SQLite fallback to bundled CACHED_CLOSE for %s: %s", clean_symbol, exc)
        analytics = (
            market_stream_manager.hydrate_from_bundled_fallback(clean_symbol, expiry=req_exp)
            or {}
        )

    if (
        not analytics
        or analytics.get("captured_at") is None
        or analytics.get("spot_price") is None
        or not analytics.get("strikes_oi")
    ):
        fallback_analytics = market_stream_manager.hydrate_from_bundled_fallback(
            clean_symbol,
            expiry=req_exp,
        )
        if fallback_analytics is not None:
            analytics = fallback_analytics
        else:
            raise HTTPException(
                status_code=404,
                detail=f"No option chain snapshots found for '{clean_symbol}'. Run POST /etl/ingest/{clean_symbol} first.",
            )
    cached_exps = market_stream_manager.get_available_expiries(clean_symbol)
    if cached_exps:
        merged = list(cached_exps)
        if analytics["expiry_date"] and analytics["expiry_date"] not in merged:
            merged = [str(analytics["expiry_date"]), *merged[:5]]
        analytics["available_expiries"] = merged[:6]

    eff_call_chg, eff_put_chg, eff_signal = market_stream_manager.resolve_session_oi_flow(
        symbol=clean_symbol,
        total_call_oi=int(analytics["total_call_oi"]),  # type: ignore[arg-type]
        total_put_oi=int(analytics["total_put_oi"]),  # type: ignore[arg-type]
        raw_call_oi_change=int(analytics["total_call_oi_change"]),  # type: ignore[arg-type]
        raw_put_oi_change=int(analytics["total_put_oi_change"]),  # type: ignore[arg-type]
    )
    analytics["total_call_oi_change"] = eff_call_chg
    analytics["total_put_oi_change"] = eff_put_chg
    analytics["oi_buildup_signal"] = eff_signal
    return ChainAnalyticsResponse(**analytics)


@app.get("/audit/{symbol}", tags=["Analytics"])
async def get_symbol_data_audit(
    symbol: str,
    expiry: str | None = Query(default=None, description="Optional active expiry date string"),
) -> dict[str, Any]:
    """Run put-call parity, implied carry timestamp-skew, and spot-candle reconciliation audit."""
    analytics_model = await get_symbol_analytics(symbol=symbol, expiry=expiry)
    candles_model = await get_symbol_candles(symbol=symbol, interval="5m")
    last_close = (
        float(candles_model.candles[-1].close)
        if candles_model.candles
        else None
    )
    return run_option_chain_audit(
        snapshot=analytics_model.model_dump(),
        last_candle_close=last_close,
    )


@app.websocket("/ws/market/{symbol}")
async def websocket_market_stream(
    websocket: WebSocket,
    symbol: str,
    expiry: str | None = Query(default=None),
) -> None:
    """Stream sub-second (250ms / 4Hz) live spot, option LTPs, and OI analytics over WebSocket."""
    clean_symbol = symbol.strip().upper()
    if clean_symbol not in market_stream_manager.SUPPORTED_SYMBOLS:
        await websocket.close(code=1008, reason=f"Unsupported symbol '{clean_symbol}'.")
        return

    req_exp = (expiry or websocket.query_params.get("expiry") or "").strip() or None
    exp_bucket = req_exp or ""

    await websocket.accept()
    market_stream_manager.bind_event_loop(asyncio.get_running_loop())
    _active_ws_clients[clean_symbol] = _active_ws_clients.get(clean_symbol, 0) + 1
    sym_exps = _active_ws_expiries.setdefault(clean_symbol, {})
    sym_exps[exp_bucket] = sym_exps.get(exp_bucket, 0) + 1
    _start_symbol_dual_loops(clean_symbol)

    override_fn = app.dependency_overrides.get(get_db)
    try:
        if override_fn is not None:
            gen = override_fn()
            test_db = next(gen)
            try:
                await market_stream_manager.ensure_initialized(
                    clean_symbol,
                    db=test_db,
                    expiry=req_exp,
                )
            finally:
                try:
                    next(gen)
                except StopIteration:
                    pass
        else:
            await market_stream_manager.ensure_initialized(
                clean_symbol,
                db=None,
                expiry=req_exp,
            )

        await websocket.send_json(
            market_stream_manager.next_tick_frame(
                clean_symbol,
                advance=False,
                expiry=req_exp,
            )
        )
        last_seq = market_stream_manager.get_frame_seq(clean_symbol, expiry=req_exp)
        is_pytest = bool(os.getenv("PYTEST_CURRENT_TEST"))
        while True:
            if is_pytest:
                await asyncio.sleep(0.25)
            elif is_market_open_ist():
                last_seq = await market_stream_manager.wait_for_next_frame(
                    clean_symbol,
                    last_seq=last_seq,
                    timeout=1.0,
                    expiry=req_exp,
                )
            else:
                await asyncio.sleep(5.0)
            await websocket.send_json(
                market_stream_manager.next_tick_frame(
                    clean_symbol,
                    advance=is_market_open_ist(),
                    expiry=req_exp,
                )
            )
    except WebSocketDisconnect:
        return
    except Exception:
        return
    finally:
        _active_ws_clients[clean_symbol] = max(0, _active_ws_clients.get(clean_symbol, 1) - 1)
        if clean_symbol in _active_ws_expiries and exp_bucket in _active_ws_expiries[clean_symbol]:
            new_cnt = max(0, _active_ws_expiries[clean_symbol][exp_bucket] - 1)
            if new_cnt == 0:
                _active_ws_expiries[clean_symbol].pop(exp_bucket, None)
            else:
                _active_ws_expiries[clean_symbol][exp_bucket] = new_cnt
        _stop_symbol_dual_loops_if_idle(clean_symbol)
