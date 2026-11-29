"""Database configuration, ORM models, and SQL analytics for NSE option chains."""

from __future__ import annotations

import math
import os
from collections.abc import Generator, Sequence
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import DateTime, Float, Integer, String, create_engine, func, inspect, text
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

DATABASE_URL: str = os.getenv("DATABASE_URL", "sqlite:///./nse_options.db")

connect_args: dict[str, Any] = (
    {"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else {}
)

engine = create_engine(DATABASE_URL, connect_args=connect_args, pool_pre_ping=True)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


class Base(DeclarativeBase):
    """Declarative base class for SQLAlchemy ORM models."""


class OptionChainSnapshot(Base):
    """Point-in-time NSE option chain contract snapshot enriched with BSM Greeks."""

    __tablename__ = "option_chain_snapshots"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    symbol: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    expiry_date: Mapped[str] = mapped_column(
        String(32),
        nullable=False,
        default="",
        server_default="''",
    )
    spot_price: Mapped[float] = mapped_column(Float, nullable=False)
    strike_price: Mapped[float] = mapped_column(Float, nullable=False, index=True)
    option_type: Mapped[str] = mapped_column(String(4), nullable=False)
    ltp: Mapped[float] = mapped_column(Float, nullable=False)
    open_interest: Mapped[int] = mapped_column(Integer, nullable=False)
    implied_volatility: Mapped[float] = mapped_column(Float, nullable=False)
    delta: Mapped[float] = mapped_column(Float, nullable=False)
    gamma: Mapped[float] = mapped_column(Float, nullable=False)
    realized_vol: Mapped[float] = mapped_column(
        Float,
        nullable=False,
        default=0.145,
        server_default="0.145",
    )
    data_source: Mapped[str] = mapped_column(
        String(64),
        nullable=False,
        default="NSE OFFICIAL LIVE",
        server_default="'NSE OFFICIAL LIVE'",
    )
    captured_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        index=True,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
    )


def init_db() -> None:
    """Create all database tables and migrate new snapshot metadata columns if missing."""
    Base.metadata.create_all(bind=engine)
    inspector = inspect(engine)
    if inspector.has_table("option_chain_snapshots"):
        existing_cols = {col["name"] for col in inspector.get_columns("option_chain_snapshots")}
        with engine.begin() as conn:
            if "expiry_date" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN expiry_date VARCHAR(32) NOT NULL DEFAULT ''"
                    )
                )
            if "realized_vol" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN realized_vol FLOAT NOT NULL DEFAULT 0.145"
                    )
                )
            if "data_source" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN data_source VARCHAR(64) NOT NULL DEFAULT 'NSE OFFICIAL LIVE'"
                    )
                )


def get_db() -> Generator[Session, None, None]:
    """FastAPI dependency yielding a transactional database session."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


_PCR_AND_MAX_OI_SQL = text(
    """
    WITH latest_batch AS (
        SELECT
            symbol,
            expiry_date,
            spot_price,
            strike_price,
            option_type,
            open_interest,
            realized_vol,
            data_source,
            captured_at
        FROM option_chain_snapshots
        WHERE symbol = :symbol
          AND captured_at = (
              SELECT MAX(captured_at)
              FROM option_chain_snapshots
              WHERE symbol = :symbol
          )
    ),
    totals AS (
        SELECT
            COUNT(*) AS row_count,
            MAX(expiry_date) AS expiry_date,
            MAX(spot_price) AS spot_price,
            MAX(realized_vol) AS realized_vol,
            MAX(data_source) AS data_source,
            MAX(captured_at) AS captured_at,
            COALESCE(SUM(CASE WHEN option_type = 'PE' THEN open_interest ELSE 0 END), 0) AS total_put_oi,
            COALESCE(SUM(CASE WHEN option_type = 'CE' THEN open_interest ELSE 0 END), 0) AS total_call_oi
        FROM latest_batch
    ),
    max_call AS (
        SELECT strike_price AS max_call_oi_strike
        FROM latest_batch
        WHERE option_type = 'CE'
        ORDER BY open_interest DESC, strike_price ASC
        LIMIT 1
    ),
    max_put AS (
        SELECT strike_price AS max_put_oi_strike
        FROM latest_batch
        WHERE option_type = 'PE'
        ORDER BY open_interest DESC, strike_price DESC
        LIMIT 1
    )
    SELECT
        t.row_count,
        t.expiry_date,
        t.spot_price,
        t.realized_vol,
        t.data_source,
        t.captured_at,
        t.total_put_oi,
        t.total_call_oi,
        CASE
            WHEN t.total_call_oi > 0
                THEN CAST(t.total_put_oi AS FLOAT) / CAST(t.total_call_oi AS FLOAT)
            ELSE 0.0
        END AS pcr_oi,
        mc.max_call_oi_strike,
        mp.max_put_oi_strike
    FROM totals t
    LEFT JOIN max_call mc ON 1 = 1
    LEFT JOIN max_put mp ON 1 = 1
    """
)

_STRIKES_OI_BREAKDOWN_SQL = text(
    """
    WITH latest_batch AS (
        SELECT
            strike_price,
            option_type,
            ltp,
            open_interest,
            implied_volatility,
            delta
        FROM option_chain_snapshots
        WHERE symbol = :symbol
          AND captured_at = (
              SELECT MAX(captured_at)
              FROM option_chain_snapshots
              WHERE symbol = :symbol
          )
    )
    SELECT
        strike_price,
        COALESCE(SUM(CASE WHEN option_type = 'CE' THEN open_interest ELSE 0 END), 0) AS call_oi,
        COALESCE(SUM(CASE WHEN option_type = 'PE' THEN open_interest ELSE 0 END), 0) AS put_oi,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN ltp END), 0.0) AS call_ltp,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN ltp END), 0.0) AS put_ltp,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN implied_volatility END), 0.0) AS call_iv,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN implied_volatility END), 0.0) AS put_iv,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN delta END), 0.0) AS call_delta,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN delta END), 0.0) AS put_delta
    FROM latest_batch
    WHERE strike_price BETWEEN :min_strike AND :max_strike
    GROUP BY strike_price
    ORDER BY strike_price ASC
    """
)


def compute_spot_bracket(
    spot_price: float,
    symbol: str = "NIFTY",
    strike_list: Sequence[float] | None = None,
) -> tuple[float, float, float]:
    """Compute (atm_strike, lower_strike, upper_strike) bracketing ``spot_price``."""
    step = 100.0 if symbol.strip().upper() == "BANKNIFTY" else 50.0
    if strike_list:
        sorted_strikes = sorted({float(s) for s in strike_list})
        atm_strike = min(sorted_strikes, key=lambda s: abs(s - spot_price))
        below = [s for s in sorted_strikes if s <= spot_price]
        above = [s for s in sorted_strikes if s > spot_price]
        lower_strike = below[-1] if below else sorted_strikes[0]
        upper_strike = above[0] if above else sorted_strikes[-1]
        return atm_strike, lower_strike, upper_strike

    atm_strike = float(round(spot_price / step) * step)
    lower_strike = float(math.floor(spot_price / step) * step)
    upper_strike = float(lower_strike + step)
    return atm_strike, lower_strike, upper_strike


def get_pcr_and_max_oi_analytics(
    symbol: str = "NIFTY",
    db: Session | None = None,
) -> dict[str, Any]:
    """Compute Put-Call Ratio (PCR), Max-OI strikes, spot bracket, and strike OI breakdown."""
    clean_symbol = symbol.strip().upper()
    owns_session = db is None
    session = SessionLocal() if owns_session else db
    assert session is not None

    try:
        row = session.execute(_PCR_AND_MAX_OI_SQL, {"symbol": clean_symbol}).mappings().one()
        row_count = int(row["row_count"] or 0)
        if row_count == 0:
            return {
                "symbol": clean_symbol,
                "expiry_date": "",
                "spot_price": None,
                "atm_strike": None,
                "lower_strike": None,
                "upper_strike": None,
                "max_single_strike_oi": 0,
                "realized_vol": 0.145,
                "data_source": "UNINITIALIZED",
                "total_put_oi": 0,
                "total_call_oi": 0,
                "pcr_oi": 0.0,
                "max_call_oi_strike": None,
                "max_put_oi_strike": None,
                "captured_at": None,
                "strikes_oi": [],
            }

        spot_price = float(row["spot_price"])
        chart_window = 2000.0 if clean_symbol == "BANKNIFTY" else 1000.0
        strike_rows = (
            session.execute(
                _STRIKES_OI_BREAKDOWN_SQL,
                {
                    "symbol": clean_symbol,
                    "min_strike": spot_price - chart_window,
                    "max_strike": spot_price + chart_window,
                },
            )
            .mappings()
            .all()
        )
        strikes_oi: list[dict[str, float | int | bool]] = []
        max_single_strike_oi = 0
        window_strikes: list[float] = []

        for sr in strike_rows:
            strike_val = float(sr["strike_price"])
            call_oi = int(sr["call_oi"])
            put_oi = int(sr["put_oi"])
            max_single_strike_oi = max(max_single_strike_oi, call_oi, put_oi)
            window_strikes.append(strike_val)
            strikes_oi.append(
                {
                    "strike": strike_val,
                    "strike_price": strike_val,
                    "call_ltp": float(sr["call_ltp"]),
                    "call_iv": float(sr["call_iv"]),
                    "call_delta": float(sr["call_delta"]),
                    "call_oi": call_oi,
                    "call_is_itm": strike_val < spot_price,
                    "put_ltp": float(sr["put_ltp"]),
                    "put_iv": float(sr["put_iv"]),
                    "put_delta": float(sr["put_delta"]),
                    "put_oi": put_oi,
                    "put_is_itm": strike_val > spot_price,
                }
            )

        atm_strike, lower_strike, upper_strike = compute_spot_bracket(
            spot_price=spot_price,
            symbol=clean_symbol,
            strike_list=window_strikes,
        )

        total_put_oi = int(row["total_put_oi"])
        total_call_oi = int(row["total_call_oi"])
        pcr_oi = round(total_put_oi / total_call_oi, 3) if total_call_oi > 0 else 0.0

        raw_ts = row["captured_at"]
        captured_at_str = (
            raw_ts.isoformat() if isinstance(raw_ts, datetime) else str(raw_ts)
        )

        return {
            "symbol": clean_symbol,
            "expiry_date": str(row["expiry_date"] or ""),
            "spot_price": spot_price,
            "atm_strike": atm_strike,
            "lower_strike": lower_strike,
            "upper_strike": upper_strike,
            "max_single_strike_oi": max_single_strike_oi,
            "realized_vol": round(float(row["realized_vol"] or 0.145), 4),
            "data_source": str(row["data_source"] or "NSE OFFICIAL LIVE"),
            "total_put_oi": total_put_oi,
            "total_call_oi": total_call_oi,
            "pcr_oi": pcr_oi,
            "max_call_oi_strike": (
                float(row["max_call_oi_strike"])
                if row["max_call_oi_strike"] is not None
                else None
            ),
            "max_put_oi_strike": (
                float(row["max_put_oi_strike"])
                if row["max_put_oi_strike"] is not None
                else None
            ),
            "captured_at": captured_at_str,
            "strikes_oi": strikes_oi,
        }
    finally:
        if owns_session:
            session.close()
