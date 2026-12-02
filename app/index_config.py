"""Centralized 2026 Indian F&O Index Contract Registry (NSE & BSE)."""

from __future__ import annotations

from typing import Literal, TypedDict

ExchangeCode = Literal["NSE", "BSE"]


class IndexSpec(TypedDict):
    """Contract and market-data specification for a supported Indian F&O index."""

    exchange: ExchangeCode
    display_name: str
    lot_size: int
    strike_step: int
    chart_window: int
    yf_ticker: str
    fallback_spot: float


INDEX_CONFIGS: dict[str, IndexSpec] = {
    "NIFTY": {
        "exchange": "NSE",
        "display_name": "NIFTY 50",
        "lot_size": 65,
        "strike_step": 50,
        "chart_window": 1000,
        "yf_ticker": "^NSEI",
        "fallback_spot": 25800.0,
    },
    "BANKNIFTY": {
        "exchange": "NSE",
        "display_name": "NIFTY Bank",
        "lot_size": 30,
        "strike_step": 100,
        "chart_window": 2000,
        "yf_ticker": "^NSEBANK",
        "fallback_spot": 53500.0,
    },
    "FINNIFTY": {
        "exchange": "NSE",
        "display_name": "NIFTY Fin Service",
        "lot_size": 60,
        "strike_step": 50,
        "chart_window": 1000,
        "yf_ticker": "NIFTY_FIN_SERVICE.NS",
        "fallback_spot": 24800.0,
    },
    "MIDCPNIFTY": {
        "exchange": "NSE",
        "display_name": "NIFTY Midcap Select",
        "lot_size": 120,
        "strike_step": 25,
        "chart_window": 500,
        "yf_ticker": "NIFTY_MID_SELECT.NS",
        "fallback_spot": 13200.0,
    },
    "SENSEX": {
        "exchange": "BSE",
        "display_name": "BSE SENSEX",
        "lot_size": 20,
        "strike_step": 100,
        "chart_window": 2500,
        "yf_ticker": "^BSESN",
        "fallback_spot": 84500.0,
    },
    "BANKEX": {
        "exchange": "BSE",
        "display_name": "BSE BANKEX",
        "lot_size": 30,
        "strike_step": 100,
        "chart_window": 2000,
        "yf_ticker": "BSE-BANK.BO",
        "fallback_spot": 60500.0,
    },
}

SUPPORTED_INDEX_SYMBOLS: tuple[str, ...] = tuple(INDEX_CONFIGS.keys())


def get_index_config(symbol: str) -> IndexSpec:
    """Return the validated ``IndexSpec`` for ``symbol`` or raise ``KeyError``."""
    clean = symbol.strip().upper()
    if clean not in INDEX_CONFIGS:
        supported = ", ".join(SUPPORTED_INDEX_SYMBOLS)
        raise KeyError(f"Unsupported index symbol '{symbol}'. Supported indices: {supported}.")
    return INDEX_CONFIGS[clean]


def get_index_metadata_payload(symbol: str) -> dict[str, str | int | float]:
    """Return serializable metadata fields for REST and WebSocket payloads."""
    clean = symbol.strip().upper()
    cfg = get_index_config(clean)
    return {
        "symbol": clean,
        "exchange": cfg["exchange"],
        "display_name": cfg["display_name"],
        "lot_size": cfg["lot_size"],
        "strike_step": cfg["strike_step"],
        "chart_window": cfg["chart_window"],
        "yf_ticker": cfg["yf_ticker"],
        "fallback_spot": cfg["fallback_spot"],
    }
