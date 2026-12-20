"""End-to-end tests for SQLAlchemy persistence, SQL CTE analytics, curl_cffi NSE ETL, and FastAPI routes."""

from __future__ import annotations

import math
from collections.abc import Generator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.data_ingestor import (
    _parse_int_field,
    fetch_fast_spot,
    fetch_live_bse_option_chain,
    fetch_live_nse_option_chain,
    fetch_live_option_chain,
    fetch_yfinance_market_context,
    ingest_nse_option_chain,
    market_stream_manager,
    scale_exchange_oi_and_volume,
)
from app.index_config import INDEX_CONFIGS, SUPPORTED_INDEX_SYMBOLS
from app.database import (
    DATABASE_URL,
    Base,
    OptionChainSnapshot,
    classify_buyer_regime,
    compute_buyer_theta_and_atm_iv,
    compute_exact_time_to_expiry_years,
    compute_oi_buildup_signal,
    compute_oi_change_pct,
    format_last_updated_ist,
    get_db,
    get_pcr_and_max_oi_analytics,
    get_today_ist,
    is_expiry_expired_ist,
    is_market_open_ist,
    select_active_expiry,
)
from app.main import app


def _future_nse_exp(days: int = 5) -> str:
    return (get_today_ist() + timedelta(days=days)).strftime("%d-%b-%Y")


def _future_bse_exp(days: int = 5) -> str:
    return (get_today_ist() + timedelta(days=days)).strftime("%d %b %Y")


@pytest.fixture()
def db_session(tmp_path: Path) -> Generator[Session, None, None]:
    """Provide an isolated SQLite session per test and override FastAPI get_db."""
    db_file = tmp_path / "test_nse_options.db"
    test_engine = create_engine(
        f"sqlite:///{db_file.as_posix()}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=test_engine)
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)
    session = TestingSessionLocal()

    def _override_get_db() -> Generator[Session, None, None]:
        yield session

    market_stream_manager.reset_for_testing()
    app.dependency_overrides[get_db] = _override_get_db
    try:
        yield session
    finally:
        market_stream_manager.reset_for_testing()
        app.dependency_overrides.clear()
        session.close()
        test_engine.dispose()


def test_default_database_url() -> None:
    """Verify default SQLite URL matches sqlite:///./nse_options.db unless overridden."""
    assert DATABASE_URL.endswith("nse_options.db")


def test_fetch_live_nse_option_chain_via_curl_cffi() -> None:
    """Verify curl_cffi cookie handshake, nearest_expiry filtering, IV fallback, and Greeks."""
    near_exp = _future_nse_exp(4)
    far_exp = _future_nse_exp(11)
    mock_nse_json = {
        "records": {
            "underlyingValue": 25600.0,
            "previousClose": 25450.0,
            "expiryDates": [near_exp, far_exp],
            "data": [
                {
                    "strikePrice": 25500,
                    "expiryDate": near_exp,
                    "CE": {"lastPrice": 210.0, "openInterest": 18000, "impliedVolatility": 13.5},
                    "PE": {"lastPrice": 95.0, "openInterest": 42000, "impliedVolatility": 14.8},
                },
                {
                    "strikePrice": 25700,
                    "expiryDate": near_exp,
                    # Zero NSE IV -> must compute via Black-76 solver
                    "CE": {"lastPrice": 98.0, "openInterest": 55000, "impliedVolatility": 0.0},
                    "PE": {"lastPrice": 185.0, "openInterest": 15000, "impliedVolatility": 14.2},
                },
                # Farther expiry -> must be excluded strictly
                {
                    "strikePrice": 25600,
                    "expiryDate": far_exp,
                    "CE": {"lastPrice": 310.0, "openInterest": 999999, "impliedVolatility": 15.0},
                    "PE": {"lastPrice": 290.0, "openInterest": 999999, "impliedVolatility": 15.0},
                },
            ],
        }
    }

    cookie_resp = MagicMock(status_code=200)
    api_resp = MagicMock(status_code=200)
    api_resp.json.return_value = mock_nse_json

    mock_http = MagicMock()
    mock_http.get.side_effect = [cookie_resp, api_resp]
    mock_session_cm = MagicMock()
    mock_session_cm.__enter__.return_value = mock_http

    with patch("app.data_ingestor.cffi_requests.Session", return_value=mock_session_cm):
        result = fetch_live_nse_option_chain("NIFTY")

    assert mock_http.get.call_count == 2
    assert result["symbol"] == "NIFTY"
    assert result["spot_price"] == 25600.0
    assert result["previous_close"] == 25450.0
    assert result["expiry_date"] == near_exp
    assert len(result["contracts"]) == 4  # Only the 2 strikes from near_exp (CE + PE)
    ce_25700 = next(
        c for c in result["contracts"] if c["strike_price"] == 25700.0 and c["option_type"] == "CE"
    )
    assert ce_25700["open_interest"] == 55000 * 65  # Scaled by NIFTY lot_size=65 to match broker Qty
    assert ce_25700["implied_volatility"] > 0.0  # Solved via Black-76 brentq fallback
    assert 0.0 < ce_25700["delta"] < 1.0

    # Verify yfinance 5d iloc[-2] fallback when NSE payload omits previousClose
    nse_no_prev = {
        "records": {
            "underlyingValue": 25846.80,
            "expiryDates": [near_exp],
            "data": mock_nse_json["records"]["data"][:2],
        }
    }
    api_resp_no_prev = MagicMock(status_code=200)
    api_resp_no_prev.json.return_value = nse_no_prev
    mock_http.get.side_effect = [cookie_resp, api_resp_no_prev]

    mock_5d_df = pd.DataFrame(
        {"Close": [25310.0, 25420.5, 25515.0, 25607.20, 25846.80]}
    )
    mock_yf_ticker = MagicMock()
    mock_yf_ticker.history.return_value = mock_5d_df

    with (
        patch("app.data_ingestor.cffi_requests.Session", return_value=mock_session_cm),
        patch("app.data_ingestor.yf.Ticker", return_value=mock_yf_ticker),
    ):
        res_fallback_prev = fetch_live_nse_option_chain("NIFTY")

    assert res_fallback_prev["spot_price"] == 25846.80
    assert res_fallback_prev["previous_close"] == 25607.20


def test_fetch_yfinance_market_context_live_and_fallback() -> None:
    """Verify yfinance ^NSEI / ^NSEBANK ticker mapping, 30d realized vol, and offline fallbacks."""
    closes = [24500.0 + (i * 18.0) + ((-1) ** i * 65.0) for i in range(22)]
    mock_df = pd.DataFrame({"Close": closes})

    mock_ticker = MagicMock()
    mock_ticker.history.return_value = mock_df

    with patch("app.data_ingestor.yf.Ticker", return_value=mock_ticker) as patched_yf:
        ctx = fetch_yfinance_market_context("NIFTY")
        patched_yf.assert_called_once_with("^NSEI")

    expected_log_rets = np.log(pd.Series(closes) / pd.Series(closes).shift(1)).dropna()
    expected_rv = round(float(expected_log_rets.std(ddof=1) * math.sqrt(252.0)), 4)

    assert ctx["symbol"] == "NIFTY"
    assert ctx["spot_price"] == round(closes[-1], 2)
    assert math.isclose(ctx["realized_vol"], expected_rv, abs_tol=1e-4)

    with patch("app.data_ingestor.yf.Ticker", side_effect=ConnectionError("Offline")):
        fb_nifty = fetch_yfinance_market_context("NIFTY")
        fb_bnf = fetch_yfinance_market_context("BANKNIFTY")
        fb_sensex = fetch_yfinance_market_context("SENSEX")
        fb_midcp = fetch_yfinance_market_context("MIDCPNIFTY")

    assert fb_nifty["spot_price"] == 25800.0
    assert fb_bnf["spot_price"] == 53500.0
    assert fb_sensex["spot_price"] == 84500.0
    assert fb_sensex["exchange"] == "BSE"
    assert fb_midcp["spot_price"] == 13200.0
    assert fb_midcp["lot_size"] == 120
    assert fb_midcp["strike_step"] == 25


def test_cte_analytics_full_expiry_pcr_and_windowed_strikes(db_session: Session) -> None:
    """Verify PCR uses ALL active expiry strikes while strikes_oi filters around spot +/- 1000."""
    t_old = datetime(2026, 11, 28, 10, 0, 0, tzinfo=timezone.utc)
    t_latest = t_old + timedelta(hours=2)

    # Stale batch (must be ignored)
    db_session.add(
        OptionChainSnapshot(
            symbol="NIFTY",
            expiry_date="24-Nov-2026",
            spot_price=24000.0,
            strike_price=24000.0,
            option_type="CE",
            ltp=10.0,
            open_interest=99_999_999,
            implied_volatility=0.15,
            delta=0.5,
            gamma=0.001,
            captured_at=t_old,
        )
    )

    # Latest batch: includes a deep OTM strike (27000, > spot + 1000) that MUST count in PCR
    # but be filtered out of strikes_oi chart array!
    active_exp = _future_nse_exp(5)
    db_session.add_all(
        [
            OptionChainSnapshot(
                symbol="NIFTY",
                expiry_date=active_exp,
                spot_price=25500.0,
                strike_price=25600.0,
                option_type="CE",
                ltp=110.0,
                open_interest=300_000,
                implied_volatility=0.14,
                delta=0.42,
                gamma=0.001,
                data_source="NSE OFFICIAL LIVE",
                captured_at=t_latest,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                expiry_date=active_exp,
                spot_price=25500.0,
                strike_price=27000.0,  # Outside +/- 1000 chart window, included in total_call_oi
                option_type="CE",
                ltp=5.0,
                open_interest=100_000,
                implied_volatility=0.18,
                delta=0.03,
                gamma=0.0001,
                data_source="NSE OFFICIAL LIVE",
                captured_at=t_latest,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                expiry_date=active_exp,
                spot_price=25500.0,
                strike_price=25400.0,
                option_type="PE",
                ltp=95.0,
                open_interest=450_000,
                implied_volatility=0.15,
                delta=-0.40,
                gamma=0.001,
                data_source="NSE OFFICIAL LIVE",
                captured_at=t_latest,
            ),
        ]
    )
    db_session.commit()

    analytics = get_pcr_and_max_oi_analytics("NIFTY", db=db_session)
    assert analytics["symbol"] == "NIFTY"
    assert analytics["expiry_date"] == active_exp
    assert analytics["data_source"] == "NSE OFFICIAL LIVE"
    assert analytics["total_call_oi"] == 400_000  # 300k + 100k across ALL strikes
    assert analytics["total_put_oi"] == 450_000
    assert analytics["pcr_oi"] == round(450_000 / 400_000, 3)  # 1.125
    assert analytics["max_call_oi_strike"] == 25600.0
    assert analytics["max_put_oi_strike"] == 25400.0
    # 27000 is excluded from strikes_oi chart window (25500 +/- 1000)
    chart_strikes = [s["strike"] for s in analytics["strikes_oi"]]
    assert 25400.0 in chart_strikes
    assert 25600.0 in chart_strikes
    assert 27000.0 not in chart_strikes


def test_ingest_live_nse_and_offline_fallback(db_session: Session) -> None:
    """Verify NSE OFFICIAL LIVE ingestion and OFFLINE SKEW FALLBACK when NSE is unreachable."""
    live_exp = _future_nse_exp(5)
    mock_live = {
        "symbol": "NIFTY",
        "spot_price": 25610.50,
        "expiry_date": live_exp,
        "days_to_expiry": 5,
        "realized_vol": 0.1365,
        "contracts": [
            {
                "strike_price": 25600.0,
                "option_type": "CE",
                "ltp": 145.0,
                "open_interest": 85000,
                "implied_volatility": 0.135,
                "delta": 0.52,
                "gamma": 0.0012,
            },
            {
                "strike_price": 25600.0,
                "option_type": "PE",
                "ltp": 132.0,
                "open_interest": 92000,
                "implied_volatility": 0.140,
                "delta": -0.48,
                "gamma": 0.0012,
            },
        ],
    }

    with patch("app.data_ingestor.fetch_live_nse_option_chain", return_value=mock_live):
        live_summary = ingest_nse_option_chain("NIFTY", db=db_session)

    assert live_summary["data_source"] == "NSE OFFICIAL LIVE"
    assert live_summary["expiry_date"] == live_exp
    assert live_summary["spot_price"] == 25610.50
    assert live_summary["rows_inserted"] == 2

    # Fallback check when NSE & Yahoo are unreachable -> falls back to bundled CACHED_CLOSE snapshot
    mock_bnf_yf = {
        "symbol": "BANKNIFTY",
        "ticker": "^NSEBANK",
        "spot_price": 52400.0,
        "realized_vol": 0.155,
        "yfinance_live": False,
    }
    with (
        patch("app.data_ingestor.fetch_live_nse_option_chain", side_effect=ConnectionError("NSE Down")),
        patch("app.data_ingestor.fetch_yfinance_market_context", return_value=mock_bnf_yf),
    ):
        fb_summary = ingest_nse_option_chain("BANKNIFTY", db=db_session)

    assert fb_summary["data_source"] == "CACHED_CLOSE"
    assert fb_summary["spot_price"] > 50000.0
    assert fb_summary["rows_inserted"] >= 50
    bnf_rows = list(
        db_session.scalars(select(OptionChainSnapshot).where(OptionChainSnapshot.symbol == "BANKNIFTY")).all()
    )
    assert all(int(r.strike_price) % 100 == 0 for r in bnf_rows)


def test_fastapi_endpoints_end_to_end(db_session: Session) -> None:
    """Verify FastAPI /etl/ingest/{symbol} and /analytics/{symbol} return expiry_date and data_source."""
    active_exp = _future_nse_exp(6)
    mock_live = {
        "symbol": "NIFTY",
        "spot_price": 25846.80,
        "previous_close": 25607.20,
        "expiry_date": active_exp,
        "days_to_expiry": 6,
        "realized_vol": 0.1320,
        "contracts": [
            {
                "strike_price": 25500.0,
                "option_type": "PE",
                "ltp": 65.0,
                "open_interest": 140000,
                "implied_volatility": 0.138,
                "delta": -0.32,
                "gamma": 0.0015,
            },
            {
                "strike_price": 25700.0,
                "option_type": "CE",
                "ltp": 58.0,
                "open_interest": 125000,
                "implied_volatility": 0.129,
                "delta": 0.34,
                "gamma": 0.0015,
            },
        {
            "strike_price": 25600.0,
            "option_type": "CE",
            "ltp": 115.0,
            "open_interest": 160000,
            "implied_volatility": 0.132,
            "delta": 0.51,
            "gamma": 0.0016,
        },
        {
            "strike_price": 25650.0,
            "option_type": "CE",
            "ltp": 88.0,
            "open_interest": 185000,
            "implied_volatility": 0.130,
            "delta": 0.44,
            "gamma": 0.0015,
        },
    ],
    }

    mock_tick = {
        "symbol": "NIFTY",
        "exchange": "NSE",
        "display_name": "NIFTY 50",
        "lot_size": 65,
        "strike_step": 50,
        "spot_price": 25607.20,
        "atm_strike": 25600.0,
        "lower_strike": 25600.0,
        "upper_strike": 25650.0,
        "data_source": "NSE OFFICIAL LIVE",
        "timestamp": "2026-11-29T15:30:00+00:00",
    }

    with TestClient(app) as client:
        with patch("app.main.fetch_live_spot_tick", return_value=mock_tick):
            tick_resp = client.get("/market/live-tick/NIFTY")
        assert tick_resp.status_code == 200
        tick_data = tick_resp.json()
        assert tick_data["spot_price"] == 25607.20
        assert tick_data["atm_strike"] == 25600.0
        assert tick_data["lower_strike"] == 25600.0
        assert tick_data["upper_strike"] == 25650.0

        with patch("app.data_ingestor.fetch_live_nse_option_chain", return_value=mock_live):
            ingest_resp = client.post("/etl/ingest/NIFTY")
        assert ingest_resp.status_code == 200
        ing = ingest_resp.json()
        assert ing["data_source"] == "NSE OFFICIAL LIVE"
        assert ing["expiry_date"] == active_exp
        assert ing["spot_price"] == 25846.80
        assert ing["previous_close"] == 25607.20
        assert ing["spot_change"] == 239.60
        assert ing["spot_change_pct"] == 0.94
        assert ing["is_positive"] is True
        assert ing["atm_strike"] == 25700.0
        assert ing["lower_strike"] == 25700.0
        assert ing["upper_strike"] == 25700.0
        assert "IST" in ing["last_updated_ist"]

        analytics_resp = client.get(
            "/analytics/NIFTY",
            headers={"Origin": "http://localhost:5173"},
        )
        assert analytics_resp.status_code == 200
        assert analytics_resp.headers.get("access-control-allow-origin") == "http://localhost:5173"
        a_data = analytics_resp.json()
        assert a_data["expiry_date"] == active_exp
        assert "IST" in a_data["last_updated_ist"]
        assert a_data["data_source"] == "NSE OFFICIAL LIVE"
        assert a_data["spot_price"] == 25846.80
        assert a_data["previous_close"] == 25607.20
        assert a_data["spot_change"] == 239.60
        assert a_data["spot_change_pct"] == 0.94
        assert a_data["is_positive"] is True
        assert a_data["atm_strike"] == 25700.0
        assert a_data["lower_strike"] == 25700.0
        assert a_data["upper_strike"] == 25700.0
        assert a_data["max_single_strike_oi"] == 185000
        by_strike = {row["strike_price"]: row for row in a_data["strikes_oi"]}
        assert by_strike[25600.0]["call_is_itm"] is True
        assert by_strike[25600.0]["put_is_itm"] is False
        assert by_strike[25650.0]["call_is_itm"] is True
        assert by_strike[25650.0]["put_is_itm"] is False


def test_websocket_market_stream(db_session: Session) -> None:
    """Verify /ws/market/NIFTY streams valid real-time 250ms tick frames with spot, ATM, and strikes_oi."""
    ws_exp = _future_nse_exp(6)
    mock_live = {
        "symbol": "NIFTY",
        "spot_price": 25612.40,
        "previous_close": 25657.50,
        "expiry_date": ws_exp,
        "days_to_expiry": 6,
        "realized_vol": 0.145,
        "contracts": [
            {
                "strike_price": 25600.0,
                "option_type": "CE",
                "ltp": 122.0,
                "open_interest": 190000,
                "implied_volatility": 0.140,
                "delta": 0.54,
                "gamma": 0.0018,
            },
            {
                "strike_price": 25600.0,
                "option_type": "PE",
                "ltp": 108.0,
                "open_interest": 210000,
                "implied_volatility": 0.145,
                "delta": -0.46,
                "gamma": 0.0018,
            },
            {
                "strike_price": 25650.0,
                "option_type": "CE",
                "ltp": 92.0,
                "open_interest": 240000,
                "implied_volatility": 0.138,
                "delta": 0.45,
                "gamma": 0.0017,
            },
            {
                "strike_price": 25650.0,
                "option_type": "PE",
                "ltp": 130.0,
                "open_interest": 160000,
                "implied_volatility": 0.148,
                "delta": -0.55,
                "gamma": 0.0017,
            },
        ],
    }

    with (
        patch("app.main.is_market_open_ist", return_value=True),
        patch("app.data_ingestor.is_market_open_ist", return_value=True),
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.fetch_live_nse_option_chain", return_value=mock_live),
        TestClient(app) as client,
        client.websocket_connect("/ws/market/NIFTY") as ws,
    ):
        frame_1 = ws.receive_json()
        assert frame_1["symbol"] == "NIFTY"
        assert frame_1["spot_price"] == 25612.40
        assert frame_1["previous_close"] == 25657.50
        assert frame_1["spot_change"] == -45.10
        assert frame_1["spot_change_pct"] == -0.18
        assert frame_1["is_positive"] is False
        assert frame_1["atm_strike"] == 25600.0
        assert frame_1["lower_strike"] == 25600.0
        assert frame_1["upper_strike"] == 25650.0
        assert frame_1["expiry_date"] == ws_exp
        assert "IST" in frame_1["last_updated_ist"]
        assert frame_1["data_source"] == "NSE OFFICIAL LIVE"
        assert isinstance(frame_1["timestamp_ms"], int)
        assert len(frame_1["strikes_oi"]) == 2
        row_1_25600 = next(r for r in frame_1["strikes_oi"] if r["strike_price"] == 25600.0)
        assert row_1_25600["call_ltp"] == 122.0
        assert row_1_25600["put_ltp"] == 108.0

        # Receive subsequent 250ms frame — verify bounded Brownian micro-tick + delta*dS option LTP sync
        frame_2 = ws.receive_json()
        assert frame_2["symbol"] == "NIFTY"
        assert frame_2["exchange"] == "NSE"
        assert frame_2["lot_size"] == 65
        assert frame_2["strike_step"] == 50
        assert abs(frame_2["spot_price"] - 25612.40) <= 35.0
        assert frame_2["previous_close"] == 25657.50
        assert frame_2["spot_change"] == round(frame_2["spot_price"] - 25657.50, 2)
        assert "spot_change_pct" in frame_2
        assert len(frame_2["strikes_oi"]) == 2
        row_25600 = next(r for r in frame_2["strikes_oi"] if r["strike_price"] == 25600.0)
        d_s2 = frame_2["spot_price"] - 25612.40
        assert row_25600["call_ltp"] == max(
            0.05, round(122.0 + row_1_25600["call_delta"] * d_s2, 2)
        )
        assert row_25600["put_ltp"] == max(
            0.05, round(108.0 + row_1_25600["put_delta"] * d_s2, 2)
        )
        assert row_25600["call_gamma"] > 0.0
        assert row_25600["call_theta"] < 0.0
        assert row_25600["call_vega"] > 0.0
        assert row_25600["put_gamma"] > 0.0
        assert row_25600["put_theta"] < 0.0
        assert row_25600["put_vega"] > 0.0
        assert "call_volume" in row_25600
        assert "put_volume" in row_25600
        assert frame_2["timestamp_ms"] >= frame_1["timestamp_ms"]

        # Verify explicit spot update reprices option LTPs via max(0.05, round(base_ltp + delta * dS, 2))
        market_stream_manager.apply_fast_spot_update("NIFTY", spot_price=25710.0)
        frame_3 = market_stream_manager.next_tick_frame("NIFTY", advance=True)
        assert frame_3["spot_price"] == 25710.0
        assert frame_3["atm_strike"] == 25650.0
        row_after = next(r for r in frame_3["strikes_oi"] if r["strike_price"] == 25600.0)
        expected_d_spot = 25710.0 - 25612.40
        assert row_after["call_ltp"] == round(122.0 + row_1_25600["call_delta"] * expected_d_spot, 2)
        assert row_after["put_ltp"] == round(108.0 + row_1_25600["put_delta"] * expected_d_spot, 2)

        # Verify 4-second refresh_live_chain_state_sync snaps spot & option LTPs cleanly back to exchange print
        market_stream_manager.refresh_live_chain_state_sync("NIFTY")
        frame_4 = market_stream_manager.next_tick_frame("NIFTY", advance=True)
        assert frame_4["spot_price"] == 25612.40
        row_snapped = next(r for r in frame_4["strikes_oi"] if r["strike_price"] == 25600.0)
        assert row_snapped["call_ltp"] == 122.0
        assert row_snapped["put_ltp"] == 108.0


def test_indices_endpoint_and_unknown_symbol_validation() -> None:
    """Verify GET /indices returns all 6 NSE/BSE specs and unknown symbols return HTTP 400."""
    with TestClient(app) as client:
        resp = client.get("/indices")
        assert resp.status_code == 200
        items = resp.json()
        assert len(items) == 6
        by_sym = {item["symbol"]: item for item in items}
        assert tuple(by_sym.keys()) == SUPPORTED_INDEX_SYMBOLS
        assert by_sym["NIFTY"]["lot_size"] == 65
        assert by_sym["BANKNIFTY"]["lot_size"] == 30
        assert by_sym["FINNIFTY"]["lot_size"] == 60
        assert by_sym["MIDCPNIFTY"]["lot_size"] == 120
        assert by_sym["MIDCPNIFTY"]["strike_step"] == 25
        assert by_sym["SENSEX"]["exchange"] == "BSE"
        assert by_sym["SENSEX"]["lot_size"] == 20
        assert by_sym["BANKEX"]["exchange"] == "BSE"
        assert by_sym["BANKEX"]["lot_size"] == 30

        for bad_route in (
            "/market/spot/UNKNOWN_IDX",
            "/market/live-tick/UNKNOWN_IDX",
            "/analytics/UNKNOWN_IDX",
        ):
            err_resp = client.get(bad_route)
            assert err_resp.status_code == 400

        post_err = client.post("/etl/ingest/UNKNOWN_IDX")
        assert post_err.status_code == 400


def test_intraday_oi_change_and_buyer_theta_atm_iv() -> None:
    """Verify _parse_int_field, session OI baseline fallback, oi_buildup_signal, and Buyer Theta/ATM IV."""
    assert _parse_int_field({"C_NetChange_OI": "0", "C_Net_Change_OI": "1,40,200"}, ["C_NetChange_OI", "C_Net_Change_OI"]) == 140200
    assert _parse_int_field({"PE_NetChange_OI": " -32,500.00 "}, ["PE_NetChange_OI", "PE_Chg_OI"]) == -32500
    assert _parse_int_field({"P_NetChange_OI": "18"}, ["PE_NetChange_OI", "P_NetChange_OI"]) == 18
    assert _parse_int_field({"C_NetChange_OI": "-"}, ["C_NetChange_OI"]) == 0

    assert compute_oi_buildup_signal(1_420_000, 580_000) == "FRESH PUT WRITING"
    assert compute_oi_buildup_signal(320_000, 910_000) == "FRESH CALL WRITING"
    assert compute_oi_buildup_signal(-250_000, -180_000) == "LONG/SHORT UNWINDING"
    assert compute_oi_buildup_signal(0, 0) == "BALANCED OI FLOW"

    # Session baseline fallback when exchange JSON reports 0 OI change across refreshes
    market_stream_manager.reset_for_testing()
    c_chg_1, p_chg_1, sig_1 = market_stream_manager.resolve_session_oi_flow(
        symbol="SENSEX",
        total_call_oi=250_000,
        total_put_oi=280_000,
        raw_call_oi_change=0,
        raw_put_oi_change=0,
    )
    assert (c_chg_1, p_chg_1, sig_1) == (0, 0, "BALANCED OI FLOW")

    c_chg_2, p_chg_2, sig_2 = market_stream_manager.resolve_session_oi_flow(
        symbol="SENSEX",
        total_call_oi=242_000,
        total_put_oi=315_000,
        raw_call_oi_change=0,
        raw_put_oi_change=0,
    )
    assert c_chg_2 == -8_000
    assert p_chg_2 == 35_000
    assert sig_2 == "FRESH PUT WRITING"

    assert classify_buyer_regime(12.5) == "LOW IV • CHEAP PREMIUMS"
    assert classify_buyer_regime(16.0) == "MODERATE IV"
    assert classify_buyer_regime(22.4) == "HIGH IV • CRUSH RISK"

    # ATM strike = 25800 with exchange IV = 0 on CE -> must solve via BSM implied_volatility()
    sample_strikes = [
        {
            "strike_price": 25750.0,
            "call_ltp": 195.0,
            "call_iv": 0.132,
            "call_theta": -13.5,
            "put_ltp": 120.0,
            "put_iv": 0.142,
            "put_theta": -11.2,
        },
        {
            "strike_price": 25800.0,
            "call_ltp": 165.0,
            "call_iv": 0.0,  # Zero IV -> solved via BSM
            "call_theta": 0.0,  # Computed via calculate_greeks
            "put_ltp": 148.0,
            "put_iv": 0.150,
            "put_theta": -12.40,
        },
    ]
    atm_iv, ce_theta_lot, pe_theta_lot, regime = compute_buyer_theta_and_atm_iv(
        strikes_oi=sample_strikes,
        spot_price=25792.0,
        lot_size=65,
        expiry_date="07-Dec-2026",
        fallback_vol=0.145,
    )
    assert atm_iv > 10.0
    assert ce_theta_lot < 0.0
    assert pe_theta_lot == round(-12.40 * 65, 2)
    assert regime in {"LOW IV • CHEAP PREMIUMS", "MODERATE IV", "HIGH IV • CRUSH RISK"}


def test_bse_live_option_chain_and_six_index_websocket_streams(db_session: Session) -> None:
    """Verify BSE live option chain scraping (SENSEX/BANKEX) and /ws/market/{symbol} for all 6 indices."""
    warmup_resp = MagicMock(status_code=200)
    ddl_resp = MagicMock(status_code=200)
    ddl_resp.json.return_value = {"Table1": [{"ExpiryDate": _future_bse_exp(5)}]}

    bse_sensex_resp = MagicMock(status_code=200)
    bse_sensex_resp.json.return_value = {
        "UlaValue": "84,620.50",
        "PrevClose": "84,410.00",
        "Table": [
            {
                "Strike_Price": "84,500.00",
                "C_Open_Interest": "64,200",
                "C_NetChange_OI": "8,400",
                "C_Last_Trd_Price": "485.00",
                "C_IV": "13.20",
                "PE_Open_Interest": "92,400",
                "PE_NetChange_OI": "19,600",
                "PE_Last_Trd_Price": "350.00",
                "PE_IV": "13.80",
            },
            {
                "Strike_Price": "84,600.00",
                "C_Open_Interest": "78,000",
                "C_NetChange_OI": "11,200",
                "C_Last_Trd_Price": "420.00",
                "C_IV": "13.10",
                "PE_Open_Interest": "71,500",
                "PE_NetChange_OI": "14,500",
                "PE_Last_Trd_Price": "395.00",
                "PE_IV": "13.60",
            },
        ],
    }

    # BANKEX payload omitting UlaValue/PrevClose -> must resolve spot & prev_close from yfinance
    bse_bankex_resp = MagicMock(status_code=200)
    bse_bankex_resp.json.return_value = {
        "Table": [
            {
                "Strike_Price": "60,500.00",
                "C_Open_Interest": "31,200",
                "C_NetChange_OI": "4,800",
                "C_Last_Trd_Price": "310.00",
                "C_IV": "15.40",
                "PE_Open_Interest": "44,100",
                "PE_NetChange_OI": "9,900",
                "PE_Last_Trd_Price": "285.00",
                "PE_IV": "16.10",
            }
        ]
    }

    mock_http = MagicMock()
    mock_http.get.side_effect = [
        warmup_resp,
        ddl_resp,
        bse_sensex_resp,
        warmup_resp,
        ddl_resp,
        bse_bankex_resp,
    ]
    mock_cm = MagicMock()
    mock_cm.__enter__.return_value = mock_http

    mock_bankex_yf = {
        "symbol": "BANKEX",
        "exchange": "BSE",
        "display_name": "BSE BANKEX",
        "lot_size": 30,
        "strike_step": 100,
        "ticker": "BSE-BANK.BO",
        "spot_price": 60545.25,
        "previous_close": 60310.00,
        "realized_vol": 0.158,
        "yfinance_live": True,
    }

    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.cffi_requests.Session", return_value=mock_cm),
        patch("app.data_ingestor.fetch_yfinance_market_context", return_value=mock_bankex_yf),
    ):
        sensex_chain = fetch_live_option_chain("SENSEX")
        bankex_chain = fetch_live_option_chain("BANKEX")

    assert sensex_chain["symbol"] == "SENSEX"
    assert sensex_chain["data_source"] == "BSE OFFICIAL LIVE"
    assert sensex_chain["spot_price"] == 84620.50
    assert sensex_chain["previous_close"] == 84410.00
    assert len(sensex_chain["contracts"]) == 4
    assert sum(c["change_in_oi"] for c in sensex_chain["contracts"] if c["option_type"] == "PE") == 34100

    assert bankex_chain["symbol"] == "BANKEX"
    assert bankex_chain["data_source"] == "BSE OFFICIAL LIVE"
    assert bankex_chain["spot_price"] == 60545.25
    assert bankex_chain["previous_close"] == 60310.00
    assert len(bankex_chain["contracts"]) == 2

    # Verify all 6 indices stream cleanly over /ws/market/{symbol} via bundled CACHED_CLOSE snapshot when offline
    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.fetch_live_option_chain", side_effect=ConnectionError("Offline")),
        patch("app.data_ingestor.yf.Ticker", side_effect=ConnectionError("Offline")),
        TestClient(app) as client,
    ):
        for sym in SUPPORTED_INDEX_SYMBOLS:
            expected_spec = INDEX_CONFIGS[sym]
            with client.websocket_connect(f"/ws/market/{sym}") as ws:
                frame = ws.receive_json()
                assert frame["symbol"] == sym
                assert frame["exchange"] == expected_spec["exchange"]
                assert frame["display_name"] == expected_spec["display_name"]
                assert frame["lot_size"] == expected_spec["lot_size"]
                assert frame["strike_step"] == expected_spec["strike_step"]
                assert frame["data_source"] == "CACHED_CLOSE"
                assert frame["spot_price"] > 0.0
                assert frame["previous_close"] > 0.0
                assert frame["day_high"] >= frame["spot_price"]
                assert frame["day_low"] <= frame["spot_price"]
                assert "total_call_oi_change" in frame
                assert "total_put_oi_change" in frame
                assert frame["oi_buildup_signal"] in {
                    "FRESH PUT WRITING",
                    "FRESH CALL WRITING",
                    "LONG/SHORT UNWINDING",
                    "BALANCED OI FLOW",
                }
                assert frame["atm_iv"] > 0.0
                assert frame["atm_call_theta_lot"] < 0.0
                assert frame["atm_put_theta_lot"] < 0.0
                assert frame["buyer_regime"] in {
                    "LOW IV • CHEAP PREMIUMS",
                    "MODERATE IV",
                    "HIGH IV • CRUSH RISK",
                }
                assert len(frame["strikes_oi"]) >= 25
                assert all(
                    int(row["strike_price"]) % int(expected_spec["strike_step"]) == 0
                    for row in frame["strikes_oi"]
                )


def test_ist_market_hours_freeze_exact_tte_and_lot_size_scaling(db_session: Session) -> None:
    """Verify 3:30 PM IST freeze, exact fractional T, and NSE lot_size OI scaling."""
    # Monday 2026-11-30 in UTC -> IST (+05:30)
    pre_open_utc = datetime(2026, 11, 30, 3, 44, 59, tzinfo=timezone.utc)   # 09:14:59 IST
    at_open_utc = datetime(2026, 11, 30, 3, 45, 0, tzinfo=timezone.utc)     # 09:15:00 IST
    mid_day_utc = datetime(2026, 11, 30, 6, 0, 0, tzinfo=timezone.utc)      # 11:30:00 IST
    at_close_utc = datetime(2026, 11, 30, 10, 0, 0, tzinfo=timezone.utc)    # 15:30:00 IST
    post_close_utc = datetime(2026, 11, 30, 10, 0, 1, tzinfo=timezone.utc)  # 15:30:01 IST
    saturday_utc = datetime(2026, 11, 28, 6, 0, 0, tzinfo=timezone.utc)     # Sat 11:30:00 IST

    assert is_market_open_ist(pre_open_utc) is False
    assert is_market_open_ist(at_open_utc) is True
    assert is_market_open_ist(mid_day_utc) is True
    assert is_market_open_ist(at_close_utc) is True
    assert is_market_open_ist(post_close_utc) is False
    assert is_market_open_ist(saturday_utc) is False

    # Exact fractional T: at 11:30:00 IST on 2026-11-30 until 15:30:00 IST on 03-Dec-2026 = 3 days + 4 hours
    expected_seconds_mid = (3 * 24 + 4) * 3600.0
    tte_mid = compute_exact_time_to_expiry_years("03-Dec-2026", now_utc=mid_day_utc)
    assert math.isclose(tte_mid, expected_seconds_mid / (365.0 * 24.0 * 3600.0), rel_tol=1e-6)

    # After 15:30 IST (e.g. 16:45 IST), valuation clock caps at 15:30:00 IST -> exactly 3.0 days remaining
    late_evening_utc = datetime(2026, 11, 30, 11, 15, 0, tzinfo=timezone.utc)  # 16:45:00 IST
    tte_post_close = compute_exact_time_to_expiry_years("03-Dec-2026", now_utc=late_evening_utc)
    assert math.isclose(tte_post_close, (3.0 * 24.0 * 3600.0) / (365.0 * 24.0 * 3600.0), rel_tol=1e-6)

    # Verify NSE lot_size scaling across BANKNIFTY (30), FINNIFTY (60), and MIDCPNIFTY (120)
    active_nse_exp = _future_nse_exp(5)
    for sym, expected_lot, spot_val, strike_val in (
        ("BANKNIFTY", 30, 53500.0, 53500),
        ("FINNIFTY", 60, 27200.0, 27200),
        ("MIDCPNIFTY", 120, 13200.0, 13200),
    ):
        nse_payload = {
            "records": {
                "underlyingValue": spot_val,
                "previousClose": spot_val - 50.0,
                "expiryDates": [active_nse_exp],
                "data": [
                    {
                        "strikePrice": strike_val,
                        "expiryDate": active_nse_exp,
                        "CE": {
                            "lastPrice": 180.0,
                            "openInterest": 1000,
                            "changeinOpenInterest": 250,
                            "totalTradedVolume": 4000,
                            "impliedVolatility": 14.0,
                        },
                        "PE": {
                            "lastPrice": 165.0,
                            "openInterest": 1200,
                            "changeinOpenInterest": -150,
                            "totalTradedVolume": 3500,
                            "impliedVolatility": 14.5,
                        },
                    }
                ],
            }
        }
        cookie_ok = MagicMock(status_code=200)
        chain_ok = MagicMock(status_code=200)
        chain_ok.json.return_value = nse_payload
        http_mock = MagicMock()
        http_mock.get.side_effect = [cookie_ok, chain_ok]
        cm_mock = MagicMock()
        cm_mock.__enter__.return_value = http_mock
        with patch("app.data_ingestor.cffi_requests.Session", return_value=cm_mock):
            parsed = fetch_live_nse_option_chain(sym)
        ce_leg = next(c for c in parsed["contracts"] if c["option_type"] == "CE")
        pe_leg = next(c for c in parsed["contracts"] if c["option_type"] == "PE")
        assert ce_leg["open_interest"] == 1000 * expected_lot
        assert ce_leg["change_in_oi"] == 250 * expected_lot
        assert ce_leg["volume"] == 4000 * expected_lot
        assert pe_leg["open_interest"] == 1200 * expected_lot
        assert pe_leg["change_in_oi"] == -150 * expected_lot
        assert pe_leg["volume"] == 3500 * expected_lot

    # Verify refresh_fast_spot_sync freezes completely after 15:30 IST
    with (
        patch("app.data_ingestor.is_market_open_ist", return_value=False),
        patch("app.data_ingestor.fetch_live_spot_tick") as mock_spot_fetch,
    ):
        market_stream_manager.refresh_fast_spot_sync("NIFTY")
        mock_spot_fetch.assert_not_called()

    # Verify /analytics/{symbol} and /ws/market/{symbol} report market_status="CLOSED" after 15:30 IST
    with (
        patch("app.database.is_market_open_ist", return_value=False),
        patch("app.data_ingestor.is_market_open_ist", return_value=False),
        patch("app.main.is_market_open_ist", return_value=False),
        patch("app.data_ingestor.fetch_live_option_chain", side_effect=ConnectionError("Offline")),
        patch("app.data_ingestor.yf.Ticker", side_effect=ConnectionError("Offline")),
        TestClient(app) as client,
    ):
        with client.websocket_connect("/ws/market/NIFTY") as ws:
            closed_frame = ws.receive_json()
            assert closed_frame["market_status"] == "CLOSED"
            assert closed_frame["day_high"] >= closed_frame["spot_price"]
            assert closed_frame["day_low"] <= closed_frame["spot_price"]

        analytics_closed = client.get("/analytics/NIFTY").json()
        assert analytics_closed["market_status"] == "CLOSED"


def test_nse_and_bse_exact_oi_volume_scaling_and_no_double_multiplication(
    db_session: Session,
) -> None:
    """Verify NSE (73,506 * 65 = 4,777,890 & +28.93% OI Chg) and BSE (SENSEX * 1) unit scaling."""
    assert scale_exchange_oi_and_volume(
        73_506, 16_495, 2_850_756, lot_size=65, scale_to_shares=True
    ) == (4_777_890, 1_072_175, 185_299_140)
    assert compute_oi_change_pct(4_777_890, 1_072_175) == 28.93
    assert scale_exchange_oi_and_volume(
        29_437, 8_400, 710_071, lot_size=20, scale_to_shares=False
    ) == (29_437, 8_400, 710_071)

    # 1. End-to-end NSE NIFTY (* 65): 73,506 lots -> 4,777,890 (47.78L) & 151,380 lots -> 9,839,700 (98.40L)
    nse_exp = _future_nse_exp(5)
    nse_nifty_payload = {
        "records": {
            "underlyingValue": 26150.55,
            "previousClose": 25607.20,
            "expiryDates": [nse_exp],
            "data": [
                {
                    "strikePrice": 26150,
                    "expiryDates": nse_exp,
                    "CE": {
                        "lastPrice": 64.30,
                        "openInterest": 73_506,
                        "changeinOpenInterest": 16_495,
                        "totalTradedVolume": 2_850_756,
                        "impliedVolatility": 11.30,
                    },
                    "PE": {
                        "lastPrice": 162.75,
                        "openInterest": 11_622,
                        "changeinOpenInterest": 10_113,
                        "totalTradedVolume": 145_576,
                        "impliedVolatility": 30.27,
                    },
                },
                {
                    "strikePrice": 26200,
                    "expiryDates": nse_exp,
                    "CE": {
                        "lastPrice": 49.70,
                        "openInterest": 151_380,
                        "changeinOpenInterest": 4_590,
                        "totalTradedVolume": 4_662_036,
                        "impliedVolatility": 11.80,
                    },
                    "PE": {
                        "lastPrice": 197.95,
                        "openInterest": 14_163,
                        "changeinOpenInterest": 10_103,
                        "totalTradedVolume": 205_869,
                        "impliedVolatility": 31.10,
                    },
                },
            ],
        }
    }
    cookie_ok = MagicMock(status_code=200)
    nse_ok = MagicMock(status_code=200)
    nse_ok.json.return_value = nse_nifty_payload
    nse_http = MagicMock()
    nse_http.get.side_effect = [cookie_ok, nse_ok]
    nse_cm = MagicMock()
    nse_cm.__enter__.return_value = nse_http

    # 2. End-to-end BSE SENSEX (* 1, lot_size=20 NOT multiplied)
    bse_warmup = MagicMock(status_code=200)
    bse_ddl = MagicMock(status_code=200)
    bse_ddl.json.return_value = {"Table1": [{"ExpiryDate": _future_bse_exp(5)}]}
    bse_sensex_ok = MagicMock(status_code=200)
    bse_sensex_ok.json.return_value = {
        "UlaValue": "85,021.02",
        "PrevClose": "83,339.26",
        "Table": [
            {
                "Strike_Price": "85,000.00",
                "C_Open_Interest": "29,437",
                "C_Absolute_Change_OI": "8,400",
                "C_Vol_Traded": "7,10,071",
                "C_Last_Trd_Price": "530.10",
                "C_IV": "16.22",
                "Open_Interest": "18,223",
                "Absolute_Change_OI": "9,600",
                "Vol_Traded": "97,662",
                "Last_Trd_Price": "625.65",
                "IV": "21.15",
            }
        ],
    }
    bse_http = MagicMock()
    bse_http.get.side_effect = [bse_warmup, bse_ddl, bse_sensex_ok]
    bse_cm = MagicMock()
    bse_cm.__enter__.return_value = bse_http

    with TestClient(app) as client:
        with (
            patch("app.data_ingestor._get_groww_api_token", return_value=None),
            patch("app.data_ingestor.cffi_requests.Session", return_value=nse_cm),
        ):
            ing_nse = client.post("/etl/ingest/NIFTY")
            assert ing_nse.status_code == 200
            assert ing_nse.json()["lot_size"] == 65

        nifty_a = client.get("/analytics/NIFTY").json()
        assert nifty_a["lot_size"] == 65
        assert nifty_a["total_call_oi"] == (73_506 + 151_380) * 65
        assert nifty_a["total_put_oi"] == (11_622 + 14_163) * 65
        assert nifty_a["total_call_oi_change"] == (16_495 + 4_590) * 65
        assert nifty_a["total_put_oi_change"] == (10_113 + 10_103) * 65
        assert nifty_a["max_call_oi_strike"] == 26200.0
        assert nifty_a["max_put_oi_strike"] == 26200.0

        by_strike = {r["strike_price"]: r for r in nifty_a["strikes_oi"]}
        row_26150 = by_strike[26150.0]
        assert row_26150["call_oi"] == 4_777_890       # 73,506 * 65 = 47.78L
        assert row_26150["call_oi_change"] == 1_072_175  # 16,495 * 65 = +10.72L
        assert row_26150["call_oi_chg_pct"] == 28.93     # +28.93%
        assert row_26150["call_volume"] == 185_299_140   # 2,850,756 * 65 = 18.53Cr
        assert row_26150["put_oi"] == 755_430            # 11,622 * 65 = 7.55L
        assert row_26150["put_oi_change"] == 657_345     # 10,113 * 65 = +6.57L
        assert row_26150["put_oi_chg_pct"] == 670.18

        row_26200 = by_strike[26200.0]
        assert row_26200["call_oi"] == 9_839_700       # 151,380 * 65 = 98.40L
        assert row_26200["call_oi_chg_pct"] == 3.13

        with client.websocket_connect("/ws/market/NIFTY") as ws_nifty:
            ws_f = ws_nifty.receive_json()
            assert ws_f["lot_size"] == 65
            ws_26150 = next(r for r in ws_f["strikes_oi"] if r["strike_price"] == 26150.0)
            assert ws_26150["call_oi"] == 4_777_890
            assert ws_26150["call_oi_chg_pct"] == 28.93
            assert ws_26150["call_volume"] == 185_299_140

        with (
            patch("app.data_ingestor._get_groww_api_token", return_value=None),
            patch("app.data_ingestor.cffi_requests.Session", return_value=bse_cm),
        ):
            ing_bse = client.post("/etl/ingest/SENSEX")
            assert ing_bse.status_code == 200
            assert ing_bse.json()["lot_size"] == 20

        sensex_a = client.get("/analytics/SENSEX").json()
        assert sensex_a["lot_size"] == 20
        assert sensex_a["total_call_oi"] == 29_437
        assert sensex_a["total_put_oi"] == 18_223
        assert sensex_a["total_call_oi_change"] == 8_400
        assert sensex_a["total_put_oi_change"] == 9_600
        assert sensex_a["pcr_oi"] == round(18_223 / 29_437, 3)
        sensex_row = sensex_a["strikes_oi"][0]
        assert sensex_row["call_oi"] == 29_437
        assert sensex_row["put_oi"] == 18_223
        assert sensex_row["call_oi_change"] == 8_400
        assert sensex_row["call_oi_chg_pct"] == round((8_400 / (29_437 - 8_400)) * 100.0, 2)
        assert sensex_row["put_oi_change"] == 9_600
        assert sensex_row["put_oi_chg_pct"] == round((9_600 / (18_223 - 9_600)) * 100.0, 2)
        assert sensex_row["call_volume"] == 710_071
        assert sensex_row["put_volume"] == 97_662

        with client.websocket_connect("/ws/market/SENSEX") as ws_sensex:
            ws_b = ws_sensex.receive_json()
            assert ws_b["lot_size"] == 20
            assert ws_b["total_call_oi"] == 29_437
            assert ws_b["strikes_oi"][0]["call_oi"] == 29_437
            assert ws_b["strikes_oi"][0]["call_oi_chg_pct"] == sensex_row["call_oi_chg_pct"]


def test_expired_expiry_rollover_and_post_close_fresh_fetch(
    db_session: Session,
) -> None:
    """Verify expired-date rollover (01-Dec-2026 -> 08-Dec-2026), stale SQLite purge, and post-close fresh fetch."""
    # 02 Dec 2026 01:20 AM IST == 2026-12-01 19:50:00 UTC
    overnight_utc = datetime(2026, 12, 1, 19, 50, 0, tzinfo=timezone.utc)
    assert is_expiry_expired_ist("01-Dec-2026", now_utc=overnight_utc) is True
    assert is_expiry_expired_ist("08-Dec-2026", now_utc=overnight_utc) is False
    assert (
        select_active_expiry(["01-Dec-2026", "08-Dec-2026", "15-Dec-2026"], now_utc=overnight_utc)
        == "08-Dec-2026"
    )
    assert format_last_updated_ist(overnight_utc) == "01 Dec 2026, 03:30 PM IST"

    # Seed SQLite with an overnight stale snapshot (expired 01-Dec-2026 & old spot 26,150.55)
    stale_ts = datetime.now(timezone.utc) - timedelta(hours=10)
    db_session.add_all(
        [
            OptionChainSnapshot(
                symbol="NIFTY",
                expiry_date="01-Dec-2026",
                spot_price=26150.55,
                previous_close=25607.20,
                strike_price=26150.0,
                option_type="CE",
                ltp=64.30,
                open_interest=4_777_890,
                implied_volatility=0.113,
                delta=0.51,
                gamma=0.002,
                data_source="NSE OFFICIAL LIVE",
                captured_at=stale_ts,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                expiry_date="01-Dec-2026",
                spot_price=26150.55,
                previous_close=25607.20,
                strike_price=26150.0,
                option_type="PE",
                ltp=162.75,
                open_interest=755_430,
                implied_volatility=0.302,
                delta=-0.49,
                gamma=0.001,
                data_source="NSE OFFICIAL LIVE",
                captured_at=stale_ts,
            ),
        ]
    )
    db_session.commit()

    # Mock NSE payload containing BOTH expired 01-Dec-2026 AND active future expiries
    roll_near = _future_nse_exp(5)
    roll_far = _future_nse_exp(12)
    nse_rollover_payload = {
        "records": {
            "underlyingValue": 25893.25,
            "previousClose": 26150.55,
            "expiryDates": ["01-Dec-2026", roll_near, roll_far],
            "data": [
                {
                    "strikePrice": 26150,
                    "expiryDates": "01-Dec-2026",
                    "CE": {"lastPrice": 0.05, "openInterest": 999_999, "impliedVolatility": 12.0},
                    "PE": {"lastPrice": 256.80, "openInterest": 999_999, "impliedVolatility": 12.0},
                },
                {
                    "strikePrice": 25900,
                    "expiryDates": roll_near,
                    "CE": {
                        "lastPrice": 184.50,
                        "openInterest": 42_000,
                        "changeinOpenInterest": 8_200,
                        "totalTradedVolume": 650_000,
                        "impliedVolatility": 13.4,
                    },
                    "PE": {
                        "lastPrice": 152.10,
                        "openInterest": 38_500,
                        "changeinOpenInterest": 5_100,
                        "totalTradedVolume": 590_000,
                        "impliedVolatility": 14.1,
                    },
                },
            ],
        }
    }
    cookie_ok = MagicMock(status_code=200)
    nse_ok = MagicMock(status_code=200)
    nse_ok.json.return_value = nse_rollover_payload
    nse_http = MagicMock()
    nse_http.get.side_effect = [cookie_ok, nse_ok]
    nse_cm = MagicMock()
    nse_cm.__enter__.return_value = nse_http

    # Even with is_market_open_ist() == False (post-close / overnight), GET /analytics/NIFTY & /ws/market/NIFTY
    # must immediately purge 01-Dec-2026, fetch fresh NSE data, and roll forward to 08-Dec-2026!
    with (
        patch("app.database.is_market_open_ist", return_value=False),
        patch("app.data_ingestor.is_market_open_ist", return_value=False),
        patch("app.main.is_market_open_ist", return_value=False),
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.cffi_requests.Session", return_value=nse_cm),
        TestClient(app) as client,
    ):
        fresh_a = client.get("/analytics/NIFTY").json()
        assert fresh_a["market_status"] == "CLOSED"
        assert fresh_a["spot_price"] == 25893.25
        assert fresh_a["previous_close"] == 26150.55
        assert fresh_a["expiry_date"] == roll_near
        assert "IST" in fresh_a["last_updated_ist"]
        assert fresh_a["total_call_oi"] == 42_000 * 65
        assert fresh_a["total_put_oi"] == 38_500 * 65

        # Verify expired 01-Dec-2026 SQLite rows were completely purged/overwritten
        remaining = list(
            db_session.scalars(
                select(OptionChainSnapshot).where(OptionChainSnapshot.symbol == "NIFTY")
            ).all()
        )
        assert len(remaining) == 2
        assert all(r.expiry_date == roll_near for r in remaining)

        with client.websocket_connect("/ws/market/NIFTY") as ws:
            ws_frame = ws.receive_json()
            assert ws_frame["spot_price"] == 25893.25
            assert ws_frame["expiry_date"] == roll_near
            assert "IST" in ws_frame["last_updated_ist"]


def test_bse_prev_close_multi_expiry_and_option_ltp_chg_pct(
    db_session: Session,
) -> None:
    """Verify BSE previous_close (-537.94 / -0.63%), multi-expiry ?expiry=..., and option LTP % gain/loss."""
    # 1a. BSE SENSEX when DerivOptionChain_IV omits PrevClose and 7d daily history ALREADY includes Dec 1
    bse_e1 = _future_bse_exp(4)
    bse_e2 = _future_bse_exp(11)
    bse_e3 = _future_bse_exp(18)
    bse_warmup = MagicMock(status_code=200)
    bse_ddl = MagicMock(status_code=200)
    bse_ddl.json.return_value = {
        "Table1": [
            {"ExpiryDate": bse_e1},
            {"ExpiryDate": bse_e2},
            {"ExpiryDate": bse_e3},
        ]
    }
    bse_sensex_chain = MagicMock(status_code=200)
    bse_sensex_chain.json.return_value = {
        "UlaValue": "84,483.08",
        "Table": [
            {
                "Strike_Price": "84,500.00",
                "C_Open_Interest": "29,437",
                "C_Absolute_Change_OI": "8,400",
                "C_Vol_Traded": "7,10,071",
                "C_Last_Trd_Price": "530.10",
                "C_NetChange": "346.55",
                "C_IV": "16.22",
                "Open_Interest": "18,223",
                "Absolute_Change_OI": "9,600",
                "Vol_Traded": "97,662",
                "Last_Trd_Price": "625.65",
                "NetChange": "-1,223.65",
                "IV": "21.15",
            }
        ],
    }
    bse_http_a = MagicMock()
    bse_http_a.get.side_effect = [bse_warmup, bse_ddl, bse_sensex_chain]
    bse_cm_a = MagicMock()
    bse_cm_a.__enter__.return_value = bse_http_a

    # Include a NaN row in 7d history to confirm dropna() + iloc[-2] -> 85,021.02
    yf_df_with_today = pd.DataFrame(
        {"Close": [83938.28, 84328.59, 83339.26, float("nan"), 85021.02, 84483.08]}
    )
    yf_mock_a = MagicMock()
    yf_mock_a.history.return_value = yf_df_with_today

    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.cffi_requests.Session", return_value=bse_cm_a),
        patch("app.data_ingestor.yf.Ticker", return_value=yf_mock_a),
    ):
        sensex_res_a = fetch_live_bse_option_chain("SENSEX")

    assert sensex_res_a["spot_price"] == 84483.08
    assert sensex_res_a["previous_close"] == 85021.02
    assert sensex_res_a["available_expiries"] == [bse_e1, bse_e2, bse_e3]
    ce_84500 = next(c for c in sensex_res_a["contracts"] if c["option_type"] == "CE")
    pe_84500 = next(c for c in sensex_res_a["contracts"] if c["option_type"] == "PE")
    # 530.10 - 346.55 = 183.55 -> +346.55 / 183.55 * 100 = +188.80%
    assert ce_84500["ltp_chg_pct"] == 188.80
    # 625.65 - (-1223.65) = 1849.30 -> -1223.65 / 1849.30 * 100 = -66.17%
    assert pe_84500["ltp_chg_pct"] == -66.17

    # 1b. BSE SENSEX when Yahoo 7d daily history has NOT appended Dec 1 yet (iloc[-1] == Nov 30 85,021.02)
    bse_http_b = MagicMock()
    bse_http_b.get.side_effect = [bse_warmup, bse_ddl, bse_sensex_chain]
    bse_cm_b = MagicMock()
    bse_cm_b.__enter__.return_value = bse_http_b

    yf_df_unsettled_today = pd.DataFrame(
        {"Close": [83938.28, 84328.59, 83339.26, 85021.02]}
    )
    yf_mock_b = MagicMock()
    yf_mock_b.history.return_value = yf_df_unsettled_today

    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.cffi_requests.Session", return_value=bse_cm_b),
        patch("app.data_ingestor.yf.Ticker", return_value=yf_mock_b),
        TestClient(app) as client,
    ):
        ing_s = client.post("/etl/ingest/SENSEX").json()
        assert ing_s["spot_price"] == 84483.08
        assert ing_s["previous_close"] == 85021.02
        assert ing_s["spot_change"] == -537.94
        assert ing_s["spot_change_pct"] == -0.63
        assert ing_s["is_positive"] is False

        s_analytics = client.get("/analytics/SENSEX").json()
        assert s_analytics["is_positive"] is False
        assert s_analytics["spot_change"] == -537.94
        assert s_analytics["spot_change_pct"] == -0.63
        assert s_analytics["strikes_oi"][0]["call_ltp_chg_pct"] == 188.80
        assert s_analytics["strikes_oi"][0]["put_ltp_chg_pct"] == -66.17

    # 2. Multi-Expiry selection (?expiry=near vs ?expiry=far) & NSE LTP pChange
    m_exp1 = _future_nse_exp(4)
    m_exp2 = _future_nse_exp(11)
    m_exp3 = _future_nse_exp(18)
    nse_multi_exp_payload = {
        "records": {
            "underlyingValue": 25893.25,
            "previousClose": 26150.55,
            "expiryDates": ["01-Dec-2026", m_exp1, m_exp2, m_exp3],
            "data": [
                {
                    "strikePrice": 25900,
                    "expiryDates": m_exp1,
                    "CE": {
                        "lastPrice": 130.05,
                        "change": 95.90,
                        "pChange": 280.82,
                        "openInterest": 42_000,
                        "changeinOpenInterest": 8_200,
                        "totalTradedVolume": 650_000,
                        "impliedVolatility": 13.4,
                    },
                    "PE": {
                        "lastPrice": 152.10,
                        "change": -82.45,
                        "pChange": -35.15,
                        "openInterest": 38_500,
                        "changeinOpenInterest": 5_100,
                        "totalTradedVolume": 590_000,
                        "impliedVolatility": 14.1,
                    },
                },
                {
                    "strikePrice": 25900,
                    "expiryDates": m_exp2,
                    "CE": {
                        "lastPrice": 215.40,
                        "change": 48.20,
                        "pChange": 28.83,
                        "openInterest": 19_000,
                        "changeinOpenInterest": 3_400,
                        "totalTradedVolume": 180_000,
                        "impliedVolatility": 14.2,
                    },
                    "PE": {
                        "lastPrice": 228.75,
                        "change": -19.50,
                        "pChange": -7.85,
                        "openInterest": 22_000,
                        "changeinOpenInterest": 4_100,
                        "totalTradedVolume": 195_000,
                        "impliedVolatility": 14.8,
                    },
                },
            ],
        }
    }

    def _make_nse_cm() -> MagicMock:
        c_ok = MagicMock(status_code=200)
        a_ok = MagicMock(status_code=200)
        a_ok.json.return_value = nse_multi_exp_payload
        h_m = MagicMock()
        h_m.get.side_effect = [c_ok, a_ok]
        cm_m = MagicMock()
        cm_m.__enter__.return_value = h_m
        return cm_m

    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        TestClient(app) as client,
    ):
        with patch("app.data_ingestor.cffi_requests.Session", side_effect=lambda **_: _make_nse_cm()):
            near_a = client.get("/analytics/NIFTY").json()
            far_a = client.get(f"/analytics/NIFTY?expiry={m_exp2}").json()

            assert near_a["expiry_date"] == m_exp1
            assert near_a["available_expiries"] == [m_exp1, m_exp2, m_exp3]
            assert near_a["strikes_oi"][0]["call_ltp"] == 130.05
            assert near_a["strikes_oi"][0]["call_ltp_chg_pct"] == 280.82
            assert near_a["strikes_oi"][0]["put_ltp_chg_pct"] == -35.15

            assert far_a["expiry_date"] == m_exp2
            assert far_a["available_expiries"] == [m_exp1, m_exp2, m_exp3]
            assert far_a["strikes_oi"][0]["call_ltp"] == 215.40
            assert far_a["strikes_oi"][0]["call_ltp_chg_pct"] == 28.83
            assert far_a["strikes_oi"][0]["put_ltp_chg_pct"] == -7.85

            with client.websocket_connect(f"/ws/market/NIFTY?expiry={m_exp2}") as ws_far:
                ws_far_frame = ws_far.receive_json()
                assert ws_far_frame["expiry_date"] == m_exp2
                assert ws_far_frame["available_expiries"] == [
                    m_exp1,
                    m_exp2,
                    m_exp3,
                ]
                assert ws_far_frame["strikes_oi"][0]["call_ltp"] == 215.40
                assert ws_far_frame["strikes_oi"][0]["call_ltp_chg_pct"] == 28.83


def test_fast_spot_1s_heartbeat_seconds_and_resilient_loops() -> None:
    """Verify live IST seconds formatting ('02 Dec 2026, 09:36:42 AM IST') and 1s fetch_fast_spot."""
    # 02 Dec 2026 09:36:42 AM IST == 2026-12-02 04:06:42 UTC
    live_morning_utc = datetime(2026, 12, 2, 4, 6, 42, tzinfo=timezone.utc)
    assert is_market_open_ist(live_morning_utc) is True
    assert format_last_updated_ist(live_morning_utc) == "02 Dec 2026, 09:36:42 AM IST"

    # Verify fetch_fast_spot for NSE (allIndices) and BSE (MktCapBoard / GetSensexData)
    nse_snap = {
        "spot_price": 25942.65,
        "previous_close": 25893.25,
        "day_high": 25988.10,
        "day_low": 25870.40,
    }
    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor._fetch_nse_all_indices_snapshot", return_value=nse_snap),
    ):
        fast_nifty = fetch_fast_spot("NIFTY")
    assert fast_nifty["spot_price"] == 25942.65
    assert fast_nifty["previous_close"] == 25893.25
    assert fast_nifty["day_high"] == 25988.10
    assert fast_nifty["day_low"] == 25870.40
    assert fast_nifty["atm_strike"] == 25950.0
    assert "IST" in fast_nifty["last_updated_ist"]

    bse_snap = {
        "spot_price": 84615.40,
        "previous_close": 84483.08,
        "day_high": 84710.00,
        "day_low": 84420.00,
    }
    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor._fetch_bse_mktcap_board_snapshot", return_value=bse_snap),
    ):
        fast_sensex = fetch_fast_spot("SENSEX")
    assert fast_sensex["spot_price"] == 84615.40
    assert fast_sensex["previous_close"] == 84483.08
    assert fast_sensex["day_high"] == 84710.00
    assert fast_sensex["day_low"] == 84420.00
    assert fast_sensex["atm_strike"] == 84600.0


def test_black76_synthetic_forward_otm_parity_iv_and_three_tab_consistency(
    db_session: Session,
) -> None:
    """Verify Black-76 F = K_atm + C - P, OTM->ITM parity IV fallback, ATM symmetry, & 3-tab Greek identity."""
    from app.quant_math import black76_price, calculate_black76_greeks

    # Anchor valuation clock at 02-Dec-2026 15:30:00 IST -> 08-Dec-2026 15:30:00 IST = exact 6.0 days
    fixed_close_utc = datetime(2026, 12, 2, 10, 0, 0, tzinfo=timezone.utc)
    t_exact = 6.0 / 365.0
    spot = 25893.25
    # Synthetic future F = 25900.00 (ATM Call == ATM Put at 25900)
    f_true = 25900.00
    atm_sigma = 0.148
    atm_px = round(black76_price(f_true, 25900.0, t_exact, atm_sigma, "CE"), 2)

    # 25700 strike: OTM Put has clean 15.8% IV, while deep ITM Call trades right at discounted intrinsic with 0 NSE IV!
    otm_put_25700 = round(black76_price(f_true, 25700.0, t_exact, 0.158, "PE"), 2)
    noisy_itm_call_25700 = round(math.exp(-0.055 * t_exact) * 200.0, 2)  # <= exp(-r*T)*intrinsic + 0.05 -> falls back to Put IV!

    b76_exp = _future_nse_exp(6)
    nse_black76_payload = {
        "records": {
            "underlyingValue": spot,
            "previousClose": 25810.00,
            "expiryDates": [b76_exp],
            "data": [
                {
                    "strikePrice": 25700,
                    "expiryDates": b76_exp,
                    "CE": {
                        "lastPrice": noisy_itm_call_25700,
                        "openInterest": 12_000,
                        "changeinOpenInterest": 1_100,
                        "totalTradedVolume": 45_000,
                        "impliedVolatility": 0.0,
                    },
                    "PE": {
                        "lastPrice": otm_put_25700,
                        "openInterest": 54_000,
                        "changeinOpenInterest": 6_400,
                        "totalTradedVolume": 310_000,
                        "impliedVolatility": 0.0,
                    },
                },
                {
                    "strikePrice": 25900,
                    "expiryDates": b76_exp,
                    "CE": {
                        "lastPrice": atm_px,
                        "openInterest": 48_000,
                        "changeinOpenInterest": 5_200,
                        "totalTradedVolume": 520_000,
                        "impliedVolatility": 0.0,
                    },
                    "PE": {
                        "lastPrice": atm_px,
                        "openInterest": 46_000,
                        "changeinOpenInterest": 4_900,
                        "totalTradedVolume": 495_000,
                        "impliedVolatility": 0.0,
                    },
                },
            ],
        }
    }

    cookie_ok = MagicMock(status_code=200)
    nse_ok = MagicMock(status_code=200)
    nse_ok.json.return_value = nse_black76_payload
    nse_http = MagicMock()
    nse_http.get.side_effect = [cookie_ok, nse_ok]
    nse_cm = MagicMock()
    nse_cm.__enter__.return_value = nse_http

    with (
        patch("app.database.compute_exact_time_to_expiry_years", return_value=t_exact),
        patch("app.data_ingestor.compute_exact_time_to_expiry_years", return_value=t_exact),
        patch("app.risk_engine.compute_exact_time_to_expiry_years", return_value=t_exact),
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.cffi_requests.Session", return_value=nse_cm),
        TestClient(app) as client,
    ):
        assert math.isclose(
            compute_exact_time_to_expiry_years("08-Dec-2026", now_utc=fixed_close_utc),
            t_exact,
            rel_tol=1e-6,
        )
        ing = client.post("/etl/ingest/NIFTY").json()
        assert ing["synthetic_future"] == 25900.0

        analytics = client.get("/analytics/NIFTY").json()
        assert analytics["synthetic_future"] == 25900.0
        assert math.isclose(analytics["time_to_expiry_years"], t_exact, rel_tol=1e-6)

        by_strike = {r["strike_price"]: r for r in analytics["strikes_oi"]}
        atm_row = by_strike[25900.0]
        itm_row = by_strike[25700.0]

        # 1. ATM Black-76 symmetry: Call Delta ~ 0.50, Put Delta ~ -0.50, symmetric Vega & Theta
        assert round(atm_row["call_delta"], 2) == 0.50
        assert round(atm_row["put_delta"], 2) == -0.50
        assert math.isclose(atm_row["call_iv"], atm_row["put_iv"], rel_tol=1e-6)
        assert math.isclose(atm_row["call_vega"], atm_row["put_vega"], rel_tol=1e-6)
        assert math.isclose(atm_row["call_theta"], atm_row["put_theta"], rel_tol=1e-6)
        assert atm_row["call_theta"] < 0.0

        # 2. Deep ITM Call (25700 CE at intrinsic) inherits OTM Put's solved IV via put-call parity
        assert itm_row["put_iv"] > 0.15
        assert math.isclose(itm_row["call_iv"], itm_row["put_iv"], rel_tol=1e-6)
        assert math.isclose(itm_row["call_vega"], itm_row["put_vega"], rel_tol=1e-6)

        # 3. Buyer Theta & ATM IV KPI card matches exact ATM solved IV and Black-76 Theta * lot_size (65)
        assert math.isclose(analytics["atm_iv"], round(atm_row["call_iv"] * 100.0, 2), abs_tol=1e-2)
        assert analytics["atm_call_theta_lot"] == round(atm_row["call_theta"] * 65, 2)
        assert analytics["atm_put_theta_lot"] == round(atm_row["put_theta"] * 65, 2)

        # 4. Cross-tab consistency: Tab 1 (/pricing/greeks) & Tab 2 (/risk/portfolio-var) match Tab 3 1:1
        pricer_ce = client.post(
            "/pricing/greeks",
            json={
                "spot": spot,
                "synthetic_future": analytics["synthetic_future"],
                "strike": 25900.0,
                "days_to_expiry": round(t_exact * 365.0, 2),
                "time_to_expiry": analytics["time_to_expiry_years"],
                "volatility": atm_row["call_iv"],
                "option_type": "CE",
            },
        ).json()
        assert math.isclose(pricer_ce["delta"], atm_row["call_delta"], rel_tol=1e-6)
        assert math.isclose(pricer_ce["gamma"], atm_row["call_gamma"], rel_tol=1e-6)
        assert math.isclose(pricer_ce["theta"], atm_row["call_theta"], rel_tol=1e-6)
        assert math.isclose(pricer_ce["vega"], atm_row["call_vega"], rel_tol=1e-6)

        port_ce = client.post(
            "/risk/portfolio-var",
            json={
                "spot": spot,
                "synthetic_future": analytics["synthetic_future"],
                "positions": [
                    {
                        "strike": 25900.0,
                        "days_to_expiry": round(t_exact * 365.0, 2),
                        "time_to_expiry": analytics["time_to_expiry_years"],
                        "option_type": "CE",
                        "quantity": 1,
                        "iv": atm_row["call_iv"],
                    }
                ],
                "annual_vol": atm_row["call_iv"],
                "confidence_level": 0.99,
            },
        ).json()
        expected_b76 = calculate_black76_greeks(
            F=25900.0, K=25900.0, T=t_exact, sigma=atm_row["call_iv"], option_type="CE"
        )
        assert math.isclose(port_ce["delta"], expected_b76["delta"], rel_tol=1e-6)
        assert math.isclose(port_ce["gamma"], expected_b76["gamma"], rel_tol=1e-6)
        assert math.isclose(port_ce["theta_daily_inr"], expected_b76["theta"], rel_tol=1e-6)
        assert math.isclose(port_ce["vega_1pct_inr"], expected_b76["vega"], rel_tol=1e-6)


def test_intraday_candles_endpoint_yfinance_nan_dedup_and_fallback() -> None:
    """Verify GET /candles/{symbol} maps tickers/periods, drops NaNs, sorts unique UTC epochs, & falls back cleanly."""
    # Unordered timestamps + duplicate timestamp + NaN row -> must return ascending unique valid bars
    t1 = pd.Timestamp("2026-12-02 04:00:00+00:00")
    t2 = pd.Timestamp("2026-12-02 04:05:00+00:00")
    t3 = pd.Timestamp("2026-12-02 04:10:00+00:00")
    mock_ohlcv = pd.DataFrame(
        {
            "Open": [25650.0, float("nan"), 25620.0, 25665.0],
            "High": [25680.0, 25700.0, 25655.0, 25690.0],
            "Low": [25640.0, 25600.0, 25610.0, 25655.0],
            "Close": [25670.0, float("nan"), 25650.0, 25685.0],
            "Volume": [125000.0, 90000.0, 110000.0, 140000.0],
        },
        index=[t2, t3, t1, t3],
    )
    mock_yf = MagicMock()
    mock_yf.history.return_value = mock_ohlcv

    with TestClient(app) as client:
        with patch("app.data_ingestor.yf.Ticker", return_value=mock_yf) as patched_ticker:
            resp = client.get("/candles/NIFTY?interval=5m")
            assert resp.status_code == 200
            patched_ticker.assert_called_once_with("^NSEI")
            mock_yf.history.assert_called_once_with(period="5d", interval="5m")

        body = resp.json()
        assert body["symbol"] == "NIFTY"
        assert body["interval"] == "5m"
        candles = body["candles"]
        assert len(candles) == 3
        times = [c["time"] for c in candles]
        assert times == sorted(set(times))
        assert times == [int(t1.timestamp()), int(t2.timestamp()), int(t3.timestamp())]
        assert candles[0]["close"] == 25650.0
        assert candles[-1]["close"] == 25685.0
        assert candles[-1]["volume"] == 140000.0

        # Verify 1d maps to period="6mo" and BSE SENSEX maps to ^BSESN
        mock_yf.history.reset_mock()
        with patch("app.data_ingestor.yf.Ticker", return_value=mock_yf) as patched_bse:
            resp_1d = client.get("/candles/SENSEX?interval=1D")
            assert resp_1d.status_code == 200
            patched_bse.assert_called_once_with("^BSESN")
            mock_yf.history.assert_called_once_with(period="6mo", interval="1d")
            assert resp_1d.json()["interval"] == "1d"

        # Empty DataFrame / pre-market fallback must synthesize clean ascending bars anchored to spot_price
        empty_yf = MagicMock()
        empty_yf.history.return_value = pd.DataFrame()
        market_stream_manager.reset_for_testing()
        market_stream_manager._states["BANKNIFTY"].current_spot = 53640.0
        market_stream_manager._states["BANKNIFTY"].previous_close = 53410.0

        with patch("app.data_ingestor.yf.Ticker", return_value=empty_yf):
            fb_resp = client.get("/candles/BANKNIFTY?interval=15m")
            assert fb_resp.status_code == 200
            fb_candles = fb_resp.json()["candles"]
            assert len(fb_candles) >= 30
            fb_times = [c["time"] for c in fb_candles]
            assert fb_times == sorted(set(fb_times))
            assert fb_candles[-1]["close"] == 53640.0

        # Validation errors on bad interval or unknown symbol
        assert client.get("/candles/NIFTY?interval=2h").status_code == 400
        assert client.get("/candles/INVALID_SYM?interval=5m").status_code == 400


def test_bundled_fallback_snapshot_cloud_run_resilience(db_session: Session) -> None:
    """Verify app/data/fallback_snapshot.json covers all 6 indices (25+ strikes & candles) and Audit: PASS (0 warnings)."""
    from app.data_ingestor import FALLBACK_SNAPSHOT_PATH, get_bundled_index_snapshot
    from app.main import _build_cors_origins
    from app.reconciliation import run_option_chain_audit

    assert FALLBACK_SNAPSHOT_PATH.exists()
    expected_lots = {
        "NIFTY": 65,
        "BANKNIFTY": 30,
        "FINNIFTY": 60,
        "MIDCPNIFTY": 120,
        "SENSEX": 20,
        "BANKEX": 30,
    }
    for sym, lot in expected_lots.items():
        snap = get_bundled_index_snapshot(sym)
        assert snap is not None
        assert snap["lot_size"] == lot
        assert len(snap["strikes"]) >= 25
        assert len(snap["candles"]["5m"]) >= 30
        sample_strike = snap["strikes"][15]
        assert sample_strike["call_ltp"] > 0.0
        assert sample_strike["put_ltp"] > 0.0
        assert "call_ltp_chg_pct" in sample_strike
        assert "put_ltp_chg_pct" in sample_strike
        assert sample_strike["call_oi"] > 0
        assert "call_oi_chg_pct" in sample_strike
        assert sample_strike["call_volume"] > 0
        assert sample_strike["call_gamma"] > 0.0
        assert sample_strike["call_theta"] < 0.0
        assert sample_strike["call_vega"] > 0.0

        # Verify monotonic Call & Put strike ladder + run_option_chain_audit PASS (0 warnings, |eps| <= 0.10)
        strikes = snap["strikes"]
        for idx in range(len(strikes) - 1):
            assert strikes[idx]["call_ltp"] >= strikes[idx + 1]["call_ltp"]
            assert strikes[idx]["put_ltp"] <= strikes[idx + 1]["put_ltp"]

        raw_audit = run_option_chain_audit(
            snap,
            last_candle_close=float(snap["candles"]["5m"][-1]["close"]),
        )
        assert raw_audit["status"] == "PASS"
        assert len(raw_audit["warnings"]) == 0
        assert abs(float(raw_audit["atm_parity_residual"])) <= 0.10

    with patch.dict("os.environ", {"FRONTEND_URL": "https://nse-fno-terminal.web.app"}):
        origins = _build_cors_origins()
        assert "https://nse-fno-terminal.web.app" in origins
        assert "http://localhost:5173" in origins

    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.fetch_live_option_chain", side_effect=ConnectionError("Cloud IP 403")),
        patch("app.data_ingestor.yf.Ticker", side_effect=ConnectionError("Yahoo 429")),
        TestClient(app) as client,
    ):
        health = client.get("/health").json()
        assert health["status"] == "ok"
        assert health["market_status"] in {"OPEN", "CLOSED"}
        assert "IST" in health["timestamp_ist"]

        for sym in SUPPORTED_INDEX_SYMBOLS:
            a_resp = client.get(f"/analytics/{sym}")
            assert a_resp.status_code == 200
            a_body = a_resp.json()
            assert a_body["data_source"] == "CACHED_CLOSE"
            assert len(a_body["strikes_oi"]) >= 25

            c_resp = client.get(f"/candles/{sym}?interval=5m")
            assert c_resp.status_code == 200
            c_body = c_resp.json()
            assert len(c_body["candles"]) >= 30

            aud_resp = client.get(f"/audit/{sym}")
            assert aud_resp.status_code == 200
            aud_body = aud_resp.json()
            assert aud_body["status"] == "PASS"
            assert len(aud_body["warnings"]) == 0
            assert abs(float(aud_body["atm_parity_residual"])) <= 0.10


def test_audit_implied_carry_candle_sync_and_prev_close_pct_base(db_session: Session) -> None:
    """Verify run_option_chain_audit carry skew warning, flat candle stub merge/sync, and pChange base parity."""
    from app.data_ingestor import _compute_ltp_change_and_pct, get_bundled_index_snapshot
    from app.reconciliation import run_option_chain_audit

    # 1. Healthy forward carry (~6.1% annualized) passes cleanly with zero carry skew warning
    healthy_audit = run_option_chain_audit(
        {
            "symbol": "NIFTY",
            "spot_price": 25846.80,
            "synthetic_future": 25868.50,
            "days_to_expiry": 5.0,
        },
        last_candle_close=25846.80,
    )
    assert healthy_audit["is_healthy"] is True
    assert healthy_audit["carry_skew_warning"] is False
    assert healthy_audit["spot_candle_divergence"] == 0.0

    # 2. Unrealistic > +10% annualized carry (timestamp skew between spot and option LTPs) flags warning
    high_carry_audit = run_option_chain_audit(
        {
            "symbol": "NIFTY",
            "spot_price": 25648.50,
            "synthetic_future": 25790.00,  # +141.5 pts over 4d -> ~+50.3% annualized carry!
            "days_to_expiry": 4.0,
        },
        last_candle_close=25683.00,  # 34.5 pt Yahoo vs NSE divergence
    )
    assert high_carry_audit["carry_skew_warning"] is True
    assert high_carry_audit["status"] == "WARN"
    codes = {w["code"] for w in high_carry_audit["warnings"]}
    assert "SYNTHETIC_FORWARD_CARRY_SKEW" in codes
    assert "SPOT_CANDLE_TIMESTAMP_DIVERGENCE" in codes

    # 3. Unrealistic < -2% negative annualized carry also flags warning
    neg_carry_audit = run_option_chain_audit(
        {
            "symbol": "NIFTY",
            "spot_price": 25648.50,
            "synthetic_future": 25590.00,
            "days_to_expiry": 4.0,
        }
    )
    assert neg_carry_audit["carry_skew_warning"] is True

    # 4. _compute_ltp_change_and_pct prioritizes authoritative prev_close over stale exchange pChange
    chg_val, pct_val = _compute_ltp_change_and_pct(
        ltp=120.0,
        raw_change=20.0,
        raw_pct=-9.99,  # Contradictory stale exchange pChange
        raw_prev_ltp=100.0,
    )
    assert chg_val == 20.0
    assert pct_val == 20.0  # Computed strictly from (120 - 100) / 100 * 100

    # 5. Bundled snapshot ATM Call & Put % changes obey put-call parity on previous_close bases
    nifty_snap = get_bundled_index_snapshot("NIFTY")
    assert nifty_snap is not None
    atm_row = nifty_snap["strikes"][15]
    assert atm_row["call_iv"] == atm_row["put_iv"]
    prev_c = atm_row["call_ltp"] - atm_row["call_ltp_change"]
    prev_p = atm_row["put_ltp"] - atm_row["put_ltp_change"]
    prev_f = nifty_snap["synthetic_future"] - (nifty_snap["spot_price"] - nifty_snap["previous_close"])
    disc_prev = math.exp(-0.055 * (float(nifty_snap["time_to_expiry_years"]) + 1.0 / 365.0))
    assert abs((prev_c - prev_p) - disc_prev * (prev_f - atm_row["strike_price"])) < 0.35

    # 6. Flat O=H=L=C trailing Yahoo stub bar is merged and anchored 1:1 to initialized authoritative spot
    t1 = pd.Timestamp("2026-12-03 09:55:00+00:00")
    t2 = pd.Timestamp("2026-12-03 10:00:00+00:00")  # Flat post-close stub 25683.50
    stub_df = pd.DataFrame(
        {
            "Open": [25660.0, 25683.5],
            "High": [25675.0, 25683.5],
            "Low": [25642.0, 25683.5],
            "Close": [25655.0, 25683.5],
            "Volume": [120000.0, 5000.0],
        },
        index=[t1, t2],
    )
    mock_yf = MagicMock()
    mock_yf.history.return_value = stub_df
    market_stream_manager.reset_for_testing()
    market_stream_manager._states["NIFTY"].initialized = True
    market_stream_manager._states["NIFTY"].current_spot = 25648.50

    with (
        patch("app.data_ingestor._get_groww_api_token", return_value=None),
        patch("app.data_ingestor.fetch_live_option_chain", side_effect=ConnectionError("Offline")),
        patch("app.data_ingestor.yf.Ticker", return_value=mock_yf),
        TestClient(app) as client,
    ):
        c_res = client.get("/candles/NIFTY?interval=5m").json()
        assert len(c_res["candles"]) == 1  # Flat O=H=L=C trailing stub merged cleanly
        assert c_res["candles"][-1]["close"] == 25648.50  # Synced 1:1 with authoritative spot!
        assert c_res["candles"][-1]["volume"] == 125000.0

        audit_res = client.get("/audit/NIFTY")
        assert audit_res.status_code == 200
        audit_json = audit_res.json()
        assert audit_json["symbol"] == "NIFTY"
        assert "annualized_implied_carry_pct" in audit_json


def test_groww_public_option_chain_preserves_untouched_broker_ltps() -> None:
    """Verify fetch_groww_public_option_chain parses paise strikes, preserves exact broker LTPs, and scales OI/vol."""
    from app.data_ingestor import fetch_groww_public_option_chain

    future_iso = (get_today_ist() + timedelta(days=3)).strftime("%Y-%m-%d")
    mock_groww_payload = {
        "livePrice": {
            "value": 25985.50,
            "close": 25921.20,
            "high": 26142.05,
            "low": 25873.95,
        },
        "optionChain": {
            "expiryDetailsDto": {
                "currentExpiry": future_iso,
                "expiryDates": [future_iso],
                "expiryLotSize": 65,
            },
            "optionChains": [
                {
                    "strikePrice": 2595000,
                    "callOption": {
                        "strikePrice": 2595000,
                        "marketLot": 65,
                        "ltp": 56.55,
                        "close": 58.50,
                        "dayChange": -1.95,
                        "dayChangePerc": -3.33,
                        "openInterest": 155953,
                        "prevOpenInterest": 57454,
                        "volume": 325000,
                    },
                    "putOption": {
                        "strikePrice": 2595000,
                        "marketLot": 65,
                        "ltp": 13.15,
                        "close": 128.55,
                        "dayChange": -115.40,
                        "dayChangePerc": -89.77,
                        "openInterest": 477062,
                        "prevOpenInterest": 11312,
                        "volume": 650000,
                    },
                },
                {
                    "strikePrice": 2600000,
                    "callOption": {
                        "strikePrice": 2600000,
                        "marketLot": 65,
                        "ltp": 26.45,
                        "close": 42.15,
                        "dayChange": -15.70,
                        "dayChangePerc": -37.25,
                        "openInterest": 583278,
                        "prevOpenInterest": 205463,
                        "volume": 1219993840,
                    },
                    "putOption": {
                        "strikePrice": 2600000,
                        "marketLot": 65,
                        "ltp": 32.95,
                        "close": 161.65,
                        "dayChange": -128.70,
                        "dayChangePerc": -79.62,
                        "openInterest": 517907,
                        "prevOpenInterest": 39578,
                        "volume": 1518979020,
                    },
                },
            ],
        },
    }

    fake_resp = MagicMock(status_code=200)
    fake_resp.json.return_value = mock_groww_payload
    fake_sess = MagicMock()
    fake_sess.get.return_value = fake_resp

    with (
        patch("app.data_ingestor._groww_public_session", fake_sess),
        patch("app.data_ingestor._groww_public_session_ts", 1e18),
        patch("app.data_ingestor._get_angelone_credentials", return_value=None),
    ):
        res = fetch_groww_public_option_chain("NIFTY")

    assert res["data_source"] == "GROWW LIVE"
    assert res["spot_price"] == 25985.50
    assert res["previous_close"] == 25921.20
    by_key = {(c["strike_price"], c["option_type"]): c for c in res["contracts"]}
    assert by_key[(25950.0, "CE")]["ltp"] == 56.55
    assert by_key[(25950.0, "PE")]["ltp"] == 13.15
    assert by_key[(26000.0, "CE")]["ltp"] == 26.45
    assert by_key[(26000.0, "CE")]["ltp_chg_pct"] == -37.25
    assert by_key[(26000.0, "CE")]["open_interest"] == 583278 * 65
    assert by_key[(26000.0, "CE")]["volume"] == 1219993840
    assert by_key[(26000.0, "PE")]["ltp"] == 32.95
    assert by_key[(26000.0, "PE")]["ltp_chg_pct"] == -79.62









