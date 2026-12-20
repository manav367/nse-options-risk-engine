"""Unit and integration tests for Black-Scholes math, portfolio VaR, ETL, and FastAPI routes."""

from __future__ import annotations

import math
from collections.abc import Generator
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.database import Base, get_db, get_today_ist
from app.main import app
from app.quant_math import (
    DEFAULT_RISK_FREE_RATE,
    black_scholes_greeks,
    black_scholes_price,
    calculate_greeks,
    implied_volatility,
)
from app.risk_engine import evaluate_portfolio_risk


@pytest.fixture()
def isolated_client(tmp_path: Path) -> Generator[TestClient, None, None]:
    """Provide a FastAPI TestClient backed by an isolated temporary SQLite database."""
    db_file = tmp_path / "integration_test.db"
    test_engine = create_engine(
        f"sqlite:///{db_file.as_posix()}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=test_engine)
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)

    def _override_get_db() -> Generator[Session, None, None]:
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = _override_get_db
    try:
        with TestClient(app) as client:
            yield client
    finally:
        app.dependency_overrides.clear()
        test_engine.dispose()


def test_default_risk_free_rate() -> None:
    """Verify default risk-free rate is 0.068 (RBI T-bill benchmark)."""
    assert DEFAULT_RISK_FREE_RATE == 0.068
    p_default = black_scholes_price(S=24000.0, K=24200.0, T=30.0 / 365.0, sigma=0.14, option_type="CE")
    p_explicit = black_scholes_price(24000.0, 24200.0, 30.0 / 365.0, 0.068, 0.14, "CE")
    assert math.isclose(p_default, p_explicit, rel_tol=1e-12)


def test_put_call_parity() -> None:
    """Verify European put-call parity: C - P = S - K * exp(-r * T)."""
    spot = 24000.0
    strike = 24200.0
    t = 30.0 / 365.0
    r = 0.068
    sigma = 0.14

    call_price = black_scholes_price(spot, strike, t, r, sigma, "CE")
    put_price = black_scholes_price(spot, strike, t, r, sigma, "PE")

    lhs = call_price - put_price
    rhs = spot - strike * math.exp(-r * t)
    assert math.isclose(lhs, rhs, rel_tol=1e-9)


def test_edge_cases_expiry_and_zero_volatility() -> None:
    """Verify clean handling of T <= 0 (intrinsic value) and sigma <= 0."""
    # Expired or at-expiry options return intrinsic value
    assert black_scholes_price(24500.0, 24000.0, 0.0, 0.068, 0.15, "CE") == 500.0
    assert black_scholes_price(23500.0, 24000.0, -0.01, 0.068, 0.15, "CE") == 0.0
    assert black_scholes_price(23500.0, 24000.0, 0.0, 0.068, 0.15, "PE") == 500.0
    assert black_scholes_price(24500.0, 24000.0, -0.05, 0.068, 0.15, "PE") == 0.0

    # Zero or negative volatility with positive T returns discounted deterministic payoff
    t = 0.25
    r = 0.068
    expected_call = max(24500.0 - 24000.0 * math.exp(-r * t), 0.0)
    assert math.isclose(black_scholes_price(24500.0, 24000.0, t, r, 0.0, "CE"), expected_call, rel_tol=1e-12)
    assert black_scholes_price(20000.0, 24000.0, t, r, -0.1, "CE") == 0.0

    g_expired = calculate_greeks(24500.0, 24000.0, 0.0, 0.068, 0.15, "CE")
    assert g_expired["price"] == 500.0
    assert g_expired["delta"] == 1.0
    assert g_expired["gamma"] == 0.0
    assert g_expired["theta"] == 0.0
    assert g_expired["vega"] == 0.0
    assert g_expired["rho"] == 0.0


def test_calculate_greeks_bounds_and_finite_differences() -> None:
    """Verify analytical Greeks match numerical finite-difference approximations."""
    s = 24000.0
    k = 24200.0
    t = 45.0 / 365.0
    r = 0.068
    sigma = 0.16

    for opt_type in ("CE", "PE"):
        greeks = calculate_greeks(s, k, t, r, sigma, opt_type)
        assert set(greeks.keys()) == {"price", "delta", "gamma", "theta", "vega", "rho"}
        assert math.isclose(greeks["price"], black_scholes_price(s, k, t, r, sigma, opt_type), rel_tol=1e-12)

        # Central finite differences
        ds = 1.0
        p_up = black_scholes_price(s + ds, k, t, r, sigma, opt_type)
        p_dn = black_scholes_price(s - ds, k, t, r, sigma, opt_type)
        p_mid = greeks["price"]

        fd_delta = (p_up - p_dn) / (2.0 * ds)
        fd_gamma = (p_up - 2.0 * p_mid + p_dn) / (ds * ds)
        assert math.isclose(greeks["delta"], fd_delta, rel_tol=1e-5)
        assert math.isclose(greeks["gamma"], fd_gamma, rel_tol=1e-4)

        # Daily theta: price change as time-to-expiry decreases by 1/365 year
        dt = 1e-5
        fd_theta = (
            black_scholes_price(s, k, t - dt, r, sigma, opt_type)
            - black_scholes_price(s, k, t + dt, r, sigma, opt_type)
        ) / (2.0 * dt) / 365.0
        assert math.isclose(greeks["theta"], fd_theta, rel_tol=1e-5)

        # Vega per 1% (+0.01) vol move
        dv = 1e-4
        fd_vega = (
            black_scholes_price(s, k, t, r, sigma + dv, opt_type)
            - black_scholes_price(s, k, t, r, sigma - dv, opt_type)
        ) / (2.0 * dv) / 100.0
        assert math.isclose(greeks["vega"], fd_vega, rel_tol=1e-5)

        # Rho per 1% (+0.01) rate move
        dr = 1e-4
        fd_rho = (
            black_scholes_price(s, k, t, r + dr, sigma, opt_type)
            - black_scholes_price(s, k, t, r - dr, sigma, opt_type)
        ) / (2.0 * dr) / 100.0
        assert math.isclose(greeks["rho"], fd_rho, rel_tol=1e-5)


def test_implied_volatility_roundtrip_and_edge_cases() -> None:
    """Ensure implied volatility recovers input sigma and safely returns 0.0 on invalid bounds."""
    target_vol = 0.185
    price_ce = black_scholes_price(24500.0, 25000.0, 14.0 / 365.0, 0.068, target_vol, "CE")
    recovered_ce = implied_volatility(price_ce, 24500.0, 25000.0, 14.0 / 365.0, 0.068, "CE")
    assert math.isclose(recovered_ce, target_vol, abs_tol=1e-6)

    price_pe = black_scholes_price(24500.0, 24000.0, 21.0 / 365.0, 0.068, 0.22, "PE")
    recovered_pe = implied_volatility(price_pe, 24500.0, 24000.0, 21.0 / 365.0, 0.068, "PE")
    assert math.isclose(recovered_pe, 0.22, abs_tol=1e-6)

    # Edge cases: market_price <= intrinsic or T <= 0 -> 0.0
    assert implied_volatility(500.0, 24500.0, 24000.0, 14.0 / 365.0, 0.068, "CE") == 0.0
    assert implied_volatility(400.0, 24500.0, 24000.0, 14.0 / 365.0, 0.068, "CE") == 0.0
    assert implied_volatility(500.0, 23500.0, 24000.0, 14.0 / 365.0, 0.068, "PE") == 0.0
    assert implied_volatility(150.0, 24000.0, 24000.0, 0.0, 0.068, "CE") == 0.0
    assert implied_volatility(150.0, 24000.0, 24000.0, -0.1, 0.068, "PE") == 0.0


def test_invalid_inputs_raise() -> None:
    """Verify domain validation rejects non-positive spot/strike or unknown option types."""
    with pytest.raises(ValueError):
        black_scholes_price(-100.0, 24000.0, 0.1, 0.068, 0.15, "CE")
    with pytest.raises(ValueError):
        calculate_greeks(24000.0, 0.0, 0.1, 0.068, 0.15, "CE")
    with pytest.raises(ValueError):
        implied_volatility(100.0, 24000.0, 24000.0, 0.1, 0.068, "CALL")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        black_scholes_greeks(-100.0, 24000.0, 0.1, 0.068, 0.15, "CE")


def test_short_1lot_atm_nifty_straddle_risk() -> None:
    """Verify short 1-lot ATM NIFTY straddle (-65 CE, -65 PE at 24200) exhibits negative gamma and convex VaR."""
    spot = 24200.0
    positions = [
        {"strike": 24200.0, "days_to_expiry": 7, "option_type": "CE", "quantity": -65, "iv": 0.145},
        {"strike": 24200.0, "days_to_expiry": 7, "option_type": "PE", "quantity": -65, "iv": 0.145},
    ]

    summary = evaluate_portfolio_risk(
        positions=positions,
        spot=spot,
        risk_free_rate=0.068,
        annual_vol=0.145,
        confidence_level=0.99,
    )

    assert summary["gamma"] < 0.0
    assert summary["mtm_value_inr"] < 0.0
    assert summary["theta_daily_inr"] > 0.0
    assert summary["delta_gamma_var_inr"] > summary["delta_normal_var_inr"]


def test_health_endpoint(monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify FastAPI /health probe returns 200 OK and ALLOWED_ORIGINS configures Firebase CORS domains."""
    from app.main import _build_cors_origins

    client = TestClient(app)
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["market_status"] in {"OPEN", "CLOSED"}
    assert "IST" in body["timestamp_ist"]

    monkeypatch.setenv(
        "ALLOWED_ORIGINS",
        "https://nse-risk-prod.web.app, https://nse-risk-prod.firebaseapp.com/",
    )
    origins = _build_cors_origins()
    assert "https://nse-risk-prod.web.app" in origins
    assert "https://nse-risk-prod.firebaseapp.com" in origins
    assert "http://localhost:5173" in origins
    assert "http://127.0.0.1:5173" in origins


def test_fastapi_full_pipeline_integration(isolated_client: TestClient) -> None:
    """End-to-end TestClient verification of /health, /pricing/greeks, /risk/portfolio-var, /etl/ingest/NIFTY, and /analytics/NIFTY."""
    # 1. GET /health
    health_res = isolated_client.get("/health")
    assert health_res.status_code == 200
    assert health_res.json()["status"] == "ok"

    # 2. POST /pricing/greeks
    greeks_res = isolated_client.post(
        "/pricing/greeks",
        json={
            "spot": 24200.0,
            "strike": 24200.0,
            "days_to_expiry": 7,
            "volatility": 0.145,
            "risk_free_rate": 0.068,
            "option_type": "CE",
        },
    )
    assert greeks_res.status_code == 200
    greeks_body = greeks_res.json()
    assert greeks_body["price"] > 0.0
    assert 0.4 < greeks_body["delta"] < 0.65
    assert greeks_body["gamma"] > 0.0

    # 3. POST /risk/portfolio-var
    var_res = isolated_client.post(
        "/risk/portfolio-var",
        json={
            "spot": 24200.0,
            "risk_free_rate": 0.068,
            "annual_vol": 0.145,
            "confidence_level": 0.99,
            "positions": [
                {"strike": 24200.0, "days_to_expiry": 7, "option_type": "CE", "quantity": -65, "iv": 0.145},
                {"strike": 24200.0, "days_to_expiry": 7, "option_type": "PE", "quantity": -65, "iv": 0.145},
            ],
        },
    )
    assert var_res.status_code == 200
    var_body = var_res.json()
    assert var_body["gamma"] < 0.0
    assert var_body["delta_gamma_var_inr"] > var_body["delta_normal_var_inr"]

    # 4. POST /etl/ingest/NIFTY (mocked curl_cffi live chain so CI is fast & offline-safe)
    future_exp = (get_today_ist() + timedelta(days=5)).strftime("%d-%b-%Y")
    mock_live = {
        "symbol": "NIFTY",
        "spot_price": 25600.0,
        "expiry_date": future_exp,
        "days_to_expiry": 5,
        "realized_vol": 0.1420,
        "contracts": [
            {
                "strike_price": 25500.0,
                "option_type": "PE",
                "ltp": 88.0,
                "open_interest": 165000,
                "implied_volatility": 0.145,
                "delta": -0.38,
                "gamma": 0.0012,
            },
            {
                "strike_price": 25700.0,
                "option_type": "CE",
                "ltp": 82.0,
                "open_interest": 150000,
                "implied_volatility": 0.139,
                "delta": 0.40,
                "gamma": 0.0012,
            },
        ],
    }
    with patch("app.data_ingestor.fetch_live_nse_option_chain", return_value=mock_live):
        ingest_res = isolated_client.post("/etl/ingest/NIFTY")
    assert ingest_res.status_code == 200
    ingest_body = ingest_res.json()
    assert ingest_body["symbol"] == "NIFTY"
    assert ingest_body["rows_inserted"] == 2
    assert ingest_body["spot_price"] == 25600.0
    assert ingest_body["expiry_date"] == future_exp
    assert ingest_body["data_source"] == "NSE OFFICIAL LIVE"

    # 5. GET /analytics/NIFTY
    analytics_res = isolated_client.get("/analytics/NIFTY")
    assert analytics_res.status_code == 200
    analytics_body = analytics_res.json()
    assert analytics_body["symbol"] == "NIFTY"
    assert analytics_body["total_put_oi"] > 0
    assert analytics_body["total_call_oi"] > 0
    assert analytics_body["pcr_oi"] > 0.0
    assert analytics_body["max_call_oi_strike"] is not None
    assert analytics_body["max_put_oi_strike"] is not None


def test_bounded_bsm_and_black76_ltp_solver_roundtrip() -> None:
    """Verify solve_bsm_iv & solve_black76_iv roundtrip exact CE/PE LTPs over [0.01, 5.0] with T = max(DTE/365, 1e-6)."""
    from app.quant_math import black76_price, solve_black76_iv, solve_bsm_iv

    client = TestClient(app)
    spot, syn_f, strike, dte = 25698.90, 25753.25, 25900.0, 4.0
    t_exact = max(dte / 365.0, 1e-6)

    # 1. Black-76 solver & /pricing/greeks roundtrip on 25900 CE (LTP 74.00) and 25900 PE (LTP 221.40)
    iv_b76_ce = solve_black76_iv(74.0, syn_f, strike, t_exact, "CE", r=0.055)
    iv_b76_pe = solve_black76_iv(221.4, syn_f, strike, t_exact, "PE", r=0.055)
    assert iv_b76_ce is not None and 0.01 <= iv_b76_ce <= 5.0
    assert iv_b76_pe is not None and 0.01 <= iv_b76_pe <= 5.0
    assert math.isclose(black76_price(syn_f, strike, t_exact, iv_b76_ce, "CE", r=0.055), 74.0, abs_tol=1e-4)
    assert math.isclose(black76_price(syn_f, strike, t_exact, iv_b76_pe, "PE", r=0.055), 221.4, abs_tol=1e-4)

    # 2. Merton BSM solver & /pricing/greeks roundtrip on 25900 CE (LTP 74.00) and 25900 PE (LTP 221.40)
    iv_bsm_ce = solve_bsm_iv(74.0, spot, strike, t_exact, r=0.068, option_type="CE", q=0.012)
    iv_bsm_pe = solve_bsm_iv(221.4, spot, strike, t_exact, r=0.068, option_type="PE", q=0.012)
    assert iv_bsm_ce is not None and 0.01 <= iv_bsm_ce <= 5.0
    assert iv_bsm_pe is not None and 0.01 <= iv_bsm_pe <= 5.0
    assert math.isclose(
        black_scholes_price(spot, strike, t_exact, r=0.068, sigma=iv_bsm_ce, option_type="CE", q=0.012),
        74.0,
        abs_tol=1e-4,
    )
    assert math.isclose(
        black_scholes_price(spot, strike, t_exact, r=0.068, sigma=iv_bsm_pe, option_type="PE", q=0.012),
        221.4,
        abs_tol=1e-4,
    )

    resp_pe = client.post(
        "/pricing/greeks",
        json={
            "spot": spot,
            "strike": strike,
            "days_to_expiry": dte,
            "risk_free_rate": 0.068,
            "dividend_yield": 0.012,
            "pricing_model": "bsm",
            "market_price": 221.4,
            "option_type": "PE",
        },
    )
    assert resp_pe.status_code == 200
    body_pe = resp_pe.json()
    assert round(body_pe["price"], 2) == 221.40
    assert math.isclose(body_pe["implied_volatility"], iv_bsm_pe, abs_tol=1e-6)

