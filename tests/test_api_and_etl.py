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
    fetch_live_nse_option_chain,
    fetch_yfinance_market_context,
    ingest_nse_option_chain,
)
from app.database import (
    DATABASE_URL,
    Base,
    OptionChainSnapshot,
    get_db,
    get_pcr_and_max_oi_analytics,
)
from app.main import app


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

    app.dependency_overrides[get_db] = _override_get_db
    try:
        yield session
    finally:
        app.dependency_overrides.clear()
        session.close()
        test_engine.dispose()


def test_default_database_url() -> None:
    """Verify default SQLite URL matches sqlite:///./nse_options.db unless overridden."""
    assert DATABASE_URL.endswith("nse_options.db")


def test_fetch_live_nse_option_chain_via_curl_cffi() -> None:
    """Verify curl_cffi cookie handshake, nearest_expiry filtering, IV fallback, and Greeks."""
    mock_nse_json = {
        "records": {
            "underlyingValue": 25600.0,
            "expiryDates": ["03-Dec-2026", "10-Dec-2026"],
            "data": [
                {
                    "strikePrice": 25500,
                    "expiryDate": "03-Dec-2026",
                    "CE": {"lastPrice": 210.0, "openInterest": 18000, "impliedVolatility": 13.5},
                    "PE": {"lastPrice": 95.0, "openInterest": 42000, "impliedVolatility": 14.8},
                },
                {
                    "strikePrice": 25700,
                    "expiryDate": "03-Dec-2026",
                    # Zero NSE IV -> must compute via BSM implied_volatility()
                    "CE": {"lastPrice": 98.0, "openInterest": 55000, "impliedVolatility": 0.0},
                    "PE": {"lastPrice": 185.0, "openInterest": 15000, "impliedVolatility": 14.2},
                },
                # Farther expiry -> must be excluded strictly
                {
                    "strikePrice": 25600,
                    "expiryDate": "10-Dec-2026",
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
    assert result["expiry_date"] == "03-Dec-2026"
    assert len(result["contracts"]) == 4  # Only the 2 strikes from 03-Dec-2026 (CE + PE)
    ce_25700 = next(
        c for c in result["contracts"] if c["strike_price"] == 25700.0 and c["option_type"] == "CE"
    )
    assert ce_25700["implied_volatility"] > 0.0  # Solved via BSM brentq fallback
    assert 0.0 < ce_25700["delta"] < 1.0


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

    assert fb_nifty["spot_price"] == 24200.0
    assert fb_bnf["spot_price"] == 52000.0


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
    db_session.add_all(
        [
            OptionChainSnapshot(
                symbol="NIFTY",
                expiry_date="03-Dec-2026",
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
                expiry_date="03-Dec-2026",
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
                expiry_date="03-Dec-2026",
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
    assert analytics["expiry_date"] == "03-Dec-2026"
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
    mock_live = {
        "symbol": "NIFTY",
        "spot_price": 25610.50,
        "expiry_date": "03-Dec-2026",
        "days_to_expiry": 4,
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
    assert live_summary["expiry_date"] == "03-Dec-2026"
    assert live_summary["spot_price"] == 25610.50
    assert live_summary["rows_inserted"] == 2

    # Fallback check when NSE is unreachable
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

    assert fb_summary["data_source"] == "OFFLINE SKEW FALLBACK"
    assert fb_summary["spot_price"] == 52400.0
    assert fb_summary["rows_inserted"] > 0
    bnf_rows = list(
        db_session.scalars(select(OptionChainSnapshot).where(OptionChainSnapshot.symbol == "BANKNIFTY")).all()
    )
    assert all(int(r.strike_price) % 100 == 0 for r in bnf_rows)


def test_fastapi_endpoints_end_to_end(db_session: Session) -> None:
    """Verify FastAPI /etl/ingest/{symbol} and /analytics/{symbol} return expiry_date and data_source."""
    mock_live = {
        "symbol": "NIFTY",
        "spot_price": 25607.20,
        "expiry_date": "01-Dec-2026",
        "days_to_expiry": 2,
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
        assert ing["expiry_date"] == "01-Dec-2026"
        assert ing["spot_price"] == 25607.20
        assert ing["atm_strike"] == 25600.0
        assert ing["lower_strike"] == 25600.0
        assert ing["upper_strike"] == 25650.0

        analytics_resp = client.get(
            "/analytics/NIFTY",
            headers={"Origin": "http://localhost:5173"},
        )
        assert analytics_resp.status_code == 200
        assert analytics_resp.headers.get("access-control-allow-origin") == "http://localhost:5173"
        a_data = analytics_resp.json()
        assert a_data["expiry_date"] == "01-Dec-2026"
        assert a_data["data_source"] == "NSE OFFICIAL LIVE"
        assert a_data["atm_strike"] == 25600.0
        assert a_data["lower_strike"] == 25600.0
        assert a_data["upper_strike"] == 25650.0
        assert a_data["max_single_strike_oi"] == 185000
        by_strike = {row["strike_price"]: row for row in a_data["strikes_oi"]}
        assert by_strike[25600.0]["call_is_itm"] is True
        assert by_strike[25600.0]["put_is_itm"] is False
        assert by_strike[25650.0]["call_is_itm"] is False
        assert by_strike[25650.0]["put_is_itm"] is True
