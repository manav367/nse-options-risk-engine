"""Portfolio risk aggregation, Greeks roll-up, and Value-at-Risk (VaR) engine.

Calibrated for 2026 NSE equity index option contract specifications
(NIFTY lot size = 65, BANKNIFTY lot size = 30).
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import Any

from pydantic import BaseModel, Field
from scipy.stats import norm

from app.quant_math import DEFAULT_RISK_FREE_RATE, OptionType, calculate_greeks

TRADING_DAYS_PER_YEAR: float = 252.0
CALENDAR_DAYS_PER_YEAR: float = 365.0
DEFAULT_ANNUAL_VOL: float = 0.145
DEFAULT_CONFIDENCE_LEVEL: float = 0.99

# 2026 NSE index derivatives lot sizes
NSE_LOT_SIZES: dict[str, int] = {
    "NIFTY": 65,
    "BANKNIFTY": 30,
}


class OptionPosition(BaseModel):
    """Single European index option position leg."""

    symbol: str = Field(default="NIFTY", examples=["NIFTY", "BANKNIFTY"])
    spot: float | None = Field(default=None, gt=0, description="Optional underlying spot override")
    strike: float = Field(..., gt=0, description="Option strike price")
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
        if pos.days_to_expiry is not None:
            time_to_expiry = float(pos.days_to_expiry) / CALENDAR_DAYS_PER_YEAR
        elif pos.time_to_expiry is not None:
            time_to_expiry = float(pos.time_to_expiry)
        else:
            raise ValueError("Position must specify 'days_to_expiry' or 'time_to_expiry'.")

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
    if "days_to_expiry" in pos and pos["days_to_expiry"] is not None:
        time_to_expiry = float(pos["days_to_expiry"]) / CALENDAR_DAYS_PER_YEAR
    elif "time_to_expiry" in pos and pos["time_to_expiry"] is not None:
        time_to_expiry = float(pos["time_to_expiry"])
    else:
        raise ValueError("Position dictionary must contain 'days_to_expiry'.")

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
) -> dict[str, float]:
    """Evaluate portfolio mark-to-market INR value, net Greeks, and 1-day parametric VaR.

    Aggregates leg sensitivities via ``app.quant_math.calculate_greeks`` across signed
    unit quantities (positive = long, negative = short; calibrated for 2026 NSE lot
    sizes: NIFTY = 65, BANKNIFTY = 30) and computes 1-day Value-at-Risk using a
    252-trading-day annualization factor:
        - ``delta_normal_var_inr``: Linear first-order VaR ``|delta| * expected_shock``.
        - ``delta_gamma_var_inr``: Non-linear second-order Taylor VaR
          ``delta * dS + 0.5 * gamma * dS^2`` evaluated at ``+expected_shock`` and
          ``-expected_shock`` to capture short-gamma convexity tail losses.

    Args:
        positions: Sequence of position dicts (``strike``, ``days_to_expiry``,
            ``option_type``, ``quantity``, optional ``iv``) or ``OptionPosition`` models.
        spot: Underlying index spot price in INR points (must be > 0).
        risk_free_rate: Annualized continuously compounded risk-free rate (default ``0.068``).
        annual_vol: Benchmark annualized underlying volatility for VaR shock scaling
            and fallback option pricing when per-leg ``iv`` is omitted (default ``0.145``).
        confidence_level: One-sided VaR confidence level in ``(0, 1)`` (default ``0.99``).

    Returns:
        Clean JSON-serializable dictionary of portfolio valuation, Greeks, and VaR metrics.
    """
    if annual_vol < 0.0:
        raise ValueError(f"annual_vol cannot be negative, got {annual_vol}.")
    if not (0.0 < confidence_level < 1.0):
        raise ValueError(f"confidence_level must be strictly between 0 and 1, got {confidence_level}.")

    spot_val = _resolve_spot(positions, spot)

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
        greeks = calculate_greeks(
            S=spot_val,
            K=strike,
            T=time_to_expiry,
            r=risk_free_rate,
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
