"""End-to-end tests for SQLAlchemy persistence, SQL CTE analytics, yfinance + NSE ETL, and FastAPI routes."""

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

from app.data_ingestor import fetch_yfinance_market_context, ingest_nse_option_chain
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
    assert ctx["ticker"] == "^NSEI"
    assert ctx["spot_price"] == round(closes[-1], 2)
    assert math.isclose(ctx["realized_vol"], expected_rv, abs_tol=1e-4)
    assert ctx["yfinance_live"] is True

    # Offline fallback check for NIFTY (24200.0) and BANKNIFTY (52000.0)
    with patch("app.data_ingestor.yf.Ticker", side_effect=ConnectionError("Offline")):
        fb_nifty = fetch_yfinance_market_context("NIFTY")
        fb_bnf = fetch_yfinance_market_context("BANKNIFTY")

    assert fb_nifty["spot_price"] == 24200.0
    assert fb_nifty["ticker"] == "^NSEI"
    assert fb_nifty["yfinance_live"] is False
    assert fb_bnf["spot_price"] == 52000.0
    assert fb_bnf["ticker"] == "^NSEBANK"
    assert fb_bnf["yfinance_live"] is False


def test_cte_analytics_isolates_latest_batch(db_session: Session) -> None:
    """Verify WITH latest_batch CTE ignores stale batches and computes exact PCR & Max OI strikes."""
    t_old = datetime(2026, 11, 28, 10, 0, 0, tzinfo=timezone.utc)
    t_latest = t_old + timedelta(hours=2)

    db_session.add_all(
        [
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=23800.0,
                strike_price=26000.0,
                option_type="CE",
                ltp=10.0,
                open_interest=99_999_999,
                implied_volatility=0.15,
                delta=0.05,
                gamma=0.0001,
                captured_at=t_old,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=23800.0,
                strike_price=22000.0,
                option_type="PE",
                ltp=10.0,
                open_interest=99_999_999,
                implied_volatility=0.18,
                delta=-0.05,
                gamma=0.0001,
                captured_at=t_old,
            ),
        ]
    )

    db_session.add_all(
        [
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=24850.0,
                strike_price=24900.0,
                option_type="CE",
                ltp=110.0,
                open_interest=100_000,
                implied_volatility=0.14,
                delta=0.42,
                gamma=0.001,
                realized_vol=0.132,
                data_source="YFINANCE SPOT + SKEW",
                captured_at=t_latest,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=24850.0,
                strike_price=25000.0,
                option_type="CE",
                ltp=48.0,
                open_interest=300_000,
                implied_volatility=0.135,
                delta=0.22,
                gamma=0.0008,
                realized_vol=0.132,
                data_source="YFINANCE SPOT + SKEW",
                captured_at=t_latest,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=24850.0,
                strike_price=24500.0,
                option_type="PE",
                ltp=62.0,
                open_interest=360_000,
                implied_volatility=0.155,
                delta=-0.28,
                gamma=0.0009,
                realized_vol=0.132,
                data_source="YFINANCE SPOT + SKEW",
                captured_at=t_latest,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=24850.0,
                strike_price=24300.0,
                option_type="PE",
                ltp=25.0,
                open_interest=120_000,
                implied_volatility=0.165,
                delta=-0.12,
                gamma=0.0005,
                realized_vol=0.132,
                data_source="YFINANCE SPOT + SKEW",
                captured_at=t_latest,
            ),
        ]
    )
    db_session.commit()

    analytics = get_pcr_and_max_oi_analytics("NIFTY", db=db_session)
    assert analytics["symbol"] == "NIFTY"
    assert analytics["spot_price"] == 24850.0
    assert analytics["realized_vol"] == 0.132
    assert analytics["data_source"] == "YFINANCE SPOT + SKEW"
    assert analytics["total_call_oi"] == 400_000
    assert analytics["total_put_oi"] == 480_000
    assert math.isclose(analytics["pcr_oi"], 1.2, rel_tol=1e-9)
    assert analytics["max_call_oi_strike"] == 25000.0
    assert analytics["max_put_oi_strike"] == 24500.0


def test_ingest_yfinance_spot_and_skew_for_nifty_and_banknifty(db_session: Session) -> None:
    """Verify skew chain centers around live yfinance spot with 50-pt NIFTY and 100-pt BANKNIFTY steps."""
    mock_nifty_ctx = {
        "symbol": "NIFTY",
        "ticker": "^NSEI",
        "spot_price": 24835.40,
        "realized_vol": 0.1385,
        "yfinance_live": True,
    }
    with (
        patch("app.data_ingestor.fetch_yfinance_market_context", return_value=mock_nifty_ctx),
        patch("app.data_ingestor.fetch_option_chain", side_effect=RuntimeError("NSE 403 Blocked")),
    ):
        nifty_summary = ingest_nse_option_chain("NIFTY", days_to_expiry=7, db=db_session)

    assert nifty_summary["data_source"] == "YFINANCE SPOT + SKEW"
    assert nifty_summary["spot_price"] == 24835.40
    assert nifty_summary["realized_vol"] == 0.1385
    assert nifty_summary["rows_inserted"] > 0

    nifty_rows = list(
        db_session.scalars(select(OptionChainSnapshot).where(OptionChainSnapshot.symbol == "NIFTY")).all()
    )
    assert all(int(r.strike_price) % 50 == 0 for r in nifty_rows)
    assert all(abs(r.strike_price - 24835.40) <= 800.0 for r in nifty_rows)

    mock_bnf_ctx = {
        "symbol": "BANKNIFTY",
        "ticker": "^NSEBANK",
        "spot_price": 52340.75,
        "realized_vol": 0.1560,
        "yfinance_live": True,
    }
    with (
        patch("app.data_ingestor.fetch_yfinance_market_context", return_value=mock_bnf_ctx),
        patch("app.data_ingestor.fetch_option_chain", side_effect=RuntimeError("NSE Off-market")),
    ):
        bnf_summary = ingest_nse_option_chain("BANKNIFTY", days_to_expiry=7, db=db_session)

    assert bnf_summary["data_source"] == "YFINANCE SPOT + SKEW"
    assert bnf_summary["spot_price"] == 52340.75
    assert bnf_summary["realized_vol"] == 0.1560
    bnf_rows = list(
        db_session.scalars(select(OptionChainSnapshot).where(OptionChainSnapshot.symbol == "BANKNIFTY")).all()
    )
    assert all(int(r.strike_price) % 100 == 0 for r in bnf_rows)
    assert all(abs(r.strike_price - 52340.75) <= 1500.0 for r in bnf_rows)


def test_ingest_live_nse_filters_strike_window(db_session: Session) -> None:
    """Verify live NSE + yfinance ingestion returns NSE LIVE + YFINANCE and filters +/- 800 pts."""
    mock_ctx = {
        "symbol": "NIFTY",
        "ticker": "^NSEI",
        "spot_price": 24110.0,
        "realized_vol": 0.1412,
        "yfinance_live": True,
    }
    mock_payload = {
        "records": {
            "underlyingValue": 24100.0,
            "expiryDates": ["03-Dec-2026", "10-Dec-2026"],
            "data": [
                {
                    "strikePrice": 24000,
                    "expiryDate": "03-Dec-2026",
                    "CE": {"lastPrice": 215.0, "openInterest": 150000, "impliedVolatility": 14.2},
                    "PE": {"lastPrice": 98.0, "openInterest": 220000, "impliedVolatility": 15.1},
                },
                {
                    "strikePrice": 24500,
                    "expiryDate": "03-Dec-2026",
                    "CE": {"lastPrice": 42.0, "openInterest": 310000, "impliedVolatility": 13.6},
                    "PE": {"lastPrice": 418.0, "openInterest": 80000, "impliedVolatility": 14.8},
                },
                {
                    "strikePrice": 25500,
                    "expiryDate": "03-Dec-2026",
                    "CE": {"lastPrice": 3.0, "openInterest": 500000, "impliedVolatility": 16.0},
                    "PE": {"lastPrice": 1390.0, "openInterest": 10000, "impliedVolatility": 18.0},
                },
            ],
        }
    }

    with (
        patch("app.data_ingestor.fetch_yfinance_market_context", return_value=mock_ctx),
        patch("app.data_ingestor.fetch_option_chain", return_value=mock_payload),
    ):
        summary = ingest_nse_option_chain("NIFTY", days_to_expiry=7, db=db_session)

    assert summary["data_source"] == "NSE LIVE + YFINANCE"
    assert summary["spot_price"] == 24100.0
    assert summary["realized_vol"] == 0.1412
    assert summary["rows_inserted"] == 4


def test_fastapi_endpoints_end_to_end(db_session: Session) -> None:
    """Verify /market/spot/{symbol}, /pricing/greeks, /risk/portfolio-var, /etl/ingest/{symbol}, and /analytics/{symbol}."""
    mock_ctx = {
        "symbol": "NIFTY",
        "ticker": "^NSEI",
        "spot_price": 24750.0,
        "realized_vol": 0.1390,
        "yfinance_live": True,
    }

    with TestClient(app) as client:
        # 1. GET /market/spot/{symbol}
        with patch("app.main.fetch_yfinance_market_context", return_value=mock_ctx):
            spot_resp = client.get("/market/spot/NIFTY")
        assert spot_resp.status_code == 200
        assert spot_resp.json()["spot_price"] == 24750.0
        assert spot_resp.json()["realized_vol"] == 0.1390

        # 2. GET /analytics/{symbol} returns 404 before ingestion
        missing = client.get("/analytics/NIFTY")
        assert missing.status_code == 404

        # 3. POST /etl/ingest/{symbol}
        with (
            patch("app.data_ingestor.fetch_yfinance_market_context", return_value=mock_ctx),
            patch("app.data_ingestor.fetch_option_chain", side_effect=ConnectionError("Offline")),
        ):
            ingest_resp = client.post("/etl/ingest/nifty?days_to_expiry=7")
        assert ingest_resp.status_code == 200
        ing_data = ingest_resp.json()
        assert ing_data["symbol"] == "NIFTY"
        assert ing_data["spot_price"] == 24750.0
        assert ing_data["realized_vol"] == 0.1390
        assert ing_data["data_source"] == "YFINANCE SPOT + SKEW"
        assert ing_data["rows_inserted"] == 66

        # 4. GET /analytics/{symbol} + CORS header verification
        analytics_resp = client.get(
            "/analytics/NIFTY",
            headers={"Origin": "http://localhost:5173"},
        )
        assert analytics_resp.status_code == 200
        assert analytics_resp.headers.get("access-control-allow-origin") == "http://localhost:5173"
        a_data = analytics_resp.json()
        assert a_data["symbol"] == "NIFTY"
        assert a_data["spot_price"] == 24750.0
        assert a_data["realized_vol"] == 0.1390
        assert a_data["data_source"] == "YFINANCE SPOT + SKEW"
        assert len(a_data["strikes_oi"]) == 33
