"""Database configuration, ORM models, and SQL analytics for NSE option chains."""

from __future__ import annotations

import os
from collections.abc import Generator
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import DateTime, Float, Integer, String, create_engine, func, text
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
    spot_price: Mapped[float] = mapped_column(Float, nullable=False)
    strike_price: Mapped[float] = mapped_column(Float, nullable=False, index=True)
    option_type: Mapped[str] = mapped_column(String(4), nullable=False)
    ltp: Mapped[float] = mapped_column(Float, nullable=False)
    open_interest: Mapped[int] = mapped_column(Integer, nullable=False)
    implied_volatility: Mapped[float] = mapped_column(Float, nullable=False)
    delta: Mapped[float] = mapped_column(Float, nullable=False)
    gamma: Mapped[float] = mapped_column(Float, nullable=False)
    captured_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        index=True,
        default=lambda: datetime.now(timezone.utc),
        server_default=func.now(),
    )


def init_db() -> None:
    """Create all database tables if they do not already exist."""
    Base.metadata.create_all(bind=engine)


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
            spot_price,
            strike_price,
            option_type,
            open_interest,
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
            MAX(spot_price) AS spot_price,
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
        t.spot_price,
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


def get_pcr_and_max_oi_analytics(
    symbol: str = "NIFTY",
    db: Session | None = None,
) -> dict[str, Any]:
    """Compute Put-Call Ratio (PCR) and Max OI support/resistance strikes via SQL CTE.

    Evaluates the most recent snapshot batch for ``symbol`` using a ``WITH latest_batch AS ...``
    common table expression to return ``total_put_oi``, ``total_call_oi``, ``pcr_oi``,
    ``max_call_oi_strike`` (resistance), and ``max_put_oi_strike`` (support).

    Args:
        symbol: Underlying NSE index symbol (default ``"NIFTY"``).
        db: Optional SQLAlchemy ``Session``. Opens a standalone session when omitted.

    Returns:
        Dictionary of aggregated OI metrics and support/resistance strikes.
    """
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
                "spot_price": None,
                "total_put_oi": 0,
                "total_call_oi": 0,
                "pcr_oi": 0.0,
                "max_call_oi_strike": None,
                "max_put_oi_strike": None,
                "captured_at": None,
            }

        raw_ts = row["captured_at"]
        captured_at_str = (
            raw_ts.isoformat() if isinstance(raw_ts, datetime) else str(raw_ts)
        )

        return {
            "symbol": clean_symbol,
            "spot_price": float(row["spot_price"]),
            "total_put_oi": int(row["total_put_oi"]),
            "total_call_oi": int(row["total_call_oi"]),
            "pcr_oi": float(row["pcr_oi"]),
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
        }
    finally:
        if owns_session:
            session.close()
