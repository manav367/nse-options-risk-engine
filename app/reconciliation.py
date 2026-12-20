"""Data-integrity and put-call parity reconciliation audit for live and settled option chains."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import math
from typing import Any

from app.database import compute_exact_time_to_expiry_years, compute_synthetic_future

MAX_IMPLIED_CARRY_ANNUAL = 0.10  # +10.0% annualized upper bound before flagging timestamp skew
MIN_IMPLIED_CARRY_ANNUAL = -0.02  # -2.0% annualized lower bound (allow moderate index dividend yield)
MAX_SPOT_CANDLE_DIVERGENCE_PTS = 0.50


def compute_annualized_implied_carry(
    spot_price: float,
    synthetic_future: float,
    dte_days: float,
) -> float:
    """Compute annualized implied carry ``((F - S) / S) * (365 / dte)`` as a decimal."""
    if (
        not math.isfinite(spot_price)
        or not math.isfinite(synthetic_future)
        or spot_price <= 0.0
        or synthetic_future <= 0.0
    ):
        return 0.0
    effective_dte = max(float(dte_days), 1.0 / 24.0)
    return ((float(synthetic_future) - float(spot_price)) / float(spot_price)) * (365.0 / effective_dte)


def _resolve_audit_dte_days(snapshot: Mapping[str, Any]) -> float:
    """Resolve effective calendar days-to-expiry from ``days_to_expiry``, ``time_to_expiry_years``, or ``expiry_date``."""
    raw_dte = snapshot.get("days_to_expiry")
    if raw_dte is not None:
        try:
            val = float(raw_dte)
            if math.isfinite(val) and val > 0.0:
                return val
        except (TypeError, ValueError):
            pass

    raw_t_years = snapshot.get("time_to_expiry_years")
    if raw_t_years is not None:
        try:
            t_val = float(raw_t_years)
            if math.isfinite(t_val) and t_val > 0.0:
                return t_val * 365.0
        except (TypeError, ValueError):
            pass

    expiry_str = str(snapshot.get("expiry_date") or "").strip()
    if expiry_str:
        return max(compute_exact_time_to_expiry_years(expiry_str) * 365.0, 1.0 / 24.0)
    return 7.0


def run_option_chain_audit(
    snapshot: Mapping[str, Any],
    last_candle_close: float | None = None,
    max_carry_annual: float = MAX_IMPLIED_CARRY_ANNUAL,
    min_carry_annual: float = MIN_IMPLIED_CARRY_ANNUAL,
) -> dict[str, Any]:
    """Audit synthetic forward carry, candle-spot synchronization, and option % change base parity.

    Flags ``SYNTHETIC_FORWARD_CARRY_SKEW`` when annualized implied carry
    ``((F - S) / S) * (365 / dte)`` exceeds ``max_carry_annual`` (+10%) or falls below
    ``min_carry_annual`` (-2%), indicating a timestamp skew between underlying spot and option LTPs.
    """
    symbol = str(snapshot.get("symbol") or "NIFTY").strip().upper()
    spot_price = float(snapshot.get("spot_price") or 0.0)
    prev_close = float(snapshot.get("previous_close") or 0.0)

    raw_strikes = snapshot.get("strikes_oi") or snapshot.get("strikes") or []
    strikes_list: Sequence[Mapping[str, Any]] = (
        raw_strikes if isinstance(raw_strikes, Sequence) else []
    )

    raw_f = float(snapshot.get("synthetic_future") or 0.0)
    if raw_f <= 0.0 and spot_price > 0.0 and strikes_list:
        raw_f = compute_synthetic_future(spot_price, [dict(r) for r in strikes_list])
    synthetic_future = raw_f if raw_f > 0.0 else spot_price

    dte_days = _resolve_audit_dte_days(snapshot)
    basis = round(synthetic_future - spot_price, 2) if spot_price > 0.0 else 0.0
    annualized_carry = compute_annualized_implied_carry(
        spot_price=spot_price,
        synthetic_future=synthetic_future,
        dte_days=dte_days,
    )
    annualized_carry_pct = round(annualized_carry * 100.0, 2)

    warnings: list[dict[str, Any]] = []
    carry_skew_warning = False

    if spot_price > 0.0 and synthetic_future > 0.0:
        if annualized_carry > max_carry_annual or annualized_carry < min_carry_annual:
            carry_skew_warning = True
            warnings.append(
                {
                    "code": "SYNTHETIC_FORWARD_CARRY_SKEW",
                    "severity": "WARNING",
                    "annualized_carry_pct": annualized_carry_pct,
                    "basis_pts": basis,
                    "dte_days": round(dte_days, 3),
                    "message": (
                        f"Implied annualized carry {annualized_carry_pct:+.2f}% "
                        f"(F={synthetic_future:,.2f}, S={spot_price:,.2f}, basis={basis:+.2f} pts over "
                        f"{dte_days:.2f}d) falls outside [{min_carry_annual * 100:.1f}%, "
                        f"+{max_carry_annual * 100:.1f}%], indicating potential timestamp skew "
                        f"between underlying spot and option LTPs."
                    ),
                }
            )

    spot_candle_divergence: float | None = None
    if last_candle_close is not None and math.isfinite(last_candle_close) and last_candle_close > 0.0 and spot_price > 0.0:
        spot_candle_divergence = round(abs(spot_price - float(last_candle_close)), 2)
        if spot_candle_divergence > MAX_SPOT_CANDLE_DIVERGENCE_PTS:
            warnings.append(
                {
                    "code": "SPOT_CANDLE_TIMESTAMP_DIVERGENCE",
                    "severity": "WARNING",
                    "divergence_pts": spot_candle_divergence,
                    "message": (
                        f"Authoritative spot ({spot_price:,.2f}) diverges from final candle close "
                        f"({float(last_candle_close):,.2f}) by {spot_candle_divergence:.2f} pts."
                    ),
                }
            )

    parity_base_warnings = 0
    atm_parity_residual = 0.0
    valid_strike_count = 0
    for r in strikes_list:
        c_v = float(r.get("call_ltp") or 0.0)
        p_v = float(r.get("put_ltp") or 0.0)
        c_iv = float(r.get("call_iv") or 0.0)
        p_iv = float(r.get("put_iv") or 0.0)
        if c_v >= 0.0 and p_v >= 0.0 and 0.0 <= c_iv <= 1.5 and 0.0 <= p_iv <= 1.5:
            valid_strike_count += 1

    if spot_price > 0.0 and strikes_list:
        atm_row = min(
            strikes_list,
            key=lambda r: abs(float(r.get("strike_price") or r.get("strike") or 0.0) - spot_price),
        )
        atm_k = float(atm_row.get("strike_price") or atm_row.get("strike") or spot_price)
        c_ltp = float(atm_row.get("call_ltp") or 0.0)
        p_ltp = float(atm_row.get("put_ltp") or 0.0)
        if c_ltp > 0.0 and p_ltp > 0.0:
            disc_f = math.exp(-0.055 * max(dte_days / 365.0, 0.0))
            atm_parity_residual = round((c_ltp - p_ltp) - disc_f * (synthetic_future - atm_k), 2)

        if prev_close > 0.0:
            c_chg = float(atm_row.get("call_ltp_change") or 0.0)
            p_chg = float(atm_row.get("put_ltp_change") or 0.0)
            c_pct = float(atm_row.get("call_ltp_chg_pct") or 0.0)
            p_pct = float(atm_row.get("put_ltp_chg_pct") or 0.0)

            for leg_label, ltp_v, chg_v, pct_v in (
                ("CE", c_ltp, c_chg, c_pct),
                ("PE", p_ltp, p_chg, p_pct),
            ):
                implied_prev = ltp_v - chg_v
                if ltp_v > 1.0 and implied_prev > 0.5 and pct_v != 0.0:
                    recomputed_pct = round((chg_v / implied_prev) * 100.0, 2)
                    if abs(recomputed_pct - pct_v) > 0.75:
                        parity_base_warnings += 1
                        warnings.append(
                            {
                                "code": f"ATM_{leg_label}_PCT_BASE_MISMATCH",
                                "severity": "WARNING",
                                "reported_pct": pct_v,
                                "recomputed_pct": recomputed_pct,
                                "message": (
                                    f"ATM {leg_label} reported {pct_v:+.2f}% differs from authoritative "
                                    f"previous-close base {recomputed_pct:+.2f}%."
                                ),
                            }
                        )

    total_strikes = len(strikes_list)
    bounds_ok = valid_strike_count == total_strikes
    parity_ok = abs(atm_parity_residual) <= 2.50
    candle_sync_ok = (
        spot_candle_divergence is None or spot_candle_divergence <= MAX_SPOT_CANDLE_DIVERGENCE_PTS
    )

    checks: list[dict[str, Any]] = [
        {
            "id": "IMPLIED_FORWARD_CARRY",
            "label": "Synthetic Forward Implied Carry",
            "formula": "((F − S) / S) × (365 / DTE)",
            "status": "WARN" if carry_skew_warning else "PASS",
            "observed": f"{annualized_carry_pct:+.2f}% ann. ({basis:+.2f} pts)",
            "threshold": "[-2.00%, +10.00%]",
        },
        {
            "id": "SPOT_CANDLE_SYNC",
            "label": "Spot ↔ Final Candlestick Close",
            "formula": "|S_chain − C_last|",
            "status": "PASS" if candle_sync_ok else "WARN",
            "observed": (
                f"{spot_candle_divergence:.2f} pts"
                if spot_candle_divergence is not None
                else "Synced"
            ),
            "threshold": f"≤ {MAX_SPOT_CANDLE_DIVERGENCE_PTS:.2f} pts",
        },
        {
            "id": "ATM_PUT_CALL_PARITY",
            "label": "Black-76 ATM Put-Call Parity",
            "formula": "(C_atm − P_atm) − e^(−rT)(F − K_atm)",
            "status": "PASS" if parity_ok else "WARN",
            "observed": f"{atm_parity_residual:+.2f} pts",
            "threshold": "|ε| ≤ 2.50 pts",
        },
        {
            "id": "PREV_CLOSE_PCT_BASE",
            "label": "Previous-Close % Change Base",
            "formula": "(LTP − PrevClose) / PrevClose",
            "status": "PASS" if parity_base_warnings == 0 else "WARN",
            "observed": (
                f"{parity_base_warnings} mismatch"
                if parity_base_warnings == 1
                else f"{parity_base_warnings} mismatches"
            ),
            "threshold": "0 mismatches",
        },
        {
            "id": "NO_ARBITRAGE_DOMAIN",
            "label": "Quote Non-Negativity & Smile Bounds",
            "formula": "LTP ≥ 0, σ_i ∈ [0%, 150%]",
            "status": "PASS" if bounds_ok else "WARN",
            "observed": (
                f"{valid_strike_count}/{total_strikes} strikes valid"
                if total_strikes > 0
                else "Verified"
            ),
            "threshold": "100% strikes in domain",
        },
    ]

    return {
        "symbol": symbol,
        "status": "WARN" if warnings else "PASS",
        "is_healthy": len(warnings) == 0,
        "spot_price": round(spot_price, 2),
        "synthetic_future": round(synthetic_future, 2),
        "basis": basis,
        "dte_days": round(dte_days, 4),
        "annualized_implied_carry": annualized_carry,
        "annualized_implied_carry_pct": annualized_carry_pct,
        "carry_skew_warning": carry_skew_warning,
        "last_candle_close": round(float(last_candle_close), 2) if last_candle_close is not None else None,
        "spot_candle_divergence": spot_candle_divergence,
        "atm_parity_residual": atm_parity_residual,
        "parity_base_warnings": parity_base_warnings,
        "checks": checks,
        "warnings": warnings,
    }
