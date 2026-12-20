"""Black-Scholes-Merton & Discounted Fischer Black (1976) option pricing, Greeks, and IV solvers.

Designed for European cash-settled equity index options (NSE/BSE ``CE`` for Call, ``PE`` for Put).
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

from scipy.optimize import brentq

OptionType = Literal["CE", "PE"]

_INV_SQRT2: float = 1.0 / math.sqrt(2.0)
_INV_SQRT_2PI: float = 1.0 / math.sqrt(2.0 * math.pi)
_BLACK76_IV_CACHE: dict[tuple[float, float, float, float, str, float], float | None] = {}
_BLACK76_IV_CACHE_MAX: int = 8192


def _norm_cdf(x: float) -> float:
    """Fast IEEE-754 double-precision standard normal CDF via C ``math.erf`` (~250x faster than SciPy)."""
    return 0.5 * (1.0 + math.erf(x * _INV_SQRT2))


def _norm_pdf(x: float) -> float:
    """Fast IEEE-754 double-precision standard normal PDF via C ``math.exp`` (~250x faster than SciPy)."""
    return _INV_SQRT_2PI * math.exp(-0.5 * x * x)

DEFAULT_RISK_FREE_RATE: float = 0.068  # RBI T-bill benchmark (6.80% annualized)
BLACK76_DEFAULT_RATE: float = 0.055    # RBI repo rate discounting benchmark (5.50% annualized)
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
    """Validate positive spot/strike prices and normalize option type."""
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
    q: float = 0.0,
) -> float:
    """Compute the Merton (1973) / Black-Scholes theoretical price with continuous dividend yield ``q``.

    Formula:
        ``C = S * exp(-q*T) * N(d1) - K * exp(-r*T) * N(d2)``
        ``P = K * exp(-r*T) * N(-d2) - S * exp(-q*T) * N(-d1)``
        where ``d1 = (ln(S/K) + (r - q + 0.5*sigma^2)*T) / (sigma*sqrt(T))``.
    """
    opt = _validate_core_inputs(S, K, option_type)

    if T <= 0.0:
        return _intrinsic_value(S, K, opt)

    discount_r = math.exp(-r * T)
    discount_q = math.exp(-q * T)
    if sigma <= 0.0:
        if opt == "CE":
            return max(S * discount_q - K * discount_r, 0.0)
        return max(K * discount_r - S * discount_q, 0.0)

    sqrt_T = math.sqrt(T)
    d1 = (math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T

    if opt == "CE":
        return float(S * discount_q * _norm_cdf(d1) - K * discount_r * _norm_cdf(d2))
    return float(K * discount_r * _norm_cdf(-d2) - S * discount_q * _norm_cdf(-d1))


def calculate_greeks(
    S: float,
    K: float,
    T: float,
    r: float = DEFAULT_RISK_FREE_RATE,
    sigma: float = 0.20,
    option_type: OptionType = "CE",
    q: float = 0.0,
) -> dict[str, float]:
    """Calculate Merton / Black-Scholes price and analytical Greeks (including dividend yield ``q``).

    Scaling conventions:
        - ``theta``: Daily time decay (annualized theta divided by 365).
        - ``vega``: Price change per +1% (+0.01) volatility move (divided by 100).
        - ``rho``: Price change per +1% (+0.01) interest rate move (divided by 100).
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

    discount_r = math.exp(-r * T)
    discount_q = math.exp(-q * T)
    pv_spot = S * discount_q
    pv_strike = K * discount_r

    if sigma <= 0.0:
        if opt == "CE":
            if pv_spot > pv_strike:
                return {
                    "price": pv_spot - pv_strike,
                    "delta": discount_q,
                    "gamma": 0.0,
                    "theta": (q * pv_spot - r * pv_strike) / 365.0,
                    "vega": 0.0,
                    "rho": (T * pv_strike) / 100.0,
                }
        else:
            if pv_spot < pv_strike:
                return {
                    "price": pv_strike - pv_spot,
                    "delta": -discount_q,
                    "gamma": 0.0,
                    "theta": (r * pv_strike - q * pv_spot) / 365.0,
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
    d1 = (math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T
    pdf_d1 = _norm_pdf(d1)

    if opt == "CE":
        cdf_d1 = _norm_cdf(d1)
        cdf_d2 = _norm_cdf(d2)
        price = pv_spot * cdf_d1 - pv_strike * cdf_d2
        delta = discount_q * cdf_d1
        theta_annual = (
            -(pv_spot * pdf_d1 * sigma) / (2.0 * sqrt_T)
            - r * pv_strike * cdf_d2
            + q * pv_spot * cdf_d1
        )
        rho = (T * pv_strike * cdf_d2) / 100.0
    else:
        cdf_neg_d1 = _norm_cdf(-d1)
        cdf_neg_d2 = _norm_cdf(-d2)
        price = pv_strike * cdf_neg_d2 - pv_spot * cdf_neg_d1
        delta = -discount_q * cdf_neg_d1
        theta_annual = (
            -(pv_spot * pdf_d1 * sigma) / (2.0 * sqrt_T)
            + r * pv_strike * cdf_neg_d2
            - q * pv_spot * cdf_neg_d1
        )
        rho = -(T * pv_strike * cdf_neg_d2) / 100.0

    gamma = (discount_q * pdf_d1) / (S * sigma * sqrt_T)
    vega = (pv_spot * pdf_d1 * sqrt_T) / 100.0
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
    q: float = 0.0,
) -> float:
    """Solve for annualized BSM implied volatility using Brent's root-finding method."""
    opt = _validate_core_inputs(S, K, option_type)
    if T <= 0.0 or market_price <= 0.0:
        return 0.0

    disc_lower = (
        max(S * math.exp(-q * T) - K * math.exp(-r * T), 0.0)
        if opt == "CE"
        else max(K * math.exp(-r * T) - S * math.exp(-q * T), 0.0)
    )
    if market_price <= max(_intrinsic_value(S, K, opt) if q == 0.0 and r == 0.0 else disc_lower, 0.0):
        return 0.0
    # Preserve strict undiscounted intrinsic guard when q == 0 for deep-ITM noisy quotes
    if q == 0.0 and market_price <= _intrinsic_value(S, K, opt):
        return 0.0

    def objective(vol: float) -> float:
        return black_scholes_price(S, K, T, r, vol, opt, q=q) - market_price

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


def solve_bsm_iv(
    market_price: float,
    S: float,
    K: float,
    T: float,
    r: float = DEFAULT_RISK_FREE_RATE,
    option_type: OptionType = "CE",
    q: float = 0.0,
) -> float | None:
    """Solve Merton / Black-Scholes implied volatility over bounded ``[0.01, 5.0]`` via Brent's method."""
    opt = _validate_core_inputs(S, K, option_type)
    eff_t = max(float(T), 1e-6)
    if market_price <= 0.0:
        return None

    df_r = math.exp(-r * eff_t)
    df_q = math.exp(-q * eff_t)
    disc_lower = (
        max(S * df_q - K * df_r, 0.0)
        if opt == "CE"
        else max(K * df_r - S * df_q, 0.0)
    )
    if market_price <= disc_lower + 1e-4:
        return None

    def objective(vol: float) -> float:
        return black_scholes_price(S, K, eff_t, r, vol, opt, q=q) - market_price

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


def black_scholes_greeks(
    spot: float,
    strike: float,
    time_to_expiry: float,
    risk_free_rate: float = DEFAULT_RISK_FREE_RATE,
    volatility: float = 0.20,
    option_type: OptionType = "CE",
    dividend_yield: float = 0.0,
) -> OptionGreeks:
    """Return structured ``OptionGreeks`` dataclass for portfolio risk aggregation."""
    metrics = calculate_greeks(
        S=spot,
        K=strike,
        T=time_to_expiry,
        r=risk_free_rate,
        sigma=volatility,
        option_type=option_type,
        q=dividend_yield,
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
    T: float = 0.0,
    r: float = BLACK76_DEFAULT_RATE,
) -> float:
    """Compute Synthetic Futures Price ``F = K_atm + exp(r * T) * (atm_call_ltp - atm_put_ltp)`` at min |C - P|.

    Uses exact cash-settled European put-call parity ``C - P = exp(-r * T) * (F - K)`` when ``T > 0``.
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
    compound = math.exp(r * max(T, 0.0)) if T > 0.0 else 1.0
    synthetic_f = k_atm + compound * (atm_c - atm_p)
    if synthetic_f <= 0.0 or abs(synthetic_f - spot_price) / spot_price > 0.05:
        return round(spot_price, 2)
    return round(synthetic_f, 2)


def black76_price(
    F: float,
    K: float,
    T: float,
    sigma: float,
    option_type: str = "CE",
    r: float = BLACK76_DEFAULT_RATE,
) -> float:
    """Compute cash-settled Fischer Black (1976) forward option price ``exp(-r * T) * [F*N(d1) - K*N(d2)]``."""
    opt = _validate_core_inputs(F, K, option_type)
    intrinsic = _intrinsic_value(F, K, opt)
    if T <= 0.0:
        return intrinsic

    discount = math.exp(-r * T)
    if sigma <= 0.0:
        return discount * intrinsic

    sqrt_T = math.sqrt(T)
    d1 = (math.log(F / K) + 0.5 * sigma * sigma * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T

    if opt == "CE":
        return float(discount * (F * _norm_cdf(d1) - K * _norm_cdf(d2)))
    return float(discount * (K * _norm_cdf(-d2) - F * _norm_cdf(-d1)))


def calculate_black76_greeks(
    F: float,
    K: float,
    T: float,
    sigma: float,
    option_type: str = "CE",
    r: float = BLACK76_DEFAULT_RATE,
) -> dict[str, float]:
    """Calculate discounted Fischer Black (1976) option price and Greeks on synthetic forward ``F``.

    Formulas (upfront cash-settled European index options):
        - ``price``: ``exp(-r*T) * [F*N(d1) - K*N(d2)]`` (Call) or ``exp(-r*T) * [K*N(-d2) - F*N(-d1)]`` (Put)
        - ``delta``: ``exp(-r*T) * N(d1)`` for Call and ``-exp(-r*T) * N(-d1)`` for Put
        - ``gamma``: ``exp(-r*T) * n(d1) / (F * sigma * sqrt(T))``
        - ``theta``: ``(-exp(-r*T) * F * n(d1) * sigma / (2 * sqrt(T)) + r * price) / 365`` per calendar day
        - ``vega``: ``exp(-r*T) * F * n(d1) * sqrt(T) / 100`` per +1% IV move
        - ``rho``: ``-T * price / 100`` per +1% rate move (holding forward ``F`` constant)
    """
    opt = _validate_core_inputs(F, K, option_type)
    intrinsic = _intrinsic_value(F, K, opt)

    if T <= 0.0:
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

    discount = math.exp(-r * T)
    if sigma <= 0.0:
        disc_px = discount * intrinsic
        if opt == "CE":
            delta = discount if F > K else 0.0
        else:
            delta = -discount if F < K else 0.0
        return {
            "price": disc_px,
            "delta": delta,
            "gamma": 0.0,
            "theta": (r * disc_px) / 365.0 if disc_px > 0.0 else 0.0,
            "vega": 0.0,
            "rho": (-T * disc_px) / 100.0 if disc_px > 0.0 else 0.0,
        }

    sqrt_T = math.sqrt(T)
    d1 = (math.log(F / K) + 0.5 * sigma * sigma * T) / (sigma * sqrt_T)
    d2 = d1 - sigma * sqrt_T
    pdf_d1 = _norm_pdf(d1)
    cdf_d1 = _norm_cdf(d1)

    if opt == "CE":
        price = float(discount * (F * cdf_d1 - K * _norm_cdf(d2)))
        delta = discount * cdf_d1
    else:
        price = float(discount * (K * _norm_cdf(-d2) - F * _norm_cdf(-d1)))
        delta = discount * (cdf_d1 - 1.0)

    gamma = (discount * pdf_d1) / (F * sigma * sqrt_T)
    theta_annual = -(discount * F * pdf_d1 * sigma) / (2.0 * sqrt_T) + r * price
    theta = theta_annual / 365.0
    vega = (discount * F * pdf_d1 * sqrt_T) / 100.0
    rho = -(T * price) / 100.0

    return {
        "price": price,
        "delta": delta,
        "gamma": gamma,
        "theta": theta,
        "vega": vega,
        "rho": rho,
    }


def solve_black76_iv(
    market_price: float,
    F: float,
    K: float,
    T: float,
    option_type: str = "CE",
    r: float = BLACK76_DEFAULT_RATE,
) -> float | None:
    """Solve discounted Fischer Black (1976) implied volatility over ``[0.01, 5.0]`` via Brent's method.

    Returns ``None`` when ``T <= 0`` or ``market_price <= exp(-r*T)*intrinsic + 0.05``
    (e.g. noisy deep-ITM quotes at or below discounted intrinsic parity).
    """
    opt = _validate_core_inputs(F, K, option_type)
    disc_intrinsic = math.exp(-r * max(T, 0.0)) * _intrinsic_value(F, K, opt)

    if T <= 0.0 or market_price <= 0.0 or market_price <= disc_intrinsic + 0.05:
        return None

    cache_key = (
        round(market_price, 4),
        round(F, 2),
        round(K, 2),
        round(T, 6),
        opt,
        round(r, 5),
    )
    if cache_key in _BLACK76_IV_CACHE:
        return _BLACK76_IV_CACHE[cache_key]

    def objective(vol: float) -> float:
        return black76_price(F, K, T, vol, opt, r=r) - market_price

    low_diff = objective(BLACK76_IV_LOWER_BOUND)
    if abs(low_diff) <= 1e-12:
        solved: float | None = BLACK76_IV_LOWER_BOUND
    elif low_diff > 0.0:
        solved = None
    else:
        high_diff = objective(BLACK76_IV_UPPER_BOUND)
        if abs(high_diff) <= 1e-12:
            solved = BLACK76_IV_UPPER_BOUND
        elif high_diff < 0.0:
            solved = None
        else:
            try:
                solved = float(
                    brentq(
                        objective,
                        BLACK76_IV_LOWER_BOUND,
                        BLACK76_IV_UPPER_BOUND,
                        xtol=1e-8,
                        maxiter=100,
                    )
                )
            except ValueError:
                solved = None

    if len(_BLACK76_IV_CACHE) >= _BLACK76_IV_CACHE_MAX:
        _BLACK76_IV_CACHE.clear()
    _BLACK76_IV_CACHE[cache_key] = solved
    return solved
