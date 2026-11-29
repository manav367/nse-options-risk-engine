"""FastAPI entrypoint and HTTP routes for the NSE Options Risk Engine."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException, Query, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, model_validator
from sqlalchemy.orm import Session

from app import __version__
from app.data_ingestor import (
    fetch_live_spot_tick,
    fetch_yfinance_market_context,
    ingest_nse_option_chain,
)
from app.database import get_db, get_pcr_and_max_oi_analytics, init_db
from app.quant_math import (
    DEFAULT_RISK_FREE_RATE,
    OptionType,
    calculate_greeks,
    implied_volatility,
)
from app.risk_engine import (
    DEFAULT_ANNUAL_VOL,
    DEFAULT_CONFIDENCE_LEVEL,
    OptionPosition,
    PortfolioRiskSummary,
    evaluate_portfolio_risk,
)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Initialize SQLite/SQLAlchemy schema on application startup."""
    init_db()
    yield


# Ensure schema exists even if TestClient is instantiated without a lifespan context block
init_db()

app = FastAPI(
    title="NSE Options Risk Engine",
    description=(
        "Production-grade Black-Scholes-Merton pricing, Delta-Gamma VaR, "
        "Yahoo Finance + NSE option chain ETL, and PCR/Max-OI analytics."
    ),
    version=__version__,
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class HealthResponse(BaseModel):
    """Service liveness and database readiness status."""

    status: str = "healthy"
    version: str


class MarketSpotResponse(BaseModel):
    """Live underlying index spot price and 30-day annualized realized volatility."""

    symbol: str
    ticker: str
    spot_price: float
    realized_vol: float
    yfinance_live: bool


class LiveTickResponse(BaseModel):
    """Fast live spot tick and bracketing strikes for floating Spot Divider rendering."""

    symbol: str
    spot_price: float
    atm_strike: float
    lower_strike: float
    upper_strike: float
    data_source: str
    timestamp: str


class GreeksPricingRequest(BaseModel):
    """Request payload for single-contract BSM pricing, Greeks, and optional IV solving."""

    model_config = ConfigDict(populate_by_name=True)

    spot: float = Field(
        ...,
        gt=0,
        validation_alias=AliasChoices("spot", "S"),
        description="Underlying index spot price",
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
        default=DEFAULT_RISK_FREE_RATE,
        validation_alias=AliasChoices("risk_free_rate", "r"),
        description="Annualized risk-free interest rate (RBI T-bill benchmark = 0.068)",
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
    option_type: OptionType = Field(..., description="'CE' for Call or 'PE' for Put")
    quantity: int | float = Field(
        ...,
        description="Signed unit quantity (+ long, - short; NIFTY=65, BANKNIFTY=30)",
    )
    iv: float | None = Field(default=None, ge=0, description="Optional leg implied volatility")


class PortfolioVaRRequest(BaseModel):
    """Request payload for multi-leg portfolio Greeks and 1-day Delta-Normal / Delta-Gamma VaR."""

    spot: float = Field(..., gt=0, description="Current underlying index spot price")
    positions: list[PortfolioLegInput] = Field(..., description="Option portfolio legs")
    risk_free_rate: float = Field(default=DEFAULT_RISK_FREE_RATE)
    annual_vol: float = Field(default=DEFAULT_ANNUAL_VOL, ge=0)
    confidence_level: float = Field(default=DEFAULT_CONFIDENCE_LEVEL, gt=0, lt=1)


class IngestChainResponse(BaseModel):
    """ETL summary returned after option chain ingestion and SQL persistence."""

    symbol: str
    rows_inserted: int
    contracts_ingested: int
    spot_price: float
    atm_strike: float
    lower_strike: float
    upper_strike: float
    expiry_date: str
    realized_vol: float
    data_source: str
    source: str
    days_to_expiry: float
    captured_at: str


class StrikeOIBreakdown(BaseModel):
    """Per-strike Call and Put Open Interest, LTP, IV, Delta, and ITM/OTM flags."""

    strike: float
    strike_price: float
    call_ltp: float = 0.0
    call_iv: float = 0.0
    call_delta: float = 0.0
    call_oi: int
    call_is_itm: bool = False
    put_ltp: float = 0.0
    put_iv: float = 0.0
    put_delta: float = 0.0
    put_oi: int
    put_is_itm: bool = False


class ChainAnalyticsResponse(BaseModel):
    """PCR, Max-OI support/resistance, spot bracket, and strike-level OI breakdown."""

    symbol: str
    expiry_date: str
    spot_price: float
    atm_strike: float | None = None
    lower_strike: float | None = None
    upper_strike: float | None = None
    max_single_strike_oi: int = 0
    realized_vol: float
    data_source: str
    total_put_oi: int
    total_call_oi: int
    pcr_oi: float
    max_call_oi_strike: float | None
    max_put_oi_strike: float | None
    captured_at: str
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
    """Liveness and readiness probe."""
    return HealthResponse(status="healthy", version=__version__)


@app.get("/market/spot/{symbol}", response_model=MarketSpotResponse, tags=["Market"])
def get_market_spot(symbol: str) -> MarketSpotResponse:
    """Return live underlying index spot price and 30-day realized volatility via yfinance."""
    clean_symbol = symbol.strip().upper()
    if not clean_symbol:
        raise HTTPException(status_code=400, detail="Symbol cannot be empty.")
    ctx = fetch_yfinance_market_context(clean_symbol)
    return MarketSpotResponse(**ctx)


@app.get("/market/live-tick/{symbol}", response_model=LiveTickResponse, tags=["Market"])
def get_live_market_tick(symbol: str) -> LiveTickResponse:
    """Return fast live underlying spot tick and bracketing strikes without rebuilding SQL."""
    clean_symbol = symbol.strip().upper()
    if not clean_symbol:
        raise HTTPException(status_code=400, detail="Symbol cannot be empty.")
    tick = fetch_live_spot_tick(clean_symbol)
    return LiveTickResponse(**tick)


@app.post("/pricing/greeks", response_model=GreeksPricingResponse, tags=["Pricing"])
def price_option_greeks(payload: GreeksPricingRequest) -> GreeksPricingResponse:
    """Compute BSM theoretical price, analytical Greeks, and implied volatility."""
    t_years = (
        float(payload.days_to_expiry) / 365.0
        if payload.days_to_expiry is not None
        else float(payload.time_to_expiry or 0.0)
    )

    if payload.market_price is not None:
        solved_iv = implied_volatility(
            market_price=payload.market_price,
            S=payload.spot,
            K=payload.strike,
            T=t_years,
            r=payload.risk_free_rate,
            option_type=payload.option_type,
        )
        sigma = payload.volatility if payload.volatility is not None else solved_iv
    else:
        sigma = float(payload.volatility if payload.volatility is not None else DEFAULT_ANNUAL_VOL)
        solved_iv = sigma

    greeks = calculate_greeks(
        S=payload.spot,
        K=payload.strike,
        T=t_years,
        r=payload.risk_free_rate,
        sigma=sigma,
        option_type=payload.option_type,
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
    """Evaluate portfolio MTM INR value, net Greeks, and 1-day 99% Delta-Normal & Delta-Gamma VaR."""
    raw_positions = [leg.model_dump() for leg in payload.positions]
    return evaluate_portfolio_risk(
        positions=raw_positions,
        spot=payload.spot,
        risk_free_rate=payload.risk_free_rate,
        annual_vol=payload.annual_vol,
        confidence_level=payload.confidence_level,
    )


@app.post("/api/v1/risk/portfolio", response_model=PortfolioRiskSummary, tags=["Risk"])
def calculate_portfolio_risk_legacy(positions: list[OptionPosition]) -> dict[str, float]:
    """Backward-compatible portfolio risk evaluation endpoint."""
    return evaluate_portfolio_risk(positions=positions)


@app.post("/etl/ingest/{symbol}", response_model=IngestChainResponse, tags=["ETL"])
def ingest_symbol_option_chain(
    symbol: str,
    days_to_expiry: float | None = Query(
        default=None,
        ge=0.0,
        description="Optional days-to-expiry override (defaults to nearest active NSE expiry)",
    ),
    db: Session = Depends(get_db),
) -> IngestChainResponse:
    """Ingest live NSE/yfinance option chain for ``symbol`` into SQL."""
    clean_symbol = symbol.strip().upper()
    if not clean_symbol:
        raise HTTPException(status_code=400, detail="Symbol cannot be empty.")

    summary = ingest_nse_option_chain(
        symbol=clean_symbol,
        days_to_expiry=days_to_expiry,
        db=db,
    )
    return IngestChainResponse(**summary)


@app.get("/analytics/{symbol}", response_model=ChainAnalyticsResponse, tags=["Analytics"])
def get_symbol_analytics(
    symbol: str,
    db: Session = Depends(get_db),
) -> ChainAnalyticsResponse:
    """Return latest PCR, Max-OI support/resistance, and strike-level OI breakdown for ``symbol``."""
    clean_symbol = symbol.strip().upper()
    analytics = get_pcr_and_max_oi_analytics(symbol=clean_symbol, db=db)
    if analytics["captured_at"] is None or analytics["spot_price"] is None:
        raise HTTPException(
            status_code=404,
            detail=f"No option chain snapshots found for '{clean_symbol}'. Run POST /etl/ingest/{clean_symbol} first.",
        )
    return ChainAnalyticsResponse(**analytics)
