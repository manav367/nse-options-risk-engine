"""Database configuration, ORM models, and SQL analytics for NSE option chains."""

from __future__ import annotations

import math
import os
from collections.abc import Generator, Sequence
from datetime import date, datetime, time as dt_time, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import (
    DateTime,
    Float,
    Integer,
    String,
    create_engine,
    delete,
    func,
    inspect,
    select,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

from app.index_config import INDEX_CONFIGS
from app.quant_math import (
    DEFAULT_RISK_FREE_RATE,
    OptionType,
    calculate_black76_greeks,
    calculate_greeks,
    compute_synthetic_future,
    implied_volatility,
    solve_black76_iv,
)

DATABASE_URL: str = os.getenv("DATABASE_URL", "sqlite:///./nse_options.db")

if DATABASE_URL.startswith("sqlite:///") and ":memory:" not in DATABASE_URL:
    _sqlite_raw_path = DATABASE_URL.replace("sqlite:///", "", 1)
    if _sqlite_raw_path:
        try:
            Path(_sqlite_raw_path).expanduser().resolve().parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass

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
    previous_close: Mapped[float] = mapped_column(
        Float,
        nullable=False,
        default=0.0,
        server_default="0.0",
    )
    day_high: Mapped[float] = mapped_column(
        Float,
        nullable=False,
        default=0.0,
        server_default="0.0",
    )
    day_low: Mapped[float] = mapped_column(
        Float,
        nullable=False,
        default=0.0,
        server_default="0.0",
    )
    strike_price: Mapped[float] = mapped_column(Float, nullable=False, index=True)
    option_type: Mapped[str] = mapped_column(String(4), nullable=False)
    ltp: Mapped[float] = mapped_column(Float, nullable=False)
    ltp_change: Mapped[float] = mapped_column(
        Float,
        nullable=False,
        default=0.0,
        server_default="0.0",
    )
    ltp_chg_pct: Mapped[float] = mapped_column(
        Float,
        nullable=False,
        default=0.0,
        server_default="0.0",
    )
    open_interest: Mapped[int] = mapped_column(Integer, nullable=False)
    volume: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    change_in_oi: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    call_oi_change: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    put_oi_change: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    implied_volatility: Mapped[float] = mapped_column(Float, nullable=False)
    delta: Mapped[float] = mapped_column(Float, nullable=False)
    gamma: Mapped[float] = mapped_column(Float, nullable=False)
    theta: Mapped[float] = mapped_column(
        Float,
        nullable=False,
        default=0.0,
        server_default="0.0",
    )
    vega: Mapped[float] = mapped_column(
        Float,
        nullable=False,
        default=0.0,
        server_default="0.0",
    )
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
            if "previous_close" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN previous_close FLOAT NOT NULL DEFAULT 0.0"
                    )
                )
            if "change_in_oi" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN change_in_oi INTEGER NOT NULL DEFAULT 0"
                    )
                )
            if "call_oi_change" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN call_oi_change INTEGER NOT NULL DEFAULT 0"
                    )
                )
            if "put_oi_change" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN put_oi_change INTEGER NOT NULL DEFAULT 0"
                    )
                )
            if "theta" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN theta FLOAT NOT NULL DEFAULT 0.0"
                    )
                )
            if "vega" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN vega FLOAT NOT NULL DEFAULT 0.0"
                    )
                )
            if "volume" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN volume INTEGER NOT NULL DEFAULT 0"
                    )
                )
            if "day_high" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN day_high FLOAT NOT NULL DEFAULT 0.0"
                    )
                )
            if "day_low" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN day_low FLOAT NOT NULL DEFAULT 0.0"
                    )
                )
            if "ltp_change" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN ltp_change FLOAT NOT NULL DEFAULT 0.0"
                    )
                )
            if "ltp_chg_pct" not in existing_cols:
                conn.execute(
                    text(
                        "ALTER TABLE option_chain_snapshots "
                        "ADD COLUMN ltp_chg_pct FLOAT NOT NULL DEFAULT 0.0"
                    )
                )


def purge_all_snapshots() -> None:
    """Clear stale option_chain_snapshots on server startup so fresh 1x exchange OI hydrates cleanly."""
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM option_chain_snapshots"))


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
            previous_close,
            day_high,
            day_low,
            strike_price,
            option_type,
            open_interest,
            change_in_oi,
            call_oi_change,
            put_oi_change,
            realized_vol,
            data_source,
            captured_at
        FROM option_chain_snapshots
        WHERE symbol = :symbol
          AND (:expiry_filter = '' OR expiry_date = :expiry_filter)
          AND captured_at = (
              SELECT MAX(captured_at)
              FROM option_chain_snapshots
              WHERE symbol = :symbol
                AND (:expiry_filter = '' OR expiry_date = :expiry_filter)
          )
    ),
    totals AS (
        SELECT
            COUNT(*) AS row_count,
            MAX(expiry_date) AS expiry_date,
            MAX(spot_price) AS spot_price,
            MAX(previous_close) AS previous_close,
            MAX(day_high) AS day_high,
            MAX(day_low) AS day_low,
            MAX(realized_vol) AS realized_vol,
            MAX(data_source) AS data_source,
            MAX(captured_at) AS captured_at,
            COALESCE(SUM(CASE WHEN option_type = 'PE' THEN open_interest ELSE 0 END), 0) AS total_put_oi,
            COALESCE(SUM(CASE WHEN option_type = 'CE' THEN open_interest ELSE 0 END), 0) AS total_call_oi,
            COALESCE(
                SUM(
                    CASE
                        WHEN option_type = 'PE' THEN COALESCE(NULLIF(put_oi_change, 0), change_in_oi)
                        ELSE 0
                    END
                ),
                0
            ) AS total_put_oi_change,
            COALESCE(
                SUM(
                    CASE
                        WHEN option_type = 'CE' THEN COALESCE(NULLIF(call_oi_change, 0), change_in_oi)
                        ELSE 0
                    END
                ),
                0
            ) AS total_call_oi_change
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
        t.previous_close,
        t.day_high,
        t.day_low,
        t.realized_vol,
        t.data_source,
        t.captured_at,
        t.total_put_oi,
        t.total_call_oi,
        t.total_put_oi_change,
        t.total_call_oi_change,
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
            ltp_change,
            ltp_chg_pct,
            open_interest,
            volume,
            change_in_oi,
            call_oi_change,
            put_oi_change,
            implied_volatility,
            delta,
            gamma,
            theta,
            vega
        FROM option_chain_snapshots
        WHERE symbol = :symbol
          AND (:expiry_filter = '' OR expiry_date = :expiry_filter)
          AND captured_at = (
              SELECT MAX(captured_at)
              FROM option_chain_snapshots
              WHERE symbol = :symbol
                AND (:expiry_filter = '' OR expiry_date = :expiry_filter)
          )
    )
    SELECT
        strike_price,
        COALESCE(SUM(CASE WHEN option_type = 'CE' THEN open_interest ELSE 0 END), 0) AS call_oi,
        COALESCE(SUM(CASE WHEN option_type = 'PE' THEN open_interest ELSE 0 END), 0) AS put_oi,
        COALESCE(SUM(CASE WHEN option_type = 'CE' THEN volume ELSE 0 END), 0) AS call_volume,
        COALESCE(SUM(CASE WHEN option_type = 'PE' THEN volume ELSE 0 END), 0) AS put_volume,
        COALESCE(
            SUM(
                CASE
                    WHEN option_type = 'CE' THEN COALESCE(NULLIF(call_oi_change, 0), change_in_oi)
                    ELSE 0
                END
            ),
            0
        ) AS call_oi_change,
        COALESCE(
            SUM(
                CASE
                    WHEN option_type = 'PE' THEN COALESCE(NULLIF(put_oi_change, 0), change_in_oi)
                    ELSE 0
                END
            ),
            0
        ) AS put_oi_change,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN ltp END), 0.0) AS call_ltp,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN ltp END), 0.0) AS put_ltp,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN ltp_change END), 0.0) AS call_ltp_change,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN ltp_change END), 0.0) AS put_ltp_change,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN ltp_chg_pct END), 0.0) AS call_ltp_chg_pct,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN ltp_chg_pct END), 0.0) AS put_ltp_chg_pct,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN implied_volatility END), 0.0) AS call_iv,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN implied_volatility END), 0.0) AS put_iv,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN delta END), 0.0) AS call_delta,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN delta END), 0.0) AS put_delta,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN gamma END), 0.0) AS call_gamma,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN gamma END), 0.0) AS put_gamma,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN theta END), 0.0) AS call_theta,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN theta END), 0.0) AS put_theta,
        COALESCE(MAX(CASE WHEN option_type = 'CE' THEN vega END), 0.0) AS call_vega,
        COALESCE(MAX(CASE WHEN option_type = 'PE' THEN vega END), 0.0) AS put_vega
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
    spec = INDEX_CONFIGS.get(symbol.strip().upper())
    step = float(spec["strike_step"]) if spec is not None else 50.0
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


def compute_oi_change_pct(current_oi: int, oi_change: int) -> float:
    """Compute intraday OI percentage change relative to prior OI (prev_oi = current_oi - oi_change)."""
    prev_oi = int(current_oi) - int(oi_change)
    return round((int(oi_change) / prev_oi) * 100.0, 2) if prev_oi > 0 else 0.0


def compute_oi_buildup_signal(total_put_oi_change: int, total_call_oi_change: int) -> str:
    """Classify intraday OI change flow across active expiry strikes."""
    if total_put_oi_change == total_call_oi_change:
        if total_put_oi_change < 0:
            return "LONG/SHORT UNWINDING"
        return "BALANCED OI FLOW"
    if total_put_oi_change > total_call_oi_change and total_put_oi_change > 0:
        return "FRESH PUT WRITING"
    if total_call_oi_change > total_put_oi_change and total_call_oi_change > 0:
        return "FRESH CALL WRITING"
    return "LONG/SHORT UNWINDING"


def get_ist_zone() -> timezone | ZoneInfo:
    """Return Asia/Kolkata ZoneInfo (with UTC+05:30 fallback if system tzdata is absent)."""
    try:
        return ZoneInfo("Asia/Kolkata")
    except ZoneInfoNotFoundError:  # pragma: no cover
        return timezone(timedelta(hours=5, minutes=30))


IST_ZONE = get_ist_zone()

_EXPIRY_DATE_FORMATS: tuple[str, ...] = (
    "%d-%b-%Y",
    "%d %b %Y",
    "%d-%b-%y",
    "%d %b %y",
    "%d-%m-%Y",
    "%Y-%m-%d",
    "%d/%m/%Y",
)


def parse_expiry_date(expiry_str: str) -> date | None:
    """Parse an NSE, BSE, or ISO expiry date string into a ``date`` object."""
    cleaned = " ".join((expiry_str or "").strip().split())
    if not cleaned:
        return None
    for fmt in _EXPIRY_DATE_FORMATS:
        try:
            return datetime.strptime(cleaned, fmt).date()
        except ValueError:
            continue
    return None


def get_today_ist(now_utc: datetime | None = None) -> date:
    """Return today's calendar date in ``Asia/Kolkata`` (IST)."""
    current = now_utc if now_utc is not None else datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return current.astimezone(IST_ZONE).date()


def is_expiry_expired_ist(expiry_str: str, now_utc: datetime | None = None) -> bool:
    """Return True if ``expiry_str`` parses to a calendar date strictly earlier than today in IST."""
    exp_date = parse_expiry_date(expiry_str)
    if exp_date is None:
        return False
    return exp_date < get_today_ist(now_utc=now_utc)


def select_active_expiries(
    expiry_dates: Sequence[str],
    max_count: int = 6,
    now_utc: datetime | None = None,
) -> list[str]:
    """Return up to ``max_count`` ordered non-expired expiry dates (>= today_ist)."""
    today_ist = get_today_ist(now_utc=now_utc)
    active: list[str] = []
    seen: set[str] = set()
    for raw_exp in expiry_dates:
        exp_str = str(raw_exp or "").strip()
        if not exp_str or exp_str in seen:
            continue
        parsed = parse_expiry_date(exp_str)
        if parsed is None or parsed >= today_ist:
            seen.add(exp_str)
            active.append(exp_str)
            if len(active) >= max_count:
                break
    return active


def select_active_expiry(
    expiry_dates: Sequence[str],
    now_utc: datetime | None = None,
) -> str:
    """Return the nearest non-expired expiry date (>= today_ist) from ``expiry_dates``."""
    cleaned_list = [str(e).strip() for e in expiry_dates if e and str(e).strip()]
    if not cleaned_list:
        raise ValueError("No expiryDates provided.")
    active = select_active_expiries(cleaned_list, max_count=1, now_utc=now_utc)
    if active:
        return active[0]
    today_ist = get_today_ist(now_utc=now_utc)
    raise ValueError(
        f"All candidate expiryDates are expired (< {today_ist.isoformat()}): {cleaned_list[:3]}"
    )


def _coerce_utc_datetime(raw_ts: datetime | str | None) -> datetime | None:
    """Convert a ``datetime`` or ISO string into a timezone-aware UTC ``datetime``."""
    if raw_ts is None:
        return None
    if isinstance(raw_ts, datetime):
        return raw_ts if raw_ts.tzinfo is not None else raw_ts.replace(tzinfo=timezone.utc)
    raw_str = str(raw_ts).strip()
    if not raw_str:
        return None
    try:
        parsed = datetime.fromisoformat(raw_str.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def format_last_updated_ist(
    captured_at: datetime | str | None,
    now_utc: datetime | None = None,
) -> str:
    """Format dataset freshness timestamp in IST (with seconds during live market hours, e.g. '02 Dec 2026, 09:36:42 AM IST')."""
    dt_utc = _coerce_utc_datetime(captured_at)
    if dt_utc is None:
        dt_utc = _coerce_utc_datetime(now_utc) or datetime.now(timezone.utc)
    ts_ist = dt_utc.astimezone(IST_ZONE)

    if ts_ist.weekday() < 5 and dt_time(9, 15, 0) <= ts_ist.time() <= dt_time(15, 30, 0):
        return ts_ist.strftime("%d %b %Y, %I:%M:%S %p IST")

    if ts_ist.weekday() >= 5:
        session_dt = ts_ist - timedelta(days=ts_ist.weekday() - 4)
        return f"{session_dt.strftime('%d %b %Y')}, 03:30 PM IST"

    if ts_ist.time() < dt_time(9, 15, 0):
        days_back = 3 if ts_ist.weekday() == 0 else 1
        session_dt = ts_ist - timedelta(days=days_back)
        return f"{session_dt.strftime('%d %b %Y')}, 03:30 PM IST"

    return f"{ts_ist.strftime('%d %b %Y')}, 03:30 PM IST"


def purge_expired_snapshots(
    db: Session,
    symbol: str | None = None,
    now_utc: datetime | None = None,
) -> int:
    """Delete ``OptionChainSnapshot`` rows whose ``expiry_date`` is in the past (< today_ist)."""
    stmt = select(OptionChainSnapshot.symbol, OptionChainSnapshot.expiry_date).distinct()
    if symbol:
        stmt = stmt.where(OptionChainSnapshot.symbol == symbol.strip().upper())

    pairs = db.execute(stmt).all()
    deleted_total = 0
    for sym_val, exp_val in pairs:
        if exp_val and is_expiry_expired_ist(str(exp_val), now_utc=now_utc):
            res = db.execute(
                delete(OptionChainSnapshot).where(
                    OptionChainSnapshot.symbol == sym_val,
                    OptionChainSnapshot.expiry_date == exp_val,
                )
            )
            deleted_total += int(res.rowcount or 0)
    if deleted_total > 0:
        db.commit()
    return deleted_total


def save_option_chain_snapshot(
    db: Session,
    symbol: str,
    snapshots: Sequence[OptionChainSnapshot],
    expiry_date: str | None = None,
    now_utc: datetime | None = None,
) -> None:
    """Overwrite prior snapshots for ``(symbol, expiry_date)`` cleanly and purge any expired rows."""
    clean_symbol = symbol.strip().upper()
    target_exp = (
        expiry_date
        if expiry_date is not None
        else (snapshots[0].expiry_date if snapshots else "")
    ).strip()
    try:
        purge_expired_snapshots(db, now_utc=now_utc)
        if target_exp:
            db.execute(
                delete(OptionChainSnapshot).where(
                    OptionChainSnapshot.symbol == clean_symbol,
                    OptionChainSnapshot.expiry_date.in_([target_exp, ""]),
                )
            )
        else:
            db.execute(
                delete(OptionChainSnapshot).where(OptionChainSnapshot.symbol == clean_symbol)
            )
        db.add_all(list(snapshots))
        db.commit()
    except Exception:
        db.rollback()
        raise


def is_analytics_snapshot_stale(
    analytics: dict[str, Any],
    max_age_seconds: float = 60.0,
    requested_expiry: str | None = None,
    now_utc: datetime | None = None,
) -> bool:
    """Return True if cached analytics are missing, mismatched on expiry, expired (< today_ist), or > max_age_seconds old."""
    if analytics.get("spot_price") is None or not analytics.get("strikes_oi"):
        return True
    exp_str = str(analytics.get("expiry_date") or "").strip()
    if not exp_str or is_expiry_expired_ist(exp_str, now_utc=now_utc):
        return True
    req_clean = (requested_expiry or "").strip()
    if req_clean and exp_str != req_clean:
        return True
    captured_utc = _coerce_utc_datetime(analytics.get("captured_at"))
    if captured_utc is None:
        return True
    ref_utc = _coerce_utc_datetime(now_utc) or datetime.now(timezone.utc)
    return (ref_utc - captured_utc).total_seconds() > max_age_seconds


def is_market_open_ist(now_utc: datetime | None = None) -> bool:
    """Return True strictly on Monday–Friday between 09:15:00 and 15:30:00 IST."""
    current = now_utc if now_utc is not None else datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    now_ist = current.astimezone(IST_ZONE)
    if now_ist.weekday() >= 5:
        return False
    t_now = now_ist.time()
    return dt_time(9, 15, 0) <= t_now <= dt_time(15, 30, 0)


def compute_exact_time_to_expiry_years(
    expiry_str: str,
    now_utc: datetime | None = None,
) -> float:
    """Compute exact fractional T (in years) from current IST time (capped at 15:30 IST if closed) to 15:30:00 IST on expiry_date."""
    current = now_utc if now_utc is not None else datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    now_ist = current.astimezone(IST_ZONE)

    # Cap valuation clock at 15:30:00 IST of the active/most-recent session when market is closed
    if now_ist.weekday() >= 5:
        days_since_friday = now_ist.weekday() - 4
        ref_ist = (now_ist - timedelta(days=days_since_friday)).replace(
            hour=15, minute=30, second=0, microsecond=0
        )
    elif now_ist.time() > dt_time(15, 30, 0):
        ref_ist = now_ist.replace(hour=15, minute=30, second=0, microsecond=0)
    elif now_ist.time() < dt_time(9, 15, 0):
        days_back = 3 if now_ist.weekday() == 0 else 1
        ref_ist = (now_ist - timedelta(days=days_back)).replace(
            hour=15, minute=30, second=0, microsecond=0
        )
    else:
        ref_ist = now_ist

    cleaned = " ".join((expiry_str or "").strip().split())
    exp_date: date | None = None
    for fmt in ("%d-%b-%Y", "%d %b %Y", "%d-%b-%y", "%d %b %y", "%d-%m-%Y", "%Y-%m-%d"):
        try:
            exp_date = datetime.strptime(cleaned, fmt).date()
            break
        except ValueError:
            continue

    if exp_date is None:
        return 7.0 / 365.0

    expiry_cutoff_ist = datetime(
        exp_date.year,
        exp_date.month,
        exp_date.day,
        15,
        30,
        0,
        tzinfo=IST_ZONE,
    )
    seconds_remaining = (expiry_cutoff_ist - ref_ist).total_seconds()
    return max(seconds_remaining, 60.0) / (365.0 * 24.0 * 3600.0)


def _iv_to_decimal(raw_iv: float) -> float:
    if raw_iv <= 0.0:
        return 0.0
    return raw_iv / 100.0 if raw_iv > 2.5 else raw_iv


def _expiry_str_to_years(expiry_str: str, reference_date: date | None = None) -> float:
    if reference_date is not None:
        ref_dt = datetime(
            reference_date.year,
            reference_date.month,
            reference_date.day,
            12,
            0,
            0,
            tzinfo=IST_ZONE,
        )
        return compute_exact_time_to_expiry_years(expiry_str, now_utc=ref_dt)
    return compute_exact_time_to_expiry_years(expiry_str)


def classify_buyer_regime(atm_iv_pct: float) -> str:
    """Classify option buyer volatility regime from ATM IV percentage."""
    if atm_iv_pct < 14.0:
        return "LOW IV • CHEAP PREMIUMS"
    if atm_iv_pct <= 20.0:
        return "MODERATE IV"
    return "HIGH IV • CRUSH RISK"


def compute_buyer_theta_and_atm_iv(
    strikes_oi: Sequence[dict[str, Any]],
    spot_price: float,
    lot_size: int,
    expiry_date: str = "",
    fallback_vol: float = 0.145,
    synthetic_future: float | None = None,
) -> tuple[float, float, float, str]:
    """Compute Black-76 (atm_iv_pct, atm_call_theta_lot, atm_put_theta_lot, buyer_regime) at the ATM strike."""
    t_years = _expiry_str_to_years(expiry_date)
    if not strikes_oi or spot_price <= 0.0:
        atm_iv_pct = round(max(fallback_vol, 0.01) * 100.0, 2)
        return atm_iv_pct, 0.0, 0.0, classify_buyer_regime(atm_iv_pct)

    forward_price = (
        float(synthetic_future)
        if synthetic_future is not None and synthetic_future > 0.0
        else compute_synthetic_future(spot_price, strikes_oi, T=t_years)
    )
    atm_row = min(strikes_oi, key=lambda r: abs(float(r["strike_price"]) - spot_price))
    atm_strike = float(atm_row["strike_price"])

    call_ltp = float(atm_row.get("call_ltp") or 0.0)
    put_ltp = float(atm_row.get("put_ltp") or 0.0)
    stored_call_iv = _iv_to_decimal(float(atm_row.get("call_iv") or 0.0))
    stored_put_iv = _iv_to_decimal(float(atm_row.get("put_iv") or 0.0))

    solved_call_iv = (
        solve_black76_iv(
            market_price=call_ltp,
            F=forward_price,
            K=atm_strike,
            T=t_years,
            option_type="CE",
        )
        if call_ltp > 0.0
        else None
    )
    solved_put_iv = (
        solve_black76_iv(
            market_price=put_ltp,
            F=forward_price,
            K=atm_strike,
            T=t_years,
            option_type="PE",
        )
        if put_ltp > 0.0
        else None
    )

    call_iv_dec = solved_call_iv if solved_call_iv is not None else stored_call_iv
    put_iv_dec = solved_put_iv if solved_put_iv is not None else stored_put_iv

    valid_ivs = [v for v in (call_iv_dec, put_iv_dec) if v > 0.0]
    avg_iv_dec = (sum(valid_ivs) / len(valid_ivs)) if valid_ivs else max(fallback_vol, 0.01)
    atm_iv_pct = round(avg_iv_dec * 100.0, 2)

    eff_call_sigma = call_iv_dec if call_iv_dec > 0.0 else avg_iv_dec
    eff_put_sigma = put_iv_dec if put_iv_dec > 0.0 else avg_iv_dec

    def _leg_theta(opt_type: OptionType, sigma_dec: float, stored_theta: float) -> float:
        if stored_theta != 0.0:
            return stored_theta
        return calculate_black76_greeks(
            F=forward_price,
            K=atm_strike,
            T=t_years,
            sigma=sigma_dec,
            option_type=opt_type,
        )["theta"]

    call_theta = _leg_theta("CE", eff_call_sigma, float(atm_row.get("call_theta") or 0.0))
    put_theta = _leg_theta("PE", eff_put_sigma, float(atm_row.get("put_theta") or 0.0))

    atm_call_theta_lot = round(call_theta * lot_size, 2)
    atm_put_theta_lot = round(put_theta * lot_size, 2)
    buyer_regime = classify_buyer_regime(atm_iv_pct)
    return atm_iv_pct, atm_call_theta_lot, atm_put_theta_lot, buyer_regime


def get_pcr_and_max_oi_analytics(
    symbol: str = "NIFTY",
    db: Session | None = None,
    expiry: str | None = None,
) -> dict[str, Any]:
    """Compute Put-Call Ratio (PCR), Max-OI strikes, spot bracket, and strike OI breakdown."""
    clean_symbol = symbol.strip().upper()
    expiry_filter = (expiry or "").strip()
    spec = INDEX_CONFIGS.get(clean_symbol)
    exchange = str(spec["exchange"]) if spec is not None else "NSE"
    display_name = str(spec["display_name"]) if spec is not None else clean_symbol
    lot_size = int(spec["lot_size"]) if spec is not None else 65
    strike_step = int(spec["strike_step"]) if spec is not None else 50
    chart_window = float(spec["chart_window"]) if spec is not None else 1000.0

    owns_session = db is None
    session = SessionLocal() if owns_session else db
    assert session is not None

    try:
        purge_expired_snapshots(session, symbol=clean_symbol)
        stored_exps_raw = [
            str(val).strip()
            for (val,) in session.execute(
                select(OptionChainSnapshot.expiry_date)
                .where(OptionChainSnapshot.symbol == clean_symbol)
                .distinct()
            ).all()
            if val and str(val).strip()
        ]
        stored_exps_sorted = sorted(
            stored_exps_raw,
            key=lambda s: parse_expiry_date(s) or date.max,
        )
        db_available_expiries = select_active_expiries(stored_exps_sorted, max_count=6)

        row = (
            session.execute(
                _PCR_AND_MAX_OI_SQL,
                {"symbol": clean_symbol, "expiry_filter": expiry_filter},
            )
            .mappings()
            .one()
        )
        row_count = int(row["row_count"] or 0)
        market_status = "OPEN" if is_market_open_ist() else "CLOSED"
        if row_count == 0:
            return {
                "symbol": clean_symbol,
                "exchange": exchange,
                "display_name": display_name,
                "lot_size": lot_size,
                "strike_step": strike_step,
                "market_status": market_status,
                "expiry_date": "",
                "available_expiries": db_available_expiries,
                "spot_price": None,
                "synthetic_future": 0.0,
                "time_to_expiry_years": 0.0,
                "previous_close": None,
                "day_high": None,
                "day_low": None,
                "spot_change": 0.0,
                "spot_change_pct": 0.0,
                "is_positive": True,
                "atm_strike": None,
                "lower_strike": None,
                "upper_strike": None,
                "max_single_strike_oi": 0,
                "realized_vol": 0.145,
                "data_source": "UNINITIALIZED",
                "total_put_oi": 0,
                "total_call_oi": 0,
                "total_put_oi_change": 0,
                "total_call_oi_change": 0,
                "oi_buildup_signal": "BALANCED OI FLOW",
                "atm_iv": 0.0,
                "atm_call_theta_lot": 0.0,
                "atm_put_theta_lot": 0.0,
                "buyer_regime": "LOW IV • CHEAP PREMIUMS",
                "pcr_oi": 0.0,
                "max_call_oi_strike": None,
                "max_put_oi_strike": None,
                "captured_at": None,
                "last_updated_ist": "",
                "strikes_oi": [],
            }

        spot_price = round(float(row["spot_price"]), 2)
        raw_prev_close = float(row["previous_close"] or 0.0)
        previous_close = round(raw_prev_close, 2) if raw_prev_close > 0.0 else spot_price
        raw_high = float(row["day_high"] or 0.0)
        raw_low = float(row["day_low"] or 0.0)
        day_high = (
            round(max(raw_high, spot_price), 2)
            if raw_high > 0.0
            else round(max(spot_price, previous_close) * 1.0035, 2)
        )
        day_low = (
            round(min(raw_low, spot_price), 2)
            if raw_low > 0.0
            else round(min(spot_price, previous_close) * 0.9965, 2)
        )
        spot_change = round(spot_price - previous_close, 2)
        spot_change_pct = (
            round((spot_change / previous_close) * 100.0, 2) if previous_close > 0.0 else 0.0
        )
        is_positive = bool(spot_price >= previous_close)
        strike_rows = (
            session.execute(
                _STRIKES_OI_BREAKDOWN_SQL,
                {
                    "symbol": clean_symbol,
                    "expiry_filter": expiry_filter,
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

        expiry_str = str(row["expiry_date"] or "")
        realized_vol_val = round(float(row["realized_vol"] or 0.145), 4)
        t_years = _expiry_str_to_years(expiry_str)
        synthetic_future = compute_synthetic_future(
            spot_price=spot_price,
            strike_quotes=[
                {
                    "strike_price": float(sr["strike_price"]),
                    "call_ltp": float(sr["call_ltp"]),
                    "put_ltp": float(sr["put_ltp"]),
                }
                for sr in strike_rows
            ],
            T=t_years,
        )

        for sr in strike_rows:
            strike_val = float(sr["strike_price"])
            call_oi = int(sr["call_oi"])
            put_oi = int(sr["put_oi"])
            max_single_strike_oi = max(max_single_strike_oi, call_oi, put_oi)
            window_strikes.append(strike_val)

            c_ltp = float(sr["call_ltp"])
            c_iv = float(sr["call_iv"])
            c_delta = float(sr["call_delta"])
            c_gamma = float(sr["call_gamma"])
            c_theta = float(sr["call_theta"])
            c_vega = float(sr["call_vega"])

            p_ltp = float(sr["put_ltp"])
            p_iv = float(sr["put_iv"])
            p_delta = float(sr["put_delta"])
            p_gamma = float(sr["put_gamma"])
            p_theta = float(sr["put_theta"])
            p_vega = float(sr["put_vega"])

            solved_c_iv = (
                solve_black76_iv(c_ltp, synthetic_future, strike_val, t_years, "CE")
                if c_ltp > 0.0
                else None
            )
            solved_p_iv = (
                solve_black76_iv(p_ltp, synthetic_future, strike_val, t_years, "PE")
                if p_ltp > 0.0
                else None
            )

            if (c_theta == 0.0 and c_vega == 0.0) and (c_iv > 0.0 or c_ltp > 0.0):
                eff_c_iv = (
                    solved_c_iv
                    if (strike_val >= synthetic_future and solved_c_iv is not None)
                    else (
                        solved_c_iv
                        or (c_iv if c_iv > 0.0 else None)
                        or solved_p_iv
                        or (p_iv if p_iv > 0.0 else None)
                        or 0.0
                    )
                )
                if eff_c_iv > 0.0:
                    cg = calculate_black76_greeks(
                        F=synthetic_future,
                        K=strike_val,
                        T=t_years,
                        sigma=eff_c_iv,
                        option_type="CE",
                    )
                    c_iv = eff_c_iv
                    c_delta = cg["delta"]
                    c_gamma = cg["gamma"]
                    c_theta = cg["theta"]
                    c_vega = cg["vega"]

            if (p_theta == 0.0 and p_vega == 0.0) and (p_iv > 0.0 or p_ltp > 0.0):
                eff_p_iv = (
                    solved_p_iv
                    if (strike_val <= synthetic_future and solved_p_iv is not None)
                    else (
                        solved_p_iv
                        or (p_iv if p_iv > 0.0 else None)
                        or solved_c_iv
                        or (c_iv if c_iv > 0.0 else None)
                        or 0.0
                    )
                )
                if eff_p_iv > 0.0:
                    pg = calculate_black76_greeks(
                        F=synthetic_future,
                        K=strike_val,
                        T=t_years,
                        sigma=eff_p_iv,
                        option_type="PE",
                    )
                    p_iv = eff_p_iv
                    p_delta = pg["delta"]
                    p_gamma = pg["gamma"]
                    p_theta = pg["theta"]
                    p_vega = pg["vega"]

            call_oi_chg = int(sr["call_oi_change"])
            put_oi_chg = int(sr["put_oi_change"])
            c_ltp_chg = round(float(sr["call_ltp_change"] or 0.0), 2)
            p_ltp_chg = round(float(sr["put_ltp_change"] or 0.0), 2)
            c_ltp_pct = round(float(sr["call_ltp_chg_pct"] or 0.0), 2)
            p_ltp_pct = round(float(sr["put_ltp_chg_pct"] or 0.0), 2)
            strikes_oi.append(
                {
                    "strike": strike_val,
                    "strike_price": strike_val,
                    "call_ltp": c_ltp,
                    "call_ltp_change": c_ltp_chg,
                    "call_ltp_chg_pct": c_ltp_pct,
                    "call_iv": c_iv,
                    "call_delta": c_delta,
                    "call_gamma": c_gamma,
                    "call_theta": c_theta,
                    "call_vega": c_vega,
                    "call_oi": call_oi,
                    "call_oi_change": call_oi_chg,
                    "call_oi_chg_pct": compute_oi_change_pct(call_oi, call_oi_chg),
                    "call_volume": int(sr["call_volume"]),
                    "call_is_itm": strike_val < spot_price,
                    "put_ltp": p_ltp,
                    "put_ltp_change": p_ltp_chg,
                    "put_ltp_chg_pct": p_ltp_pct,
                    "put_iv": p_iv,
                    "put_delta": p_delta,
                    "put_gamma": p_gamma,
                    "put_theta": p_theta,
                    "put_vega": p_vega,
                    "put_oi": put_oi,
                    "put_oi_change": put_oi_chg,
                    "put_oi_chg_pct": compute_oi_change_pct(put_oi, put_oi_chg),
                    "put_volume": int(sr["put_volume"]),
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
        total_put_oi_change = int(row["total_put_oi_change"] or 0)
        total_call_oi_change = int(row["total_call_oi_change"] or 0)
        oi_buildup_signal = compute_oi_buildup_signal(total_put_oi_change, total_call_oi_change)
        atm_iv, atm_call_theta_lot, atm_put_theta_lot, buyer_regime = compute_buyer_theta_and_atm_iv(
            strikes_oi=strikes_oi,
            spot_price=spot_price,
            lot_size=lot_size,
            expiry_date=expiry_str,
            fallback_vol=realized_vol_val,
            synthetic_future=synthetic_future,
        )
        pcr_oi = round(total_put_oi / total_call_oi, 3) if total_call_oi > 0 else 0.0

        raw_ts = row["captured_at"]
        captured_at_str = (
            raw_ts.isoformat() if isinstance(raw_ts, datetime) else str(raw_ts)
        )
        last_updated_ist = format_last_updated_ist(raw_ts)

        active_exp_str = str(row["expiry_date"] or "")
        effective_expiries = list(db_available_expiries)
        if active_exp_str and active_exp_str not in effective_expiries and not is_expiry_expired_ist(active_exp_str):
            effective_expiries.insert(0, active_exp_str)

        return {
            "symbol": clean_symbol,
            "exchange": exchange,
            "display_name": display_name,
            "lot_size": lot_size,
            "strike_step": strike_step,
            "market_status": market_status,
            "expiry_date": active_exp_str,
            "available_expiries": effective_expiries[:6],
            "spot_price": spot_price,
            "synthetic_future": synthetic_future,
            "time_to_expiry_years": round(t_years, 8),
            "previous_close": previous_close,
            "day_high": day_high,
            "day_low": day_low,
            "spot_change": spot_change,
            "spot_change_pct": spot_change_pct,
            "is_positive": is_positive,
            "atm_strike": atm_strike,
            "lower_strike": lower_strike,
            "upper_strike": upper_strike,
            "max_single_strike_oi": max_single_strike_oi,
            "realized_vol": round(float(row["realized_vol"] or 0.145), 4),
            "data_source": str(row["data_source"] or "NSE OFFICIAL LIVE"),
            "total_put_oi": total_put_oi,
            "total_call_oi": total_call_oi,
            "total_put_oi_change": total_put_oi_change,
            "total_call_oi_change": total_call_oi_change,
            "oi_buildup_signal": oi_buildup_signal,
            "atm_iv": atm_iv,
            "atm_call_theta_lot": atm_call_theta_lot,
            "atm_put_theta_lot": atm_put_theta_lot,
            "buyer_regime": buyer_regime,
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
            "last_updated_ist": last_updated_ist,
            "strikes_oi": strikes_oi,
        }
    finally:
        if owns_session:
            session.close()
