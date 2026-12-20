# NSE/BSE Options Pricing & Risk Analytics Terminal

Real-time options pricing, multi-leg portfolio Value-at-Risk (VaR), option chain analytics, and fullscreen technical charting terminal for Indian equity index derivatives (`NIFTY`, `BANKNIFTY`, `FINNIFTY`, `MIDCPNIFTY`, `SENSEX`, `BANKEX`).

[![CI](https://github.com/manav367/nse-options-risk-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/manav367/nse-options-risk-engine/actions/workflows/ci.yml)
![Python 3.11](https://img.shields.io/badge/Python-3.11-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-009688?logo=fastapi&logoColor=white)
![React + TypeScript](https://img.shields.io/badge/React_19-TypeScript-3178C6?logo=typescript&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white)

---

## Key Features

- **Pricing & Greeks Engine (`app/quant_math.py`, `app/risk_engine.py`)**
  - Side-by-side **Standard Black-Scholes (`q = 0`)** vs. **Merton BSM (`q = 1.2%`)** valuation with `₹0.05` exchange tick-size compliance and bounded Brent root-finding (`[0.01, 5.0]`) implied volatility solvers.
  - **Discounted Fischer Black (1976)** forward option pricing and analytical Greeks (`Δ`, `Γ`, daily `Θ`, `ν`, `ρ`) anchored to the option-implied synthetic forward (`F = K + e^{rT}(C - P)`, reducing to `F ≈ K + C - P` on near-dated weekly expiries) with OTM-to-ITM put-call parity IV inheritance.
  - Calibrated for **2026 NSE & BSE lot sizes and strike intervals**: `NIFTY` (`65`, `50`-pt), `BANKNIFTY` (`30`, `100`-pt), `FINNIFTY` (`60`, `50`-pt), `MIDCPNIFTY` (`120`, `25`-pt), `SENSEX` (`20`, `100`-pt), and `BANKEX` (`30`, `100`-pt).

- **Portfolio Risk & Value-at-Risk (`app/risk_engine.py`, `PortfolioVarTab.tsx`)**
  - Multi-leg strategy builder (`Long Call`, `Long Put`, `Short Straddle`, `Iron Condor`, `Bull Call Spread`, `Bear Put Spread`, plus 1-click `B`/`S` staging directly from the option chain).
  - Exact piecewise-linear analytical `Max Profit`, `Max Loss`, and net breakevens evaluated across all critical inflection points (`S = 0`, all leg strikes `K_i`, and `S -> ∞`), net of full Indian F&O statutory charges (`0.15%` sell-side STT, NSE transaction fees, SEBI turnover fees, buy-side stamp duty, brokerage, and `18%` GST) and SPAN + Exposure clearing margin estimates.
  - Side-by-side **1-Day 95% / 99% Delta-Normal VaR**, **second-order Taylor Delta-Gamma VaR** (`Δ·dS + 0.5·Γ·dS²`), and **Full Black-76 Scenario Revaluation**, plus a `7 × 3` Spot × Implied Volatility stress matrix (`-3%..+3%` spot × `-4..+4` IV pts) exposing short-gamma convexity tail risk where linear Delta-Normal VaR under-reports loss.

- **Live Option Chain & Fullscreen Pro Index Chart (`OptionChainTab.tsx`, `LiveIndexChart.tsx`)**
  - Dual-loop live streaming over WebSocket (`/ws/market/{symbol}?expiry=...`): `1.0s` official index spot updates and `2.0s` official option chain updates (`Standard` OI/Volume view and `Black-76 Forward Greeks` Per-Unit / Per-Lot view), PCR, Max Pain, Call/Put OI walls, and ATM Theta decay.
  - Fullscreen expandable TradingView Lightweight Charts v5 workspace (`Esc` to exit) activating technical overlays (`EMA 9/20/50/200`, `SMA 20/50`, `09:15 IST` session-reset `Intraday VWAP`, `Bollinger Bands (20, 2)`, `Supertrend (10, 3)`), candle transforms (`Candles | Hollow | Heikin-Ashi | Line`), session levels (`PDH / PDL / PDC`, `Max Pain`, `OI Walls`), time-synchronized `RSI (14)` and `MACD (12, 26, 9)` oscillator sub-panes, and an 8-tool coordinate-synced SVG drawing engine (`ChartDrawingOverlay.tsx`) with `Magnet Mode` OHLC snapping.

- **Data Integrity & Market Realism (`app/data_ingestor.py`, `app/reconciliation.py`)**
  - Primary ingestion from official NSE (`option-chain-v3`, `/api/allIndices`) and BSE endpoints, optional broker feed credentials (`Angel One`, `Groww`, `Upstox`), and a parity-calibrated 6-index settled snapshot (`app/data/fallback_snapshot.json`) for deterministic off-market and offline execution.
  - Automated market-data invariant audit (`/audit/{symbol}`) verifying put-call parity residuals, annualized implied carry bounds, previous-close percentage bases, strike monotonicity, and spot-to-candlestick close synchronization.

---

## Why Three Pricing Models? (Quant Design Note)

| Model | Forward / Drift Assumption | Formula Core (Call) | Why It Is Included |
| :--- | :--- | :--- | :--- |
| **Black-Scholes (`q = 0`)** | Spot carries at pure risk-free rate `r` with zero cash payouts (`F = S·e^{rT}`). | `S·N(d₁) - K·e^{-rT}·N(d₂)` | Textbook 1973 baseline; isolates the exact pricing and delta impact of ignoring index constituent dividends. |
| **Merton BSM (`q = 1.2%`)** | Continuous dividend yield `q` reduces forward drift (`F = S·e^{(r - q)T}`). | `S·e^{-qT}·N(d₁) - K·e^{-rT}·N(d₂)` | Captures NIFTY/SENSEX constituent dividend drag in single-contract fair-value vs. market-LTP comparisons (`Tab 1`). |
| **Black-76 (Synthetic Forward)** | Directly prices off market-implied parity forward `F = K_atm + e^{rT}(C_atm - P_atm)`. | `e^{-rT}·[F·N(d₁) - K·N(d₂)]` | Eliminates dividend-timing guesswork and repo-rate skew; aligns ATM Call/Put IVs and powers full-chain Greeks & portfolio VaR (`Tabs 2 & 3`). |

---

## Architecture & Tech Stack

```text
+-----------------------------------------------------------------------------------+
|                     React 19 + Vite + TypeScript Terminal (:5173)                 |
|  - Tab 1: Black-Scholes vs. Merton BSM Pricer & Payoff Cone (Recharts)            |
|  - Tab 2: Multi-Leg Strategy Builder, Delta-Gamma VaR & 7x3 Stress Matrix         |
|  - Tab 3: Live Option Chain + Fullscreen Pro Chart (Lightweight Charts v5 + SVG)  |
+-----------------------------------------+-----------------------------------------+
                                          |
                        REST JSON + Event-Driven WebSocket
                      (/pricing/*, /risk/*, /analytics/*, /ws/market/*)
                                          |
                                          v
+-----------------------------------------+-----------------------------------------+
|                        FastAPI Backend Service (:8000 / :8080)                    |
|  - app/main.py            Non-blocking async routes, CORS & dual-loop WS push     |
|  - app/reconciliation.py  Put-call parity, carry & spot-candle invariant audit    |
+--------------------+-----------------------------------------+--------------------+
                     |                                         |
                     v                                         v
+--------------------+--------------------+   +----------------+--------------------+
|       Quant Pricing & Risk Engine       |   |    Multi-Exchange ETL & Storage     |
|  - app/quant_math.py (BS, Merton, B76,  |   |  - app/data_ingestor.py (NSE, BSE,  |
|    C math.erf CDF/PDF, cached brentq)   |   |    yfinance OHLCV, settled fallback)|
|  - app/risk_engine.py (VaR, SEBI/NSE    |   |  - app/database.py (SQLAlchemy +    |
|    margin, statutory fees, payoff grid) |   |    SQL CTE PCR & OI aggregations)   |
+-----------------------------------------+   +-------------------------------------+
```

### Tech Stack
- **Backend:** Python 3.11, FastAPI, Uvicorn, Pydantic v2, SciPy (`brentq`, `norm`), NumPy, Pandas, SQLAlchemy (SQLite CTE analytics), `curl_cffi`, `yfinance`.
- **Frontend:** React 19, TypeScript, Vite 8, Tailwind CSS v4, TradingView `lightweight-charts` v5, Recharts, Lucide Icons.
- **Testing & Linting:** `pytest`, FastAPI `TestClient` (REST + WebSocket), Node native TypeScript test runner (`node:test`), `oxlint`, `tsc -b`.
- **Containerization & CI:** Docker (`python:3.11-slim`), Docker Compose, GitHub Actions (`.github/workflows/ci.yml`).

---

## Verification & CI Suite

Every `push` and `pull_request` to `main` runs [`.github/workflows/ci.yml`](.github/workflows/ci.yml):

1. **Backend Quantitative & API Suite (`pytest -v` — `41` tests across 3 modules):**
   - `tests/test_quant_math.py`: Put-call parity, boundary regimes (`T -> 0`, `σ -> 0`), finite-difference Greek verification, bounded BSM & Black-76 IV round-trips, `/health` liveness, and `ALLOWED_ORIGINS` CORS parsing.
   - `tests/test_risk_engine.py`: 2026 6-index lot-size scaling, Black-Scholes (`q = 0`) vs. Merton BSM (`q > 0`) separation, short-straddle negative-gamma convexity VaR (`Delta-Gamma VaR > Delta-Normal VaR`), SPAN/ELM margin offsets, statutory fee deductions, and exact `S = 0` analytical `max_profit` for long puts.
   - `tests/test_api_and_etl.py`: NSE/BSE lot-to-share OI scaling, `₹0.05` broker tick preservation, expired-contract rollover, SQL CTE batch isolation, invariant audit checks, and `/ws/market/{symbol}` WebSocket frame streaming.
2. **Frontend Indicator & Production Build Suite (`npm ci && npm run test && npm run build` — `3` indicator test suites + strict TypeScript build):**
   - `frontend/tests/indicators.test.ts`: Validates `SMA`/`EMA`, `09:15 IST` session-boundary `Intraday VWAP` reset, `Bollinger Bands (20, 2)`, `Supertrend (10, 3)`, `RSI (14)`, `MACD (12, 26, 9)`, `PDH/PDL/PDC` extraction, and `Heikin-Ashi` candle invariants, followed by `tsc -b && vite build`.

---

## Quick Start (Local & Docker)

### 1. Local Development (`.venv` + Vite)

**Backend (`http://127.0.0.1:8000`):**
```bash
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# Linux / macOS:
# source .venv/bin/activate

pip install -r requirements.txt
uvicorn app.main:app --host 127.0.0.1 --port 8000
```

**Frontend (`http://127.0.0.1:5173`):**
```bash
cd frontend
npm install
npm run dev -- --host 127.0.0.1 --port 5173
```

*(Or launch both servers together from the repo root with `python run.py`.)*

**Run Test Suites Locally:**
```bash
# Backend (41 tests)
pytest -v

# Frontend (3 indicator suites + production TypeScript/Vite build)
cd frontend && npm run test && npm run build
```

### 2. Docker (Containerized API on Port `8080`)

```bash
docker build -t nse-options-risk-engine .
docker run --rm -p 8080:8080 nse-options-risk-engine
```

Verify container health and interactive OpenAPI docs:
- Health probe: `http://localhost:8080/health`
- Swagger UI: `http://localhost:8080/docs`

---

## Screenshots

<!--
Drop 2–3 cropped 16:9 screenshots or a short 10–15s GIF under `assets/` and uncomment below:
1. `assets/tab3-option-chain-and-chart.png` — Live NSE Option Chain + Fullscreen Pro Chart (VWAP, Supertrend, Fib/R:R drawing tools)
2. `assets/tab2-portfolio-delta-gamma-var.png` — Multi-Leg Strategy Payoff, 99% Delta-Gamma VaR & 2D Spot x IV Stress Matrix
3. `assets/tab1-bs-vs-merton-pricer.png` — Side-by-side Black-Scholes (q=0) vs. Merton BSM (q=1.2%) Pricer & ±1σ Expected Move Cone
-->

> _Screenshots / terminal demo GIF placeholder — add captures to `assets/` and link here._

---

## Disclaimer

This software is built strictly for quantitative finance education, derivative risk modeling, and engineering portfolio demonstration; it does not constitute investment or trading advice.
