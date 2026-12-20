"""Unit tests for portfolio Greeks aggregation, Delta-Normal/Delta-Gamma VaR, and FastAPI compatibility."""

from __future__ import annotations

import json
import math

import pytest
from fastapi.testclient import TestClient
from scipy.stats import norm

from app.index_config import INDEX_CONFIGS
from app.main import app
from app.quant_math import (
    black76_price,
    calculate_black76_greeks,
    compute_synthetic_future,
    solve_black76_iv,
)
from app.risk_engine import (
    NSE_LOT_SIZES,
    RBI_REPO_RATE,
    calculate_black_scholes,
    calculate_merton_bsm,
    calculate_strategy_payoff_and_risk,
    evaluate_portfolio_risk,
)


def test_nse_2026_lot_size_calibration() -> None:
    """Verify November 2026 lot size constants across all 6 NSE & BSE F&O indices."""
    expected_lots = {
        "NIFTY": 65,
        "BANKNIFTY": 30,
        "FINNIFTY": 60,
        "MIDCPNIFTY": 120,
        "SENSEX": 20,
        "BANKEX": 30,
    }
    assert NSE_LOT_SIZES == expected_lots
    assert INDEX_CONFIGS["MIDCPNIFTY"]["strike_step"] == 25
    assert INDEX_CONFIGS["SENSEX"]["exchange"] == "BSE"
    assert INDEX_CONFIGS["BANKEX"]["exchange"] == "BSE"


def test_all_six_indices_portfolio_var_scaling() -> None:
    """Verify 1-lot short straddle VaR scales accurately across FINNIFTY, MIDCPNIFTY, SENSEX, and BANKEX."""
    for sym in ("NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"):
        spec = INDEX_CONFIGS[sym]
        spot = float(spec["fallback_spot"])
        lot = int(spec["lot_size"])
        legs = [
            {"strike": spot, "days_to_expiry": 7, "option_type": "CE", "quantity": -lot, "iv": 0.15},
            {"strike": spot, "days_to_expiry": 7, "option_type": "PE", "quantity": -lot, "iv": 0.15},
        ]
        res = evaluate_portfolio_risk(legs, spot=spot, annual_vol=0.15, confidence_level=0.99)
        assert res["gamma"] < 0.0
        assert res["delta_gamma_var_inr"] > res["delta_normal_var_inr"]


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
    expected_leg = calculate_black76_greeks(
        F=spot,
        K=24200.0,
        T=14.0 / 365.0,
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


def test_black76_atm_symmetry_synthetic_forward_and_iv_solver() -> None:
    """Verify Black-76 ATM symmetry (Call Delta ~0.50, Put Delta ~-0.50, symmetric Vega/Gamma/Theta) & Brent IV."""
    chain_quotes = [
        {"strike_price": 25850.0, "call_ltp": 198.40, "put_ltp": 116.20},
        {"strike_price": 25900.0, "call_ltp": 166.10, "put_ltp": 133.90},
        {"strike_price": 25950.0, "call_ltp": 138.00, "put_ltp": 155.80},
    ]
    # Minimum |C - P| is at 25950 (|138.0 - 155.8| = 17.8 < 32.2 at 25900):
    # F = 25950 + 138.0 - 155.8 = 25932.20
    syn_f = compute_synthetic_future(spot_price=25893.25, strike_quotes=chain_quotes)
    assert syn_f == 25932.20

    # Fallback to spot_price when ATM quotes are missing
    assert compute_synthetic_future(spot_price=25893.25, strike_quotes=[]) == 25893.25

    # Exact ATM on forward (F == K == 25900, T = 5 days, sigma = 14.8%)
    f_atm = 25900.0
    k_atm = 25900.0
    t_years = 5.0 / 365.0
    sigma = 0.148
    ce = calculate_black76_greeks(F=f_atm, K=k_atm, T=t_years, sigma=sigma, option_type="CE")
    pe = calculate_black76_greeks(F=f_atm, K=k_atm, T=t_years, sigma=sigma, option_type="PE")

    assert round(ce["delta"], 2) == 0.50
    assert round(pe["delta"], 2) == -0.50
    expected_disc = math.exp(-0.055 * t_years)
    assert math.isclose(ce["delta"] - pe["delta"], expected_disc, rel_tol=1e-12)
    assert math.isclose(ce["price"], pe["price"], rel_tol=1e-12)
    assert math.isclose(ce["gamma"], pe["gamma"], rel_tol=1e-12)
    assert math.isclose(ce["vega"], pe["vega"], rel_tol=1e-12)
    assert math.isclose(ce["theta"], pe["theta"], rel_tol=1e-12)
    assert ce["theta"] < 0.0
    assert ce["vega"] > 0.0
    assert ce["rho"] < 0.0

    # Exact Merton BSM(S, K, T, r, sigma, q) === Discounted Black-76(F = S*exp((r-q)*T), K, T, sigma, r)
    from app.quant_math import calculate_greeks

    s_test, k_test, t_test, r_test, q_test, sig_test = 25698.90, 25750.0, 14.0 / 365.0, 0.068, 0.012, 0.145
    f_merton = s_test * math.exp((r_test - q_test) * t_test)
    bsm_merton = calculate_greeks(s_test, k_test, t_test, r=r_test, sigma=sig_test, option_type="CE", q=q_test)
    b76_disc = calculate_black76_greeks(f_merton, k_test, t_test, sigma=sig_test, option_type="CE", r=r_test)
    assert math.isclose(bsm_merton["price"], b76_disc["price"], rel_tol=1e-12)

    # Brent Black-76 IV solver round-trips exact sigma and rejects deep ITM <= exp(-r*T)*intrinsic + 0.05
    otm_call_px = black76_price(F=25932.20, K=26100.0, T=t_years, sigma=0.1425, option_type="CE")
    solved_ce = solve_black76_iv(otm_call_px, F=25932.20, K=26100.0, T=t_years, option_type="CE")
    assert solved_ce is not None and math.isclose(solved_ce, 0.1425, abs_tol=1e-6)

    otm_put_px = black76_price(F=25932.20, K=25700.0, T=t_years, sigma=0.1560, option_type="PE")
    solved_pe = solve_black76_iv(otm_put_px, F=25932.20, K=25700.0, T=t_years, option_type="PE")
    assert solved_pe is not None and math.isclose(solved_pe, 0.1560, abs_tol=1e-6)

    # Deep ITM Call priced at or below discounted intrinsic + 0.05 returns None cleanly
    deep_itm_intrinsic = expected_disc * (25932.20 - 25000.0)
    assert solve_black76_iv(deep_itm_intrinsic + 0.02, F=25932.20, K=25000.0, T=t_years, option_type="CE") is None


def test_strategy_payoff_breakevens_stt_convexity_addon_sebi_margin_and_stress_matrix() -> None:
    """Verify multi-leg breakevens (raw & net of STT/brokerage), VaR convexity addon, SEBI margin, & 7x3 stress grid."""
    assert RBI_REPO_RATE == 0.055
    spot = 25800.0
    forward = 25820.0
    t_years = 6.0 / 365.0
    lot = NSE_LOT_SIZES["NIFTY"]  # 65

    # 1. Bull Call Spread: BUY 25800 CE @ 180, SELL 26000 CE @ 80 (Net debit = 100/u = ₹6,500)
    # Live LTPs moved to 195 and 85 -> Unrealized MTM = (195-180)*65 + (85-80)*(-65) = +975 - 325 = +₹650
    bull_call_legs = [
        {
            "strike": 25800.0,
            "option_type": "CE",
            "signed_qty": lot,
            "entry_price": 180.0,
            "live_ltp": 195.0,
            "iv": 0.145,
        },
        {
            "strike": 26000.0,
            "option_type": "CE",
            "signed_qty": -lot,
            "entry_price": 80.0,
            "live_ltp": 85.0,
            "iv": 0.140,
        },
    ]
    spread_res = calculate_strategy_payoff_and_risk(
        legs=bull_call_legs,
        spot=spot,
        forward=forward,
        T=t_years,
        confidence_level=0.99,
        annual_vol=0.145,
    )
    assert spread_res["unrealized_mtm_pnl"] == 650.0
    # Raw max profit = (200 - 100) * 65 = +6500; Raw max loss = -100 * 65 = -6500; Raw BEP = 25900.0
    assert math.isclose(spread_res["max_profit"], 6500.0, abs_tol=1e-2)
    assert math.isclose(spread_res["max_loss"], -6500.0, abs_tol=1e-2)
    assert spread_res["unlimited_profit"] is False
    assert spread_res["unlimited_loss"] is False
    assert len(spread_res["breakeven_points"]) == 1
    assert math.isclose(spread_res["breakeven_points"][0], 25900.0, abs_tol=0.05)

    # Complete statutory breakdown: STT (0.15% sell) + NSE (0.03503%) + SEBI (₹10/Cr) + Stamp (0.003% buy) + Brokerage + 18% GST
    buy_turnover = 180.0 * 65
    sell_turnover = 80.0 * 65
    tot_turnover = buy_turnover + sell_turnover
    expected_stt = round(sell_turnover * 0.0015, 2)
    expected_nse_txn = round(tot_turnover * 0.0003503, 2)
    expected_sebi = round(tot_turnover * 0.000001, 2)
    expected_stamp = round(buy_turnover * 0.00003, 2)
    expected_brok = 40.0
    expected_gst = round(0.18 * (40.0 + tot_turnover * 0.0003503 + tot_turnover * 0.000001), 2)
    assert spread_res["sell_stt_inr"] == expected_stt
    assert spread_res["nse_txn_charges_inr"] == expected_nse_txn
    assert spread_res["sebi_turnover_fee_inr"] == expected_sebi
    assert spread_res["stamp_duty_inr"] == expected_stamp
    assert spread_res["brokerage_inr"] == expected_brok
    assert spread_res["gst_inr"] == expected_gst
    assert spread_res["total_statutory_costs"] > expected_stt + expected_brok
    # Net BEP shifts higher by total_statutory_costs / 65
    expected_net_bep = 25900.0 + (spread_res["total_statutory_costs"] / 65.0)
    assert math.isclose(spread_res["net_breakeven_points"][0], expected_net_bep, abs_tol=0.05)
    assert spread_res["upfront_buyer_premium"] == 180.0 * 65

    # 2. Short 1-Lot ATM Straddle: verify 95% vs 99% VaR, positive gamma_var_addon, expiry ELM, & 7x3 Stress Matrix
    straddle_legs = [
        {
            "strike": 25800.0,
            "option_type": "CE",
            "signed_qty": -lot,
            "entry_price": 175.0,
            "live_ltp": 175.0,
            "iv": 0.148,
        },
        {
            "strike": 25800.0,
            "option_type": "PE",
            "signed_qty": -lot,
            "entry_price": 165.0,
            "live_ltp": 165.0,
            "iv": 0.148,
        },
    ]
    var_95 = calculate_strategy_payoff_and_risk(
        legs=straddle_legs,
        spot=spot,
        forward=25800.0,
        T=t_years,
        confidence_level=0.95,
        annual_vol=0.148,
        is_expiry_day=False,
    )
    var_99_exp = calculate_strategy_payoff_and_risk(
        legs=straddle_legs,
        spot=spot,
        forward=25800.0,
        T=t_years,
        confidence_level=0.99,
        annual_vol=0.148,
        is_expiry_day=True,
    )
    assert var_95["net_gamma"] < 0.0
    assert var_95["gamma_var_addon"] > 0.0
    assert var_95["delta_gamma_var"] > var_95["delta_normal_var"]
    assert var_95["full_reval_var"] > var_95["delta_normal_var"]
    assert var_99_exp["delta_gamma_var"] > var_95["delta_gamma_var"]
    assert var_99_exp["full_reval_var"] > var_95["full_reval_var"]
    # Short Straddle margin recognizes opposing-leg offset (~1.40x single naked leg, strictly < 2.0x naked leg)
    single_naked_ce = calculate_strategy_payoff_and_risk(
        legs=[straddle_legs[0]],
        spot=spot,
        forward=25800.0,
        T=t_years,
        confidence_level=0.95,
        annual_vol=0.148,
        is_expiry_day=False,
    )
    assert single_naked_ce["estimated_nse_margin"] < var_95["estimated_nse_margin"] < single_naked_ce["estimated_nse_margin"] * 1.55
    # Expiry-day NSE margin (14% SPAN + 4% ELM) strictly exceeds normal-day margin (12% SPAN + 2% ELM)
    assert var_99_exp["estimated_nse_margin"] > var_95["estimated_nse_margin"]
    assert var_99_exp["estimated_sebi_margin"] > var_95["estimated_sebi_margin"]

    # Two breakevens on Short Straddle (25800 - 340 = 25460, 25800 + 340 = 26140), tightened by STT + brokerage
    assert len(var_95["breakeven_points"]) == 2
    assert math.isclose(var_95["breakeven_points"][0], 25460.0, abs_tol=0.1)
    assert math.isclose(var_95["breakeven_points"][1], 26140.0, abs_tol=0.1)
    assert var_95["net_breakeven_points"][0] > var_95["breakeven_points"][0]
    assert var_95["net_breakeven_points"][1] < var_95["breakeven_points"][1]

    # 2D Stress Matrix: 3 IV rows (-4.0, 0.0, +4.0) x 7 Spot columns (-3%..+3%)
    matrix = var_95["stress_matrix"]
    assert len(matrix) == 3
    assert [row["iv_shock_pts"] for row in matrix] == [-4.0, 0.0, 4.0]
    for row in matrix:
        assert len(row["cells"]) == 7
    # At (0% spot, 0.0 IV), P&L equals unrealized_mtm_pnl (0.0); +4% IV spike hurts short straddle; -4% IV crush helps
    pnl_neg_iv = matrix[0]["cells"][3]["pnl_inr"]  # -4.0% IV, 0% spot
    pnl_zero = matrix[1]["cells"][3]["pnl_inr"]    #  0.0% IV, 0% spot
    pnl_pos_iv = matrix[2]["cells"][3]["pnl_inr"]  # +4.0% IV, 0% spot
    assert pnl_zero == 0.0
    assert pnl_neg_iv > 0.0
    assert pnl_pos_iv < 0.0
    # Large ±3% spot tail shock hurts short straddle at constant IV
    assert matrix[1]["cells"][0]["pnl_inr"] < 0.0
    assert matrix[1]["cells"][6]["pnl_inr"] < 0.0

    # 3. FastAPI /risk/strategy-payoff & /pricing/greeks (5.50% BSM inspection mode) round-trip
    client = TestClient(app)
    api_resp = client.post(
        "/risk/strategy-payoff",
        json={
            "spot": spot,
            "forward": 25800.0,
            "T": t_years,
            "confidence_level": 0.99,
            "annual_vol": 0.148,
            "legs": straddle_legs,
        },
    )
    assert api_resp.status_code == 200
    api_data = api_resp.json()
    assert api_data["gamma_var_addon"] > 0.0
    assert len(api_data["stress_matrix"]) == 3

    bsm_resp = client.post(
        "/pricing/greeks",
        json={
            "spot": spot,
            "strike": 25800.0,
            "days_to_expiry": 6,
            "volatility": 0.148,
            "pricing_model": "bsm",
            "option_type": "CE",
        },
    )
    assert bsm_resp.status_code == 200
    assert bsm_resp.json()["rho"] > 0.0


def test_black_scholes_vs_merton_bsm_and_ce_pe_separation() -> None:
    """Verify Standard Black-Scholes (q=0) != Merton BSM (q>0) and CE != PE across engine and API."""
    s = 25698.90
    k = 25900.0
    t = 4.0 / 365.0
    r = 0.068
    q = 0.012
    sigma = 0.1292

    bs_ce = calculate_black_scholes(s, k, t, r, sigma, "CE")
    bs_pe = calculate_black_scholes(s, k, t, r, sigma, "PE")
    merton_ce = calculate_merton_bsm(s, k, t, r, q, sigma, "CE")
    merton_pe = calculate_merton_bsm(s, k, t, r, q, sigma, "PE")

    # Standard Black-Scholes (q=0) must differ from Merton BSM (q>0) for both Call and Put
    assert bs_ce != merton_ce
    assert bs_pe != merton_pe
    assert bs_ce["price"] > merton_ce["price"]
    assert merton_pe["price"] > bs_pe["price"]

    # CE != PE for both Standard Black-Scholes and Merton BSM
    assert bs_ce != bs_pe
    assert bs_ce["price"] != bs_pe["price"]
    assert merton_ce != merton_pe
    assert merton_ce["price"] != merton_pe["price"]

    # Textbook Put-Call Parity holds exactly for each model
    assert math.isclose(
        bs_ce["price"] - bs_pe["price"],
        s - k * math.exp(-r * t),
        rel_tol=1e-12,
    )
    assert math.isclose(
        merton_ce["price"] - merton_pe["price"],
        s * math.exp(-q * t) - k * math.exp(-r * t),
        rel_tol=1e-12,
    )

    # FastAPI /pricing/greeks keeps sigma fixed and produces distinct outputs across toggles
    client = TestClient(app)
    api_bs_ce = client.post(
        "/pricing/greeks",
        json={
            "spot": s,
            "strike": k,
            "days_to_expiry": 4.0,
            "risk_free_rate": r,
            "volatility": sigma,
            "pricing_model": "black_scholes",
            "option_type": "CE",
        },
    ).json()
    api_merton_ce = client.post(
        "/pricing/greeks",
        json={
            "spot": s,
            "strike": k,
            "days_to_expiry": 4.0,
            "risk_free_rate": r,
            "dividend_yield": q,
            "volatility": sigma,
            "pricing_model": "merton_bsm",
            "option_type": "CE",
        },
    ).json()
    api_merton_pe = client.post(
        "/pricing/greeks",
        json={
            "spot": s,
            "strike": k,
            "days_to_expiry": 4.0,
            "risk_free_rate": r,
            "dividend_yield": q,
            "volatility": sigma,
            "pricing_model": "merton_bsm",
            "option_type": "PE",
        },
    ).json()

    assert math.isclose(api_bs_ce["price"], bs_ce["price"], rel_tol=1e-12)
    assert math.isclose(api_merton_ce["price"], merton_ce["price"], rel_tol=1e-12)
    assert math.isclose(api_merton_pe["price"], merton_pe["price"], rel_tol=1e-12)
    assert api_bs_ce["price"] != api_merton_ce["price"]
    assert api_merton_ce["price"] != api_merton_pe["price"]


def test_long_put_analytical_max_profit_at_zero_spot() -> None:
    """Verify Long 25,750 PE (1 lot = 65u, entry ₹96.50) evaluates exact max_profit at S = 0 (₹16.67 L)."""
    res = calculate_strategy_payoff_and_risk(
        legs=[
            {
                "strike": 25750.0,
                "option_type": "PE",
                "signed_qty": 65,
                "entry_price": 96.50,
                "live_ltp": 96.50,
                "iv": 0.125,
            }
        ],
        spot=25728.55,
        forward=25773.00,
        T=4.0 / 365.0,
        confidence_level=0.99,
        annual_vol=0.125,
    )

    expected_raw_max_profit = (25750.0 - 96.50) * 65.0
    assert res["unlimited_profit"] is False
    assert res["unlimited_loss"] is False
    assert math.isclose(res["max_profit"], expected_raw_max_profit, abs_tol=1e-2)
    assert math.isclose(res["total_statutory_costs"], 26.39, abs_tol=1e-2)
    assert math.isclose(
        res["net_max_profit"],
        expected_raw_max_profit - res["total_statutory_costs"],
        abs_tol=0.05,
    )
    assert round(res["net_max_profit"] / 1e5, 2) == 16.67
    assert math.isclose(res["max_loss"], -96.50 * 65.0, abs_tol=1e-2)
    assert len(res["net_breakeven_points"]) == 1
    assert math.isclose(
        res["net_breakeven_points"][0],
        25750.0 - 96.50 - (res["total_statutory_costs"] / 65.0),
        abs_tol=0.05,
    )




