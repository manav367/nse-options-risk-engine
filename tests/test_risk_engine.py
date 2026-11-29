"""Unit tests for portfolio Greeks aggregation, Delta-Normal/Delta-Gamma VaR, and FastAPI compatibility."""

from __future__ import annotations

import json
import math

import pytest
from fastapi.testclient import TestClient
from scipy.stats import norm

from app.main import app
from app.quant_math import calculate_greeks
from app.risk_engine import NSE_LOT_SIZES, evaluate_portfolio_risk


def test_nse_2026_lot_size_calibration() -> None:
    """Verify 2026 NSE lot size constants for NIFTY (65) and BANKNIFTY (30)."""
    assert NSE_LOT_SIZES["NIFTY"] == 65
    assert NSE_LOT_SIZES["BANKNIFTY"] == 30


def test_single_leg_aggregation_and_fallback_iv() -> None:
    """Verify MTM INR value, net Greeks, and fallback annual_vol when per-leg iv is omitted."""
    spot = 24200.0
    nifty_lot = NSE_LOT_SIZES["NIFTY"]  # 65
    positions = [
        {
            "strike": 24200.0,
            "days_to_expiry": 14,
            "option_type": "CE",
            "quantity": nifty_lot,
        }
    ]

    result = evaluate_portfolio_risk(positions, spot=spot)
    expected_leg = calculate_greeks(
        S=spot,
        K=24200.0,
        T=14.0 / 365.0,
        r=0.068,
        sigma=0.145,
        option_type="CE",
    )

    assert math.isclose(result["mtm_value_inr"], expected_leg["price"] * nifty_lot, rel_tol=1e-12)
    assert math.isclose(result["delta"], expected_leg["delta"] * nifty_lot, rel_tol=1e-12)
    assert math.isclose(result["gamma"], expected_leg["gamma"] * nifty_lot, rel_tol=1e-12)
    assert math.isclose(result["theta_daily_inr"], expected_leg["theta"] * nifty_lot, rel_tol=1e-12)
    assert math.isclose(result["vega_1pct_inr"], expected_leg["vega"] * nifty_lot, rel_tol=1e-12)

    # JSON serializability check
    serialized = json.dumps(result)
    assert isinstance(json.loads(serialized), dict)


def test_short_straddle_captures_short_gamma_tail_risk() -> None:
    """Verify delta_gamma_var_inr captures convexity tail loss on a near-delta-neutral short straddle."""
    spot = 24000.0
    qty = -NSE_LOT_SIZES["NIFTY"]  # Short 1 NIFTY lot (-65)
    positions = [
        {"strike": 24000.0, "days_to_expiry": 7, "option_type": "CE", "quantity": qty, "iv": 0.15},
        {"strike": 24000.0, "days_to_expiry": 7, "option_type": "PE", "quantity": qty, "iv": 0.15},
    ]

    res = evaluate_portfolio_risk(
        positions=positions,
        spot=spot,
        risk_free_rate=0.068,
        annual_vol=0.145,
        confidence_level=0.99,
    )

    assert res["mtm_value_inr"] < 0.0  # Short option liability
    assert res["gamma"] < 0.0          # Short gamma
    assert res["theta_daily_inr"] > 0.0  # Positive time decay earned daily
    assert res["vega_1pct_inr"] < 0.0    # Short vega

    daily_vol = 0.145 / math.sqrt(252.0)
    expected_shock = spot * daily_vol * float(norm.ppf(0.99))
    assert math.isclose(res["daily_vol"], daily_vol, rel_tol=1e-12)
    assert math.isclose(res["expected_shock"], expected_shock, rel_tol=1e-12)

    expected_dn_var = abs(res["delta"]) * expected_shock
    pnl_up = res["delta"] * expected_shock + 0.5 * res["gamma"] * (expected_shock**2)
    pnl_down = res["delta"] * (-expected_shock) + 0.5 * res["gamma"] * (expected_shock**2)
    expected_dg_var = max(0.0, -pnl_up, -pnl_down)

    assert math.isclose(res["delta_normal_var_inr"], expected_dn_var, rel_tol=1e-12)
    assert math.isclose(res["delta_gamma_var_inr"], expected_dg_var, rel_tol=1e-12)
    # Short-gamma VaR must substantially exceed linear Delta-Normal VaR on a short straddle
    assert res["delta_gamma_var_inr"] > res["delta_normal_var_inr"] * 5.0


def test_banknifty_iron_fly_and_long_gamma() -> None:
    """Verify BANKNIFTY (lot=30) long call convexity reduces Delta-Gamma VaR below Delta-Normal VaR."""
    spot = 51500.0
    bnf_lot = NSE_LOT_SIZES["BANKNIFTY"]  # 30
    positions = [
        {"strike": 51500.0, "days_to_expiry": 10, "option_type": "CE", "quantity": bnf_lot, "iv": 0.16},
    ]
    res = evaluate_portfolio_risk(positions, spot=spot, annual_vol=0.16, confidence_level=0.99)
    assert res["gamma"] > 0.0
    assert res["delta_gamma_var_inr"] < res["delta_normal_var_inr"]


def test_fastapi_portfolio_endpoint_backward_compatibility() -> None:
    """Ensure existing FastAPI /api/v1/risk/portfolio route continues to work cleanly."""
    client = TestClient(app)
    payload = [
        {
            "symbol": "NIFTY",
            "spot": 24000.0,
            "strike": 24200.0,
            "time_to_expiry": 14.0 / 365.0,
            "risk_free_rate": 0.068,
            "volatility": 0.15,
            "option_type": "CE",
            "quantity": -65,
        }
    ]
    response = client.post("/api/v1/risk/portfolio", json=payload)
    assert response.status_code == 200
    body = response.json()
    assert body["delta_gamma_var_inr"] > body["delta_normal_var_inr"]


def test_risk_engine_validation_errors() -> None:
    """Verify invalid spot or confidence_level inputs raise ValueError."""
    with pytest.raises(ValueError):
        evaluate_portfolio_risk([{"strike": 24000, "days_to_expiry": 7, "option_type": "CE", "quantity": 65}], spot=-1.0)
    with pytest.raises(ValueError):
        evaluate_portfolio_risk([], spot=24000.0, confidence_level=1.05)
