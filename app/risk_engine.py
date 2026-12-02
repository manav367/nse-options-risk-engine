"""Portfolio risk aggregation, Greeks roll-up, and Value-at-Risk (VaR) engine.

Calibrated for November 2026 NSE & BSE equity index option contract specifications
(NIFTY=65, BANKNIFTY=30, FINNIFTY=60, MIDCPNIFTY=120, SENSEX=20, BANKEX=30).
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import Any

from pydantic import BaseModel, Field
from scipy.stats import norm

from app.database import compute_exact_time_to_expiry_years
from app.index_config import INDEX_CONFIGS
from app.quant_math import (
    DEFAULT_RISK_FREE_RATE,
    OptionType,
    black76_price,
    calculate_black76_greeks,
    calculate_greeks,
    compute_synthetic_future,
    solve_black76_iv,
)

TRADING_DAYS_PER_YEAR: float = 252.0
CALENDAR_DAYS_PER_YEAR: float = 365.0
DEFAULT_ANNUAL_VOL: float = 0.145
DEFAULT_CONFIDENCE_LEVEL: float = 0.99
RBI_REPO_RATE: float = 0.055  # 5.50% RBI repo benchmark reference for BSM inspection mode
OPTION_SELL_STT_RATE: float = 0.0015  # 0.15% STT on sell-side option premium
BROKERAGE_PER_ORDER_INR: float = 20.0  # Standard ₹20 flat brokerage per executed order
STRESS_SPOT_SHOCKS: tuple[float, ...] = (-0.03, -0.02, -0.01, 0.0, 0.01, 0.02, 0.03)
STRESS_IV_SHOCKS: tuple[float, ...] = (-4.0, 0.0, 4.0)

# November 2026 NSE & BSE index derivatives lot sizes pulled from centralized INDEX_CONFIGS
NSE_LOT_SIZES: dict[str, int] = {
    sym: int(spec["lot_size"]) for sym, spec in INDEX_CONFIGS.items()
}


class OptionPosition(BaseModel):
    """Single European index option position leg."""

    symbol: str = Field(default="NIFTY", examples=["NIFTY", "BANKNIFTY"])
    spot: float | None = Field(default=None, gt=0, description="Optional underlying spot override")
    strike: float = Field(..., gt=0, description="Option strike price")
    expiry_date: str | None = Field(default=None, description="Optional NSE/BSE expiry date string")
    days_to_expiry: float | None = Field(default=None, ge=0, description="Calendar days to expiry")
    time_to_expiry: float | None = Field(default=None, ge=0, description="Time to expiry in years")
    risk_free_rate: float = Field(default=DEFAULT_RISK_FREE_RATE)
    volatility: float | None = Field(default=None, gt=0, description="Annualized volatility")
    iv: float | None = Field(default=None, ge=0, description="Optional implied volatility override")
    option_type: OptionType
    quantity: int | float = Field(
        ...,
        description="Signed unit quantity (+ long, - short; 2026 NSE lots: NIFTY=65, BANKNIFTY=30)",
    )


class PortfolioRiskSummary(BaseModel):
    """Aggregated portfolio mark-to-market valuation, net Greeks, and 1-day VaR metrics."""

    spot: float
    mtm_value_inr: float
    delta: float
    gamma: float
    theta_daily_inr: float
    vega_1pct_inr: float
    rho_1pct_inr: float
    daily_vol: float
    expected_shock: float
    confidence_level: float
    delta_normal_var_inr: float
    delta_gamma_var_inr: float


def _extract_leg_parameters(
    pos: Mapping[str, Any] | OptionPosition,
    default_vol: float,
) -> tuple[float, float, OptionType, float, float]:
    """Extract (strike, time_to_expiry_years, option_type, quantity, sigma) from a position."""
    if isinstance(pos, OptionPosition):
        strike = float(pos.strike)
        if pos.expiry_date:
            time_to_expiry = compute_exact_time_to_expiry_years(pos.expiry_date)
        elif pos.time_to_expiry is not None:
            time_to_expiry = float(pos.time_to_expiry)
        elif pos.days_to_expiry is not None:
            seconds = max(float(pos.days_to_expiry) * 86400.0, 60.0) if float(pos.days_to_expiry) > 0 else 0.0
            time_to_expiry = seconds / (CALENDAR_DAYS_PER_YEAR * 86400.0)
        else:
            raise ValueError("Position must specify 'expiry_date', 'days_to_expiry', or 'time_to_expiry'.")

        option_type: OptionType = pos.option_type
        quantity = float(pos.quantity)
        if pos.iv is not None:
            sigma = float(pos.iv)
        elif pos.volatility is not None:
            sigma = float(pos.volatility)
        else:
            sigma = default_vol
        return strike, time_to_expiry, option_type, quantity, sigma

    if not isinstance(pos, Mapping):
        raise TypeError(f"Expected position dict or OptionPosition, got {type(pos).__name__}.")

    if "strike" not in pos:
        raise ValueError("Position dictionary is missing required key 'strike'.")
    if "option_type" not in pos:
        raise ValueError("Position dictionary is missing required key 'option_type'.")
    if "quantity" not in pos:
        raise ValueError("Position dictionary is missing required key 'quantity'.")

    strike = float(pos["strike"])
    if pos.get("expiry_date"):
        time_to_expiry = compute_exact_time_to_expiry_years(str(pos["expiry_date"]))
    elif "time_to_expiry" in pos and pos["time_to_expiry"] is not None:
        time_to_expiry = float(pos["time_to_expiry"])
    elif "days_to_expiry" in pos and pos["days_to_expiry"] is not None:
        raw_dte = float(pos["days_to_expiry"])
        seconds = max(raw_dte * 86400.0, 60.0) if raw_dte > 0 else 0.0
        time_to_expiry = seconds / (CALENDAR_DAYS_PER_YEAR * 86400.0)
    else:
        raise ValueError("Position dictionary must contain 'days_to_expiry' or 'expiry_date'.")

    option_type = pos["option_type"]
    quantity = float(pos["quantity"])

    raw_iv = pos.get("iv")
    if raw_iv is not None:
        sigma = float(raw_iv)
    elif pos.get("volatility") is not None:
        sigma = float(pos["volatility"])
    else:
        sigma = default_vol

    return strike, time_to_expiry, option_type, quantity, sigma


def _resolve_spot(
    positions: Sequence[Mapping[str, Any] | OptionPosition],
    spot: float | None,
) -> float:
    """Resolve and validate underlying index spot price."""
    if spot is not None:
        spot_val = float(spot)
        if spot_val <= 0.0:
            raise ValueError(f"Spot price must be strictly positive, got {spot_val}.")
        return spot_val

    for pos in positions:
        if isinstance(pos, OptionPosition) and pos.spot is not None:
            if pos.spot <= 0.0:
                raise ValueError(f"Spot price must be strictly positive, got {pos.spot}.")
            return float(pos.spot)
        if isinstance(pos, Mapping) and pos.get("spot") is not None:
            candidate = float(pos["spot"])
            if candidate <= 0.0:
                raise ValueError(f"Spot price must be strictly positive, got {candidate}.")
            return candidate

    if len(positions) == 0:
        return 0.0

    raise ValueError("Underlying 'spot' price must be provided and strictly positive.")


def evaluate_portfolio_risk(
    positions: Sequence[Mapping[str, Any] | OptionPosition],
    spot: float | None = None,
    risk_free_rate: float = DEFAULT_RISK_FREE_RATE,
    annual_vol: float = DEFAULT_ANNUAL_VOL,
    confidence_level: float = DEFAULT_CONFIDENCE_LEVEL,
    synthetic_future: float | None = None,
) -> dict[str, float]:
    """Evaluate portfolio mark-to-market INR value, net Black-76 Greeks, and 1-day parametric VaR."""
    _ = risk_free_rate
    if annual_vol < 0.0:
        raise ValueError(f"annual_vol cannot be negative, got {annual_vol}.")
    if not (0.0 < confidence_level < 1.0):
        raise ValueError(f"confidence_level must be strictly between 0 and 1, got {confidence_level}.")

    spot_val = _resolve_spot(positions, spot)
    forward_val = (
        float(synthetic_future)
        if synthetic_future is not None and float(synthetic_future) > 0.0
        else spot_val
    )

    mtm_value_inr = 0.0
    net_delta = 0.0
    net_gamma = 0.0
    theta_daily_inr = 0.0
    vega_1pct_inr = 0.0
    rho_1pct_inr = 0.0

    for pos in positions:
        strike, time_to_expiry, option_type, quantity, sigma = _extract_leg_parameters(
            pos, default_vol=annual_vol
        )
        greeks = calculate_black76_greeks(
            F=forward_val,
            K=strike,
            T=time_to_expiry,
            sigma=sigma,
            option_type=option_type,
        )
        mtm_value_inr += greeks["price"] * quantity
        net_delta += greeks["delta"] * quantity
        net_gamma += greeks["gamma"] * quantity
        theta_daily_inr += greeks["theta"] * quantity
        vega_1pct_inr += greeks["vega"] * quantity
        rho_1pct_inr += greeks["rho"] * quantity

    daily_vol = float(annual_vol) / math.sqrt(TRADING_DAYS_PER_YEAR)
    z_score = abs(float(norm.ppf(confidence_level)))
    expected_shock = spot_val * daily_vol * z_score

    delta_normal_var_inr = abs(net_delta) * expected_shock

    pnl_up = net_delta * expected_shock + 0.5 * net_gamma * (expected_shock**2)
    pnl_down = net_delta * (-expected_shock) + 0.5 * net_gamma * ((-expected_shock) ** 2)
    delta_gamma_var_inr = max(0.0, -pnl_up, -pnl_down)

    return {
        "spot": float(spot_val),
        "mtm_value_inr": float(mtm_value_inr),
        "delta": float(net_delta),
        "gamma": float(net_gamma),
        "theta_daily_inr": float(theta_daily_inr),
        "vega_1pct_inr": float(vega_1pct_inr),
        "rho_1pct_inr": float(rho_1pct_inr),
        "daily_vol": float(daily_vol),
        "expected_shock": float(expected_shock),
        "confidence_level": float(confidence_level),
        "delta_normal_var_inr": float(delta_normal_var_inr),
        "delta_gamma_var_inr": float(delta_gamma_var_inr),
    }


def _find_zero_crossings(xs: Sequence[float], ys: Sequence[float]) -> list[float]:
    """Find sorted unique linear zero-crossing points across a dense sorted grid."""
    roots: list[float] = []
    n = min(len(xs), len(ys))
    for i in range(n - 1):
        x0, x1 = xs[i], xs[i + 1]
        y0, y1 = ys[i], ys[i + 1]
        if x1 <= x0:
            continue
        if abs(y0) <= 1e-9:
            roots.append(round(x0, 2))
        elif (y0 < 0.0 < y1) or (y0 > 0.0 > y1):
            frac = -y0 / (y1 - y0)
            root = round(x0 + frac * (x1 - x0), 2)
            roots.append(root)
    if n > 0 and abs(ys[n - 1]) <= 1e-9:
        roots.append(round(xs[n - 1], 2))

    deduped: list[float] = []
    for r_val in sorted(roots):
        if not deduped or abs(r_val - deduped[-1]) > 0.5:
            deduped.append(r_val)
    return deduped


def calculate_strategy_payoff_and_risk(
    legs: Sequence[Mapping[str, Any] | OptionPosition],
    spot: float,
    forward: float | None = None,
    T: float | None = None,
    confidence_level: float = DEFAULT_CONFIDENCE_LEVEL,
    daily_vol: float | None = None,
    annual_vol: float = DEFAULT_ANNUAL_VOL,
    expiry_date: str | None = None,
    is_expiry_day: bool | None = None,
) -> dict[str, Any]:
    """Unified Black-76 multi-leg strategy payoff, MTM P&L, VaR, 2D stress matrix, & 2026 SEBI margin engine.

    Args:
        legs: Sequence of option leg dicts or ``OptionPosition`` models. Each leg supports
            ``strike``, ``option_type`` (``CE``/``PE``), ``signed_qty`` (or ``quantity``),
            optional ``entry_price``, optional ``live_ltp``, and optional ``iv``.
        spot: Current underlying index spot price (must be > 0).
        forward: Synthetic futures price ``F = K_atm + C_atm - P_atm`` (defaults to ``spot``).
        T: Minute-accurate time to expiry in years anchored to 15:30:00 IST on expiry day.
        confidence_level: Parametric VaR confidence level (e.g. ``0.95`` or ``0.99``).
        daily_vol: Optional 1-day underlying return volatility override (decimal).
        annual_vol: Fallback annualized implied volatility (decimal, default ``0.145``).
        expiry_date: Optional expiry date string to derive ``T`` when ``T`` is omitted.
        is_expiry_day: Optional override for SEBI expiry-day ELM surcharge (``+4%`` ELM).
    """
    spot_val = float(spot)
    if spot_val <= 0.0:
        raise ValueError(f"Spot price must be strictly positive, got {spot_val}.")
    if not (0.0 < confidence_level < 1.0):
        raise ValueError(f"confidence_level must be strictly between 0 and 1, got {confidence_level}.")
    if annual_vol < 0.0:
        raise ValueError(f"annual_vol cannot be negative, got {annual_vol}.")

    forward_val = (
        float(forward)
        if forward is not None and float(forward) > 0.0
        else spot_val
    )
    forward_basis = forward_val - spot_val

    if T is not None:
        base_t = max(float(T), 0.0)
    elif expiry_date:
        base_t = compute_exact_time_to_expiry_years(expiry_date)
    else:
        base_t = 7.0 / CALENDAR_DAYS_PER_YEAR

    expiry_day_flag = (
        bool(is_expiry_day)
        if is_expiry_day is not None
        else (base_t <= (1.0 / CALENDAR_DAYS_PER_YEAR + 1e-6))
    )

    parsed_legs: list[dict[str, Any]] = []
    leg_ivs: list[float] = []

    for raw_leg in legs:
        if isinstance(raw_leg, OptionPosition):
            leg_map: Mapping[str, Any] = raw_leg.model_dump()
        elif isinstance(raw_leg, Mapping):
            leg_map = raw_leg
        else:
            raise TypeError(f"Expected leg dict or OptionPosition, got {type(raw_leg).__name__}.")

        strike = float(leg_map["strike"])
        if strike <= 0.0:
            raise ValueError(f"Leg strike must be strictly positive, got {strike}.")

        raw_opt = str(leg_map.get("option_type") or leg_map.get("type") or "CE").strip().upper()
        if raw_opt not in ("CE", "PE"):
            raise ValueError(f"Unsupported option_type '{raw_opt}'. Expected 'CE' or 'PE'.")
        opt_type: OptionType = "CE" if raw_opt == "CE" else "PE"

        if "signed_qty" in leg_map and leg_map["signed_qty"] is not None:
            signed_qty = float(leg_map["signed_qty"])
        elif "quantity" in leg_map and leg_map["quantity"] is not None:
            signed_qty = float(leg_map["quantity"])
        elif "lots" in leg_map and leg_map["lots"] is not None:
            lot_sz = float(leg_map.get("lot_size") or 65.0)
            side_str = str(leg_map.get("side") or "BUY").strip().upper()
            sign = -1.0 if side_str in ("SELL", "SHORT", "S") else 1.0
            signed_qty = sign * abs(float(leg_map["lots"])) * lot_sz
        else:
            raise ValueError("Leg must provide 'signed_qty', 'quantity', or 'lots'.")

        if abs(signed_qty) <= 1e-12:
            continue

        if T is not None:
            leg_t = base_t
        elif leg_map.get("time_to_expiry") is not None:
            leg_t = max(float(leg_map["time_to_expiry"]), 0.0)
        elif leg_map.get("expiry_date"):
            leg_t = compute_exact_time_to_expiry_years(str(leg_map["expiry_date"]))
        elif leg_map.get("days_to_expiry") is not None:
            raw_dte = float(leg_map["days_to_expiry"])
            leg_t = (
                max(raw_dte * 86400.0, 60.0) / (CALENDAR_DAYS_PER_YEAR * 86400.0)
                if raw_dte > 0.0
                else 0.0
            )
        else:
            leg_t = base_t

        raw_sigma = leg_map.get("iv") if leg_map.get("iv") is not None else leg_map.get("volatility")
        raw_live_ltp = leg_map.get("live_ltp")
        live_ltp_in = float(raw_live_ltp) if raw_live_ltp is not None and float(raw_live_ltp) > 0.0 else None

        if raw_sigma is not None and float(raw_sigma) > 0.0:
            leg_sigma = float(raw_sigma)
        elif live_ltp_in is not None and leg_t > 0.0:
            solved = solve_black76_iv(live_ltp_in, forward_val, strike, leg_t, opt_type)
            leg_sigma = float(solved) if solved is not None else float(annual_vol)
        else:
            leg_sigma = float(annual_vol)

        greeks = calculate_black76_greeks(
            F=forward_val,
            K=strike,
            T=leg_t,
            sigma=leg_sigma,
            option_type=opt_type,
        )
        theo_price = float(greeks["price"])
        live_ltp = round(live_ltp_in, 2) if live_ltp_in is not None else round(theo_price, 2)

        raw_entry = leg_map.get("entry_price")
        entry_price = (
            round(float(raw_entry), 2)
            if raw_entry is not None and float(raw_entry) >= 0.0
            else live_ltp
        )
        leg_mtm_pnl = (live_ltp - entry_price) * signed_qty

        leg_ivs.append(leg_sigma)
        parsed_legs.append(
            {
                "strike": strike,
                "option_type": opt_type,
                "signed_qty": signed_qty,
                "entry_price": entry_price,
                "live_ltp": live_ltp,
                "theo_price": theo_price,
                "iv": leg_sigma,
                "T": leg_t,
                "delta": float(greeks["delta"]),
                "gamma": float(greeks["gamma"]),
                "theta": float(greeks["theta"]),
                "vega": float(greeks["vega"]),
                "leg_mtm_pnl": round(leg_mtm_pnl, 2),
            }
        )

    net_delta = sum(l["delta"] * l["signed_qty"] for l in parsed_legs)
    net_gamma = sum(l["gamma"] * l["signed_qty"] for l in parsed_legs)
    net_theta_daily = sum(l["theta"] * l["signed_qty"] for l in parsed_legs)
    net_vega = sum(l["vega"] * l["signed_qty"] for l in parsed_legs)
    unrealized_mtm_pnl = sum((l["live_ltp"] - l["entry_price"]) * l["signed_qty"] for l in parsed_legs)
    mtm_value_inr = sum(l["live_ltp"] * l["signed_qty"] for l in parsed_legs)

    # Statutory Costs & Estimated 2026 SEBI Short Index Margin
    upfront_buyer_premium = sum(
        l["entry_price"] * l["signed_qty"] for l in parsed_legs if l["signed_qty"] > 0.0
    )
    short_premium_collected = sum(
        l["entry_price"] * abs(l["signed_qty"]) for l in parsed_legs if l["signed_qty"] < 0.0
    )
    sell_stt_inr = sum(
        l["entry_price"] * abs(l["signed_qty"]) * OPTION_SELL_STT_RATE
        for l in parsed_legs
        if l["signed_qty"] < 0.0
    )
    brokerage_inr = BROKERAGE_PER_ORDER_INR * float(len(parsed_legs))
    total_statutory_costs = sell_stt_inr + brokerage_inr

    # SPAN (~12% notional) + ELM (2% normal, rising +4% on expiry day; spread offset when hedged)
    span_rate = 0.14 if expiry_day_flag else 0.12
    elm_rate = 0.04 if expiry_day_flag else 0.02

    short_ce_legs = [l for l in parsed_legs if l["option_type"] == "CE" and l["signed_qty"] < 0.0]
    long_ce_legs = [l for l in parsed_legs if l["option_type"] == "CE" and l["signed_qty"] > 0.0]
    short_pe_legs = [l for l in parsed_legs if l["option_type"] == "PE" and l["signed_qty"] < 0.0]
    long_pe_legs = [l for l in parsed_legs if l["option_type"] == "PE" and l["signed_qty"] > 0.0]

    short_ce_qty = sum(abs(l["signed_qty"]) for l in short_ce_legs)
    long_ce_qty = sum(l["signed_qty"] for l in long_ce_legs)
    short_pe_qty = sum(abs(l["signed_qty"]) for l in short_pe_legs)
    long_pe_qty = sum(l["signed_qty"] for l in long_pe_legs)

    naked_ce_qty = max(0.0, short_ce_qty - long_ce_qty)
    hedged_ce_qty = min(short_ce_qty, long_ce_qty)
    naked_pe_qty = max(0.0, short_pe_qty - long_pe_qty)
    hedged_pe_qty = min(short_pe_qty, long_pe_qty)

    # Naked short SPAN (opposing short leg receives standard SPAN portfolio offset) + ELM on short notional
    primary_naked_qty = max(naked_ce_qty, naked_pe_qty)
    secondary_naked_qty = min(naked_ce_qty, naked_pe_qty)
    naked_span_inr = spot_val * (primary_naked_qty * span_rate + secondary_naked_qty * span_rate * 0.35)
    naked_elm_inr = spot_val * (naked_ce_qty + naked_pe_qty) * elm_rate

    # Hedged credit/iron-condor spread margin: strike spread risk + ELM on short leg
    ce_spread_width = 0.0
    if hedged_ce_qty > 0.0 and short_ce_legs and long_ce_legs:
        min_short_ce_k = min(l["strike"] for l in short_ce_legs)
        max_long_ce_k = max(l["strike"] for l in long_ce_legs)
        ce_spread_width = max(0.0, max_long_ce_k - min_short_ce_k)
    pe_spread_width = 0.0
    if hedged_pe_qty > 0.0 and short_pe_legs and long_pe_legs:
        max_short_pe_k = max(l["strike"] for l in short_pe_legs)
        min_long_pe_k = min(l["strike"] for l in long_pe_legs)
        pe_spread_width = max(0.0, max_short_pe_k - min_long_pe_k)

    hedged_margin_inr = (
        hedged_ce_qty * ce_spread_width
        + hedged_pe_qty * pe_spread_width
        + spot_val * (hedged_ce_qty + hedged_pe_qty) * elm_rate
    )
    short_margin_inr = naked_span_inr + naked_elm_inr + hedged_margin_inr
    estimated_sebi_margin = short_margin_inr + upfront_buyer_premium

    # Volatility & Parametric 1D Delta-Normal vs Delta-Gamma VaR
    eff_annual_vol = (
        float(annual_vol)
        if annual_vol > 0.0
        else (sum(leg_ivs) / len(leg_ivs) if leg_ivs else DEFAULT_ANNUAL_VOL)
    )
    eff_daily_vol = (
        float(daily_vol)
        if daily_vol is not None and float(daily_vol) > 0.0
        else eff_annual_vol / math.sqrt(TRADING_DAYS_PER_YEAR)
    )
    z_score = abs(float(norm.ppf(confidence_level)))
    expected_shock = spot_val * eff_daily_vol * z_score

    delta_normal_var = abs(net_delta) * expected_shock
    pnl_up = net_delta * expected_shock + 0.5 * net_gamma * (expected_shock**2)
    pnl_down = net_delta * (-expected_shock) + 0.5 * net_gamma * (expected_shock**2)
    delta_gamma_var = max(0.0, -pnl_up, -pnl_down)
    gamma_var_addon = delta_gamma_var - delta_normal_var

    expected_move_1sigma = spot_val * eff_annual_vol * math.sqrt(max(base_t, 0.0))

    # Dense ±12% Spot Grid (+ exact strike kinks) for Max Profit, Max Loss, & Breakevens
    min_grid = spot_val * 0.88
    max_grid = spot_val * 1.12
    dense_steps = 480
    step_size = (max_grid - min_grid) / float(dense_steps)
    raw_grid_pts = [min_grid + i * step_size for i in range(dense_steps + 1)]
    strike_pts = [l["strike"] for l in parsed_legs if min_grid <= l["strike"] <= max_grid]
    dense_spots = sorted({round(x, 4) for x in [*raw_grid_pts, spot_val, *strike_pts]})

    def _expiry_raw_pnl(s_val: float) -> float:
        total = 0.0
        for l in parsed_legs:
            intrinsic = (
                max(s_val - l["strike"], 0.0)
                if l["option_type"] == "CE"
                else max(l["strike"] - s_val, 0.0)
            )
            total += (intrinsic - l["entry_price"]) * l["signed_qty"]
        return total

    def _t0_mtm_pnl(s_val: float) -> float:
        f_shifted = max(1.0, s_val + forward_basis)
        total = 0.0
        for l in parsed_legs:
            sim_px = black76_price(
                F=f_shifted,
                K=l["strike"],
                T=l["T"],
                sigma=l["iv"],
                option_type=l["option_type"],
            )
            shocked_ltp = max(0.0, l["live_ltp"] + (sim_px - l["theo_price"]))
            total += (shocked_ltp - l["entry_price"]) * l["signed_qty"]
        return total

    if parsed_legs:
        raw_pnls = [_expiry_raw_pnl(s_pt) for s_pt in dense_spots]
        net_pnls = [val - total_statutory_costs for val in raw_pnls]
        max_profit = max(raw_pnls)
        max_loss = min(raw_pnls)
        net_max_profit = max(net_pnls)
        net_max_loss = min(net_pnls)
        breakeven_points = _find_zero_crossings(dense_spots, raw_pnls)
        net_breakeven_points = _find_zero_crossings(dense_spots, net_pnls)

        # Asymptotic slope check as S -> +inf for unlimited upside/downside flag
        upside_slope = sum(l["signed_qty"] for l in parsed_legs if l["option_type"] == "CE")
        unlimited_profit = upside_slope > 1e-9
        unlimited_loss = upside_slope < -1e-9
    else:
        max_profit = 0.0
        max_loss = 0.0
        net_max_profit = 0.0
        net_max_loss = 0.0
        breakeven_points = []
        net_breakeven_points = []
        unlimited_profit = False
        unlimited_loss = False

    # 97-point chart series across ±12% spot for smooth Recharts payoff + T+0 rendering
    chart_steps = 96
    chart_step_sz = (max_grid - min_grid) / float(chart_steps)
    chart_spots = sorted(
        {
            round(min_grid + i * chart_step_sz, 2)
            for i in range(chart_steps + 1)
        }
        | {round(spot_val, 2)}
        | {round(l["strike"], 2) for l in parsed_legs if min_grid <= l["strike"] <= max_grid}
    )
    payoff_curve = [
        {
            "spot": s_c,
            "expiry_pnl": round(_expiry_raw_pnl(s_c), 2),
            "expiry_net_pnl": round(_expiry_raw_pnl(s_c) - total_statutory_costs, 2),
            "t0_pnl": round(_t0_mtm_pnl(s_c), 2),
        }
        for s_c in chart_spots
    ]

    # 2D Spot × IV Stress Matrix ([-3%, -2%, -1%, 0%, +1%, +2%, +3%] × [-4.0, 0.0, +4.0] vol pts)
    stress_matrix: list[dict[str, Any]] = []
    for iv_shift_pts in STRESS_IV_SHOCKS:
        cells: list[dict[str, float | str]] = []
        for spot_pct in STRESS_SPOT_SHOCKS:
            s_shocked = spot_val * (1.0 + spot_pct)
            f_shocked = max(1.0, forward_val * (1.0 + spot_pct))
            cell_pnl = 0.0
            for l in parsed_legs:
                sigma_shocked = max(0.01, l["iv"] + (iv_shift_pts / 100.0))
                sim_px = black76_price(
                    F=f_shocked,
                    K=l["strike"],
                    T=l["T"],
                    sigma=sigma_shocked,
                    option_type=l["option_type"],
                )
                shocked_ltp = max(0.0, l["live_ltp"] + (sim_px - l["theo_price"]))
                cell_pnl += (shocked_ltp - l["entry_price"]) * l["signed_qty"]
            pct_int = int(round(spot_pct * 100))
            spot_label = f"+{pct_int}%" if pct_int > 0 else f"{pct_int}%"
            cells.append(
                {
                    "spot_shock_pct": round(spot_pct * 100.0, 2),
                    "spot_label": spot_label,
                    "shocked_spot": round(s_shocked, 2),
                    "pnl_inr": round(cell_pnl, 2),
                }
            )
        iv_label = f"+{iv_shift_pts:.1f}% IV" if iv_shift_pts > 0 else f"{iv_shift_pts:.1f}% IV"
        stress_matrix.append(
            {
                "iv_shock_pts": iv_shift_pts,
                "iv_label": iv_label,
                "cells": cells,
            }
        )

    return {
        "spot": round(spot_val, 2),
        "forward": round(forward_val, 2),
        "time_to_expiry_years": round(base_t, 8),
        "is_expiry_day": expiry_day_flag,
        "net_delta": round(net_delta, 4),
        "net_gamma": round(net_gamma, 6),
        "net_theta_daily": round(net_theta_daily, 2),
        "net_vega": round(net_vega, 2),
        "mtm_value_inr": round(mtm_value_inr, 2),
        "unrealized_mtm_pnl": round(unrealized_mtm_pnl, 2),
        "max_profit": round(max_profit, 2),
        "max_loss": round(max_loss, 2),
        "net_max_profit": round(net_max_profit, 2),
        "net_max_loss": round(net_max_loss, 2),
        "unlimited_profit": unlimited_profit,
        "unlimited_loss": unlimited_loss,
        "breakeven_points": breakeven_points,
        "net_breakeven_points": net_breakeven_points,
        "confidence_level": float(confidence_level),
        "daily_vol": round(eff_daily_vol, 6),
        "expected_shock": round(expected_shock, 2),
        "expected_move_1sigma": round(expected_move_1sigma, 2),
        "lower_1sigma": round(spot_val - expected_move_1sigma, 2),
        "upper_1sigma": round(spot_val + expected_move_1sigma, 2),
        "delta_normal_var": round(delta_normal_var, 2),
        "delta_gamma_var": round(delta_gamma_var, 2),
        "gamma_var_addon": round(gamma_var_addon, 2),
        "upfront_buyer_premium": round(upfront_buyer_premium, 2),
        "short_premium_collected": round(short_premium_collected, 2),
        "short_margin_inr": round(short_margin_inr, 2),
        "estimated_sebi_margin": round(estimated_sebi_margin, 2),
        "sell_stt_inr": round(sell_stt_inr, 2),
        "brokerage_inr": round(brokerage_inr, 2),
        "total_statutory_costs": round(total_statutory_costs, 2),
        "legs": parsed_legs,
        "payoff_curve": payoff_curve,
        "stress_matrix": stress_matrix,
    }
