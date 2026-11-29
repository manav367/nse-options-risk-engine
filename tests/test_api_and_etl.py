"""End-to-end tests for SQLAlchemy persistence, SQL CTE analytics, NSE ETL fallback, and FastAPI routes."""

from __future__ import annotations

import math
from collections.abc import Generator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.data_ingestor import ingest_nse_option_chain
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


def test_cte_analytics_isolates_latest_batch(db_session: Session) -> None:
    """Verify WITH latest_batch CTE ignores stale batches and computes exact PCR & Max OI strikes."""
    t_old = datetime(2026, 11, 28, 10, 0, 0, tzinfo=timezone.utc)
    t_latest = t_old + timedelta(hours=2)

    # Stale batch with huge OI at different strikes (must be ignored by CTE)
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

    # Latest batch
    db_session.add_all(
        [
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=24200.0,
                strike_price=24300.0,
                option_type="CE",
                ltp=110.0,
                open_interest=100_000,
                implied_volatility=0.14,
                delta=0.42,
                gamma=0.001,
                captured_at=t_latest,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=24200.0,
                strike_price=24500.0,
                option_type="CE",
                ltp=48.0,
                open_interest=300_000,  # Max Call OI (resistance)
                implied_volatility=0.135,
                delta=0.22,
                gamma=0.0008,
                captured_at=t_latest,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=24200.0,
                strike_price=24000.0,
                option_type="PE",
                ltp=62.0,
                open_interest=360_000,  # Max Put OI (support)
                implied_volatility=0.155,
                delta=-0.28,
                gamma=0.0009,
                captured_at=t_latest,
            ),
            OptionChainSnapshot(
                symbol="NIFTY",
                spot_price=24200.0,
                strike_price=23800.0,
                option_type="PE",
                ltp=25.0,
                open_interest=120_000,
                implied_volatility=0.165,
                delta=-0.12,
                gamma=0.0005,
                captured_at=t_latest,
            ),
        ]
    )
    db_session.commit()

    analytics = get_pcr_and_max_oi_analytics("NIFTY", db=db_session)
    assert analytics["symbol"] == "NIFTY"
    assert analytics["spot_price"] == 24200.0
    assert analytics["total_call_oi"] == 400_000
    assert analytics["total_put_oi"] == 480_000
    assert math.isclose(analytics["pcr_oi"], 1.2, rel_tol=1e-9)
    assert analytics["max_call_oi_strike"] == 24500.0
    assert analytics["max_put_oi_strike"] == 24000.0


def test_ingest_fallback_volatility_skew_chain(db_session: Session) -> None:
    """Verify resilient fallback around 24200.0 when live NSE scraper blocks or fails."""
    with patch("app.data_ingestor.fetch_option_chain", side_effect=RuntimeError("NSE 403 Blocked")):
        summary = ingest_nse_option_chain("NIFTY", days_to_expiry=7, db=db_session)

    assert summary["symbol"] == "NIFTY"
    assert summary["source"] == "fallback_calibrated_skew"
    assert summary["spot_price"] == 24200.0
    assert summary["contracts_ingested"] == 66  # 33 strikes (23400..25000 step 50) * 2 (CE, PE)

    rows = list(db_session.scalars(select(OptionChainSnapshot)).all())
    assert len(rows) == 66
    for row in rows:
        assert abs(row.strike_price - 24200.0) <= 800.0
        assert row.implied_volatility > 0.0
        assert row.gamma >= 0.0

    # Verify downside put skew: 23500 PE IV > 24200 PE IV
    iv_by_strike_pe = {r.strike_price: r.implied_volatility for r in rows if r.option_type == "PE"}
    assert iv_by_strike_pe[23500.0] > iv_by_strike_pe[24200.0]


def test_ingest_live_nse_filters_strike_window(db_session: Session) -> None:
    """Verify live NSE payload filters strikes strictly within +/- 800 points of spot."""
    mock_payload = {
        "records": {
            "underlyingValue": 24100.0,
            "expiryDates": ["03-Dec-2026", "10-Dec-2026"],
            "data": [
                # Inside +/- 800 window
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
                # Outside +/- 800 window (must be filtered out)
                {
                    "strikePrice": 25500,
                    "expiryDate": "03-Dec-2026",
                    "CE": {"lastPrice": 3.0, "openInterest": 500000, "impliedVolatility": 16.0},
                    "PE": {"lastPrice": 1390.0, "openInterest": 10000, "impliedVolatility": 18.0},
                },
            ],
        }
    }

    with patch("app.data_ingestor.fetch_option_chain", return_value=mock_payload):
        summary = ingest_nse_option_chain("NIFTY", days_to_expiry=7, db=db_session)

    assert summary["source"] == "nse_live"
    assert summary["spot_price"] == 24100.0
    assert summary["contracts_ingested"] == 4  # 2 strikes * 2 option types


def test_fastapi_endpoints_end_to_end(db_session: Session) -> None:
    """Verify /pricing/greeks, /risk/portfolio-var, /etl/ingest/{symbol}, and /analytics/{symbol}."""
    with TestClient(app) as client:
        # 1. GET /analytics/{symbol} returns 404 before ingestion
        missing = client.get("/analytics/NIFTY")
        assert missing.status_code == 404

        # 2. POST /pricing/greeks
        greeks_resp = client.post(
            "/pricing/greeks",
            json={
                "spot": 24200.0,
                "strike": 24200.0,
                "days_to_expiry": 7,
                "volatility": 0.145,
                "risk_free_rate": 0.068,
                "option_type": "CE",
            },
        )
        assert greeks_resp.status_code == 200
        g_data = greeks_resp.json()
        assert g_data["price"] > 0.0
        assert 0.4 < g_data["delta"] < 0.65
        assert g_data["gamma"] > 0.0

        # 3. POST /risk/portfolio-var
        var_resp = client.post(
            "/risk/portfolio-var",
            json={
                "spot": 24200.0,
                "annual_vol": 0.145,
                "confidence_level": 0.99,
                "positions": [
                    {"strike": 24200.0, "days_to_expiry": 7, "option_type": "CE", "quantity": -65, "iv": 0.145},
                    {"strike": 24200.0, "days_to_expiry": 7, "option_type": "PE", "quantity": -65, "iv": 0.150},
                ],
            },
        )
        assert var_resp.status_code == 200
        var_data = var_resp.json()
        assert var_data["delta_gamma_var_inr"] > var_data["delta_normal_var_inr"]

        # 4. POST /etl/ingest/{symbol} (with NSE blocked -> resilient fallback)
        with patch("app.data_ingestor.fetch_option_chain", side_effect=ConnectionError("Offline")):
            ingest_resp = client.post("/etl/ingest/nifty?days_to_expiry=7")
        assert ingest_resp.status_code == 200
        ing_data = ingest_resp.json()
        assert ing_data["symbol"] == "NIFTY"
        assert ing_data["spot_price"] == 24200.0
        assert ing_data["contracts_ingested"] == 66

        # 5. GET /analytics/{symbol}
        analytics_resp = client.get("/analytics/NIFTY")
        assert analytics_resp.status_code == 200
        a_data = analytics_resp.json()
        assert a_data["symbol"] == "NIFTY"
        assert a_data["total_put_oi"] > 0
        assert a_data["total_call_oi"] > 0
        assert a_data["pcr_oi"] > 0.0
        assert a_data["max_call_oi_strike"] == 24500.0
        assert a_data["max_put_oi_strike"] == 24000.0
