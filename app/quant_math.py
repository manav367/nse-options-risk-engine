"""Black-Scholes-Merton option pricing, analytical Greeks, and implied volatility solver.

Designed for European equity index options (NSE ``CE`` for Call, ``PE`` for Put).
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

from scipy.optimize import brentq
from scipy.stats import norm

OptionType = Literal["CE", "PE"]

DEFAULT_RISK_FREE_RATE: float = 0.068  # RBI T-bill benchmark (6.80% annualized)
IV_LOWER_BOUND: float = 1e-4
IV_UPPER_BOUND: float = 5.0
BLACK76_IV_LOWER_BOUND: float = 0.01
BLACK76_IV_UPPER_BOUND: float = 5.0


@dataclass(frozen=True)
class OptionGreeks:
    """Structured container for option price and analytical sensitivities."""

    price: float
    delta: float
    gamma: float
    theta: float  # Daily time decay (annualized theta / 365)
    vega: float   # Sensitivity per 1% (+0.01) volatility change
    rho: float    # Sensitivity per 1% (+0.01) interest rate change


def _validate_core_inputs(S: float, K: float, option_type: str) -> OptionType:
    """Validate positive spot/strike prices and normalize option type.

    Args:
        S: Underlying index spot price.
        K: Option strike price.
        option_type: ``"CE"`` for European Call or ``"PE"`` for European Put.

    Returns:
        Normalized ``OptionType`` literal (``"CE"`` or ``"PE"``).

    Raises:
        ValueError: If ``S <= 0``, ``K <= 0``, or ``option_type`` is invalid.
    """
    if S <= 0.0:
        raise ValueError(f"Spot price S must be strictly positive, got {S}.")
    if K <= 0.0:
        raise ValueError(f"Strike price K must be strictly positive, got {K}.")

    normalized = option_type.strip().upper() if isinstance(option_type, str) else ""
    if normalized == "CE":
        return "CE"
    if normalized == "PE":
        return "PE"
    raise ValueError(f"Unsupported option_type '{option_type}'. Expected 'CE' or 'PE'.")


def _intrinsic_value(S: float, K: float, option_type: OptionType) -> float:
    """Calculate undiscounted intrinsic value for a Call ('CE') or Put ('PE')."""
    if option_type == "CE":
        return max(S - K, 0.0)
    return max(K - S, 0.0)


def black_scholes_price(
    S: float,
    K: float,
    T: float,
    r: float = DEFAULT_RISK_FREE_RATE,
    sigma: float = 0.20,
    option_type: OptionType = "CE",
) -> float:
    """Compute the Black-Scholes-Merton theoretical price for a European option.

    Handles degenerate maturities (``T <= 0`` returns intrinsic value) and
    non-positive volatility (``sigma <= 0`` returns the zero-volatility discounted
    forward payoff) without numerical division-by-zero errors.

    Args:
        S: Underlying index spot price (must be > 0).
        K: Option strike price (must be > 0).
        T: Time to expiry in years. If ``T <= 0``, returns intrinsic value.
        r: Annualized continuously compounded risk-free rate (default ``0.068``).
        sigma: Annualized volatility as a decimal (e.g., ``0.15`` for 15%).
        option_type: ``"CE"`` for Call or ``"PE"`` for Put.

    Returns:
        Theoretical option price as a float.
    """
    opt = _validate_core_inputs(S, K, option_type)

    if T <= 0.0:
        return _intrinsic_value(S, K, opt)

    discount = math.exp(-r * T)
    if sigma <= 0.0:
        if opt == "CE":
            return max(S - K * discount, 0.0)
        return max(K * discount - S, 0.0)

    sqrt_T = math.sqrt(T)
    d1 = (math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T

    if opt == "CE":
        return float(S * norm.cdf(d1) - K * discount * norm.cdf(d2))
    return float(K * discount * norm.cdf(-d2) - S * norm.cdf(-d1))


def calculate_greeks(
    S: float,
    K: float,
    T: float,
    r: float = DEFAULT_RISK_FREE_RATE,
    sigma: float = 0.20,
    option_type: OptionType = "CE",
) -> dict[str, float]:
    """Calculate Black-Scholes-Merton price and analytical Greeks for a European option.

    Scaling conventions:
        - ``theta``: Daily time decay (annualized theta divided by 365).
        - ``vega``: Price change per +1% (+0.01) volatility move (divided by 100).
        - ``rho``: Price change per +1% (+0.01) interest rate move (divided by 100).

    Args:
        S: Underlying index spot price (must be > 0).
        K: Option strike price (must be > 0).
        T: Time to expiry in years.
        r: Annualized continuously compounded risk-free rate (default ``0.068``).
        sigma: Annualized volatility as a decimal (e.g., ``0.15`` for 15%).
        option_type: ``"CE"`` for Call or ``"PE"`` for Put.

    Returns:
        Dictionary containing ``price``, ``delta``, ``gamma``, ``theta``, ``vega``, and ``rho``.
    """
    opt = _validate_core_inputs(S, K, option_type)

    if T <= 0.0:
        intrinsic = _intrinsic_value(S, K, opt)
        if opt == "CE":
            delta = 1.0 if S > K else 0.0
        else:
            delta = -1.0 if S < K else 0.0
        return {
            "price": intrinsic,
            "delta": delta,
            "gamma": 0.0,
            "theta": 0.0,
            "vega": 0.0,
            "rho": 0.0,
        }

    discount = math.exp(-r * T)
    pv_strike = K * discount

    if sigma <= 0.0:
        if opt == "CE":
            if S > pv_strike:
                return {
                    "price": S - pv_strike,
                    "delta": 1.0,
                    "gamma": 0.0,
                    "theta": (-r * pv_strike) / 365.0,
                    "vega": 0.0,
                    "rho": (T * pv_strike) / 100.0,
                }
        else:
            if S < pv_strike:
                return {
                    "price": pv_strike - S,
                    "delta": -1.0,
                    "gamma": 0.0,
                    "theta": (r * pv_strike) / 365.0,
                    "vega": 0.0,
                    "rho": (-T * pv_strike) / 100.0,
                }
        return {
            "price": 0.0,
            "delta": 0.0,
            "gamma": 0.0,
            "theta": 0.0,
            "vega": 0.0,
            "rho": 0.0,
        }

    sqrt_T = math.sqrt(T)
    d1 = (math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T
    pdf_d1 = float(norm.pdf(d1))

    if opt == "CE":
        cdf_d1 = float(norm.cdf(d1))
        cdf_d2 = float(norm.cdf(d2))
        price = S * cdf_d1 - pv_strike * cdf_d2
        delta = cdf_d1
        theta_annual = -(S * pdf_d1 * sigma) / (2.0 * sqrt_T) - r * pv_strike * cdf_d2
        rho = (T * pv_strike * cdf_d2) / 100.0
    else:
        cdf_neg_d1 = float(norm.cdf(-d1))
        cdf_neg_d2 = float(norm.cdf(-d2))
        price = pv_strike * cdf_neg_d2 - S * cdf_neg_d1
        delta = -cdf_neg_d1
        theta_annual = -(S * pdf_d1 * sigma) / (2.0 * sqrt_T) + r * pv_strike * cdf_neg_d2
        rho = -(T * pv_strike * cdf_neg_d2) / 100.0

    gamma = pdf_d1 / (S * sigma * sqrt_T)
    vega = (S * pdf_d1 * sqrt_T) / 100.0
    theta = theta_annual / 365.0

    return {
        "price": price,
        "delta": delta,
        "gamma": gamma,
        "theta": theta,
        "vega": vega,
        "rho": rho,
    }


def implied_volatility(
    market_price: float,
    S: float,
    K: float,
    T: float,
    r: float = DEFAULT_RISK_FREE_RATE,
    option_type: OptionType = "CE",
) -> float:
    """Solve for annualized implied volatility using Brent's root-finding method.

    Searches ``[1e-4, 5.0]`` via ``scipy.optimize.brentq``. Safely returns ``0.0``
    when ``T <= 0``, ``market_price <= intrinsic``, or the market price lies outside
    no-arbitrage bounds over the solver bracket.

    Args:
        market_price: Observed market option premium.
        S: Underlying index spot price (must be > 0).
        K: Option strike price (must be > 0).
        T: Time to expiry in years.
        r: Annualized continuously compounded risk-free rate (default ``0.068``).
        option_type: ``"CE"`` for Call or ``"PE"`` for Put.

    Returns:
        Implied annualized volatility as a decimal, or ``0.0`` if non-invertible.
    """
    opt = _validate_core_inputs(S, K, option_type)
    intrinsic = _intrinsic_value(S, K, opt)

    if T <= 0.0 or market_price <= 0.0 or market_price <= intrinsic:
        return 0.0

    def objective(vol: float) -> float:
        return black_scholes_price(S, K, T, r, vol, opt) - market_price

    low_diff = objective(IV_LOWER_BOUND)
    if abs(low_diff) <= 1e-12:
        return IV_LOWER_BOUND
    if low_diff > 0.0:
        return 0.0

    high_diff = objective(IV_UPPER_BOUND)
    if abs(high_diff) <= 1e-12:
        return IV_UPPER_BOUND
    if high_diff < 0.0:
        return 0.0

    return float(brentq(objective, IV_LOWER_BOUND, IV_UPPER_BOUND, xtol=1e-8, maxiter=100))


def black_scholes_greeks(
    spot: float,
    strike: float,
    time_to_expiry: float,
    risk_free_rate: float = DEFAULT_RISK_FREE_RATE,
    volatility: float = 0.20,
    option_type: OptionType = "CE",
) -> OptionGreeks:
    """Return structured ``OptionGreeks`` dataclass for portfolio risk aggregation."""
    metrics = calculate_greeks(
        S=spot,
        K=strike,
        T=time_to_expiry,
        r=risk_free_rate,
        sigma=volatility,
        option_type=option_type,
    )
    return OptionGreeks(
        price=metrics["price"],
        delta=metrics["delta"],
        gamma=metrics["gamma"],
        theta=metrics["theta"],
        vega=metrics["vega"],
        rho=metrics["rho"],
    )


def compute_synthetic_future(
    spot_price: float,
    strike_quotes: Sequence[dict[str, Any]],
) -> float:
    """Compute Synthetic Futures Price ``F = K_atm + atm_call_ltp - atm_put_ltp`` at min |C - P|.

    Falls back cleanly to ``spot_price`` when paired ATM Call/Put quotes are unavailable
    or when synthetic parity deviates unreasonably (> 5%) due to illiquid/partial data.
    """
    if spot_price <= 0.0 or not strike_quotes:
        return round(max(spot_price, 0.0), 2)

    valid_pairs: list[tuple[float, float, float]] = []
    near_pairs: list[tuple[float, float, float]] = []
    band = spot_price * 0.04

    for row in strike_quotes:
        k_val = float(row.get("strike_price") or row.get("strike") or 0.0)
        c_ltp = float(row.get("call_ltp") or 0.0)
        p_ltp = float(row.get("put_ltp") or 0.0)
        if k_val > 0.0 and c_ltp > 0.0 and p_ltp > 0.0:
            valid_pairs.append((k_val, c_ltp, p_ltp))
            if abs(k_val - spot_price) <= band and (c_ltp > 0.5 or p_ltp > 0.5):
                near_pairs.append((k_val, c_ltp, p_ltp))

    candidates = near_pairs if near_pairs else valid_pairs
    if not candidates:
        return round(spot_price, 2)

    k_atm, atm_c, atm_p = min(
        candidates,
        key=lambda item: (abs(item[1] - item[2]), abs(item[0] - spot_price)),
    )
    synthetic_f = k_atm + atm_c - atm_p
    if synthetic_f <= 0.0 or abs(synthetic_f - spot_price) / spot_price > 0.05:
        return round(spot_price, 2)
    return round(synthetic_f, 2)


def black76_price(
    F: float,
    K: float,
    T: float,
    sigma: float,
    option_type: str = "CE",
) -> float:
    """Compute undiscounted Black-76 forward option price (``r = 0`` on synthetic forward ``F``)."""
    opt = _validate_core_inputs(F, K, option_type)
    intrinsic = _intrinsic_value(F, K, opt)
    if T <= 0.0 or sigma <= 0.0:
        return intrinsic

    sqrt_T = math.sqrt(T)
    d1 = (math.log(F / K) + 0.5 * sigma * sigma * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T

    if opt == "CE":
        return float(F * norm.cdf(d1) - K * norm.cdf(d2))
    return float(K * norm.cdf(-d2) - F * norm.cdf(-d1))


def calculate_black76_greeks(
    F: float,
    K: float,
    T: float,
    sigma: float,
    option_type: str = "CE",
) -> dict[str, float]:
    """Calculate institutional Black-76 option price and Greeks on synthetic forward ``F``.

    Conventions (matching Sensibull, Groww, and Angel One):
        - ``delta``: ``N(d1)`` for Call (``0`` to ``1``, ~``0.50`` ATM) and ``N(d1) - 1`` for Put (~``-0.50`` ATM).
        - ``gamma``: ``n(d1) / (F * sigma * sqrt(T))`` (identical for Call and Put).
        - ``theta``: ``-(F * n(d1) * sigma) / (2 * sqrt(T)) / 365`` per calendar day (symmetric).
        - ``vega``: ``(F * n(d1) * sqrt(T)) / 100`` per 1% IV move (identical for Call and Put).
    """
    opt = _validate_core_inputs(F, K, option_type)
    intrinsic = _intrinsic_value(F, K, opt)

    if T <= 0.0 or sigma <= 0.0:
        if opt == "CE":
            delta = 1.0 if F > K else 0.0
        else:
            delta = -1.0 if F < K else 0.0
        return {
            "price": intrinsic,
            "delta": delta,
            "gamma": 0.0,
            "theta": 0.0,
            "vega": 0.0,
            "rho": 0.0,
        }

    sqrt_T = math.sqrt(T)
    d1 = (math.log(F / K) + 0.5 * sigma * sigma * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T
    pdf_d1 = float(norm.pdf(d1))
    cdf_d1 = float(norm.cdf(d1))

    if opt == "CE":
        price = float(F * cdf_d1 - K * float(norm.cdf(d2)))
        delta = cdf_d1
    else:
        price = float(K * float(norm.cdf(-d2)) - F * float(norm.cdf(-d1)))
        delta = cdf_d1 - 1.0

    gamma = pdf_d1 / (F * sigma * sqrt_T)
    theta = -(F * pdf_d1 * sigma) / (2.0 * sqrt_T) / 365.0
    vega = (F * pdf_d1 * sqrt_T) / 100.0

    return {
        "price": price,
        "delta": delta,
        "gamma": gamma,
        "theta": theta,
        "vega": vega,
        "rho": 0.0,
    }


def solve_black76_iv(
    market_price: float,
    F: float,
    K: float,
    T: float,
    option_type: str = "CE",
) -> float | None:
    """Solve Black-76 implied volatility over ``[0.01, 5.0]`` via Brent's method.

    Returns ``None`` when ``T <= 0`` or ``market_price <= intrinsic_value + 0.05``
    (e.g. noisy deep-ITM quotes at or below intrinsic parity).
    """
    opt = _validate_core_inputs(F, K, option_type)
    intrinsic = _intrinsic_value(F, K, opt)

    if T <= 0.0 or market_price <= 0.0 or market_price <= intrinsic + 0.05:
        return None

    def objective(vol: float) -> float:
        return black76_price(F, K, T, vol, opt) - market_price

    low_diff = objective(BLACK76_IV_LOWER_BOUND)
    if abs(low_diff) <= 1e-12:
        return BLACK76_IV_LOWER_BOUND
    if low_diff > 0.0:
        return None

    high_diff = objective(BLACK76_IV_UPPER_BOUND)
    if abs(high_diff) <= 1e-12:
        return BLACK76_IV_UPPER_BOUND
    if high_diff < 0.0:
        return None

    try:
        return float(
            brentq(
                objective,
                BLACK76_IV_LOWER_BOUND,
                BLACK76_IV_UPPER_BOUND,
                xtol=1e-8,
                maxiter=100,
            )
        )
    except ValueError:
        return None
