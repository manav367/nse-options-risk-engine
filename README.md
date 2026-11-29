# NSE Options Risk Engine & Trading Terminal

Full-stack quantitative options pricing, portfolio Value-at-Risk (VaR), and market-structure analytics platform built with **FastAPI**, **SciPy**, **SQLAlchemy**, **Yahoo Finance (`yfinance`)**, and a **React + TypeScript + Tailwind CSS + Recharts** institutional trading terminal for National Stock Exchange of India (NSE) equity index derivatives.

---

## Key Capabilities

- **Black-Scholes-Merton Pricing & Analytical Greeks (`app/quant_math.py`)**:
  - European Call (`CE`) and Put (`PE`) valuation benchmarked to the RBI T-bill risk-free rate (`r = 0.068`).
  - Analytical `delta`, `gamma`, daily `theta` (`/ 365`), `vega` (per `+1%` vol move), and `rho` (per `+1%` rate move), with clean handling of `T <= 0` and `sigma <= 0` boundary regimes.
- **Brent Root-Finding Implied Volatility Solver (`app/quant_math.py`)**:
  - Solves annualized implied volatility across `[1e-4, 5.0]` via `scipy.optimize.brentq` with safe no-arbitrage and intrinsic-value guards.
- **1-Day 99% Delta-Normal & Delta-Gamma VaR (`app/risk_engine.py`)**:
  - Calibrated for **2026 NSE lot sizes** (**NIFTY = 65**, **BANKNIFTY = 30**).
  - Aggregates mark-to-market INR valuation and net portfolio sensitivities (`delta`, `gamma`, `theta_daily_inr`, `vega_1pct_inr`).
  - Computes 252-trading-day scaled linear `delta_normal_var_inr` alongside second-order Taylor `delta_gamma_var_inr` (`delta * dS + 0.5 * gamma * dS^2`) evaluated across both `+expected_shock` and `-expected_shock` to capture short-gamma convexity tail risk.
- **Live `yfinance` Spot/RV + NSE Option Chain ETL & SQL CTE Analytics (`app/data_ingestor.py`, `app/database.py`)**:
  - Pulls live underlying spot prices and 30-day annualized realized volatility (`std(log_returns) * sqrt(252)`) for NIFTY (`^NSEI`) and BANKNIFTY (`^NSEBANK`) via `yfinance`.
  - Scrapes live NSE option chains via `nsepython` (`±800` pts / `50`-pt step for NIFTY; `±1500` pts / `100`-pt step for BANKNIFTY), enriches every strike with BSM IV and Greeks, and falls back seamlessly to a calibrated volatility-skew chain centered around the real `yfinance` spot price off-market or in CI.
  - Raw SQL CTE (`WITH latest_batch AS ...`) computes `total_put_oi`, `total_call_oi`, `pcr_oi` (Put-Call Ratio), `max_call_oi_strike` (resistance), `max_put_oi_strike` (support), and strike-level `strikes_oi` breakdowns.
- **Institutional Dark-Mode React + TypeScript Terminal (`frontend/`)**:
  - **Tab 1 — Option Pricer & Payoff**: Interactive BSM inputs, 6 Greek KPI cards, and split-gradient Recharts `AreaChart` across Spot ± 1,000 points.
  - **Tab 2 — Portfolio & Delta-Gamma VaR**: Multi-leg position book (pre-loaded Short 2-Lot NIFTY ATM Straddle `-130` CE/PE), Net Greeks summary, and Recharts `BarChart` comparing Delta-Normal vs. Delta-Gamma VaR.
  - **Tab 3 — NSE Option Chain & SQL Analytics**: One-click ETL trigger, PCR / Support / Resistance KPIs, and grouped Call vs. Put Open Interest `BarChart`.

---

## System Architecture

```text
+-----------------------------------------------------------------------+
|          Yahoo Finance (^NSEI / ^NSEBANK) + NSE Live (nsepython)      |
|       Fallback: Real Spot + Calibrated Volatility-Skew Chain          |
+-----------------------------------+-----------------------------------+
                                    |
                                    v
+-----------------------------------------------------------------------+
|                   ETL & Quant Enrichment Layer                        |
|    app/data_ingestor.py  <--->  app/quant_math.py (BSM + brentq IV)   |
|    - 30D Realized Volatility & Strike Window Filtering                |
|    - Solve Implied Volatility & compute analytical Delta / Gamma      |
+-----------------------------------+-----------------------------------+
                                    |
                                    v
+-----------------------------------------------------------------------+
|                    SQL Persistence & CTE Analytics                    |
|    app/database.py  (SQLite nse_options.db / PostgreSQL)              |
|    - Table: option_chain_snapshots                                    |
|    - CTE:   WITH latest_batch AS (...) -> PCR, Support & Strikes OI   |
+-----------------------------------+-----------------------------------+
                                    |
                                    v
+-----------------------------------------------------------------------+
|                     FastAPI Service & Risk Engine                     |
|    app/main.py  +  app/risk_engine.py (Port 8000, CORS Enabled)       |
|    - GET  /health               - POST /etl/ingest/{symbol}           |
|    - GET  /market/spot/{symbol} - GET  /analytics/{symbol}            |
|    - POST /pricing/greeks       - POST /risk/portfolio-var            |
+-----------------------------------+-----------------------------------+
                                    |
                                    v
+-----------------------------------------------------------------------+
|           React + TypeScript + Tailwind + Recharts Terminal           |
|    frontend/src/ (Vite Port 5173)                                     |
|    - Option Pricer & Payoff | Portfolio & VaR | Option Chain & PCR    |
+-----------------------------------------------------------------------+
```

---

## Project Structure

```text
nse-options-risk-engine/
├── .github/workflows/ci.yml        # GitHub Actions CI pipeline (Python 3.12 + pytest)
├── app/
│   ├── __init__.py
│   ├── main.py                     # FastAPI lifespan, CORS, Pydantic schemas & routes
│   ├── quant_math.py               # Black-Scholes-Merton pricing, Greeks & Brent IV solver
│   ├── risk_engine.py              # Portfolio Greeks roll-up & Delta-Normal / Delta-Gamma VaR
│   ├── database.py                 # SQLAlchemy ORM & SQL CTE PCR / Strikes-OI analytics
│   └── data_ingestor.py            # yfinance spot/RV + NSE option chain ETL & skew fallback
├── frontend/
│   ├── package.json                # React 19, TypeScript, Tailwind CSS v4, Recharts, Lucide
│   ├── vite.config.ts              # Vite + Tailwind plugin configuration (port 5173)
│   └── src/
│       ├── App.tsx                 # Top institutional navigation header & 3-tab shell
│       ├── api/client.ts           # Typed FastAPI fetch client & INR/OI formatters
│       └── components/
│           ├── OptionPricerTab.tsx # Tab 1: BSM pricer, 6 Greek KPIs & Payoff AreaChart
│           ├── PortfolioVarTab.tsx # Tab 2: Multi-leg straddle book & VaR BarChart
│           └── OptionChainTab.tsx  # Tab 3: SQL ETL trigger, PCR KPIs & Strike OI BarChart
├── tests/
│   ├── test_quant_math.py          # Pricing, Greeks, IV, Straddle VaR & API integration tests
│   ├── test_risk_engine.py         # 2026 NSE lot-size & convexity VaR unit tests
│   └── test_api_and_etl.py         # SQL CTE batch isolation, yfinance & CORS tests
├── Dockerfile                      # Production backend container image (port 8000)
├── requirements.txt                # Python dependencies
├── run.py                          # One-command full-stack launcher (:8000 + :5173)
└── README.md
```

---

## Local Setup & Execution

### 1. Backend Environment Setup (`Python 3.12+`)

**Windows (PowerShell):**
```powershell
Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

**Linux / macOS:**
```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 2. Frontend Setup (`Node.js 20+`)

```bash
cd frontend
npm install
npm run build
cd ..
```

### 3. Run Both FastAPI Backend & React Frontend

**Option A — Single-command full-stack launcher:**
```bash
python run.py
```

**Option B — Separate terminals:**

*Terminal 1 (FastAPI Backend on `http://127.0.0.1:8000`):*
```bash
uvicorn app.main:app --port 8000
```

*Terminal 2 (Vite React Frontend on `http://127.0.0.1:5173`):*
```bash
cd frontend
npm run dev -- --port 5173
```

- **Trading Terminal UI**: `http://127.0.0.1:5173`
- **Interactive Swagger UI**: `http://127.0.0.1:8000/docs`
- **Health Probe**: `http://127.0.0.1:8000/health`

### 4. Run Automated Tests

```bash
pytest -v
```

### 5. Docker Build & Run (Backend API)

```bash
docker build -t nse-options-risk-engine .
docker run -p 8000:8000 nse-options-risk-engine
```

---

## Sample API Requests

### 1. Single-Option BSM Pricing & Greeks (`POST /pricing/greeks`)

```json
{
  "spot": 24200.0,
  "strike": 24200.0,
  "days_to_expiry": 7,
  "volatility": 0.145,
  "risk_free_rate": 0.068,
  "option_type": "CE"
}
```

### 2. Portfolio Greeks & 1-Day 99% Delta-Gamma VaR (`POST /risk/portfolio-var`)

Short 2-lot ATM NIFTY straddle (`quantity = -130` CE and `-130` PE):

```json
{
  "spot": 24200.0,
  "risk_free_rate": 0.068,
  "annual_vol": 0.145,
  "confidence_level": 0.99,
  "positions": [
    {
      "strike": 24200.0,
      "days_to_expiry": 7,
      "option_type": "CE",
      "quantity": -130,
      "iv": 0.145
    },
    {
      "strike": 24200.0,
      "days_to_expiry": 7,
      "option_type": "PE",
      "quantity": -130,
      "iv": 0.145
    }
  ]
}
```

### 3. Live Market Context, Option Chain ETL & SQL CTE Analytics

```bash
# Fetch live yfinance spot & 30-day annualized realized volatility
curl "http://127.0.0.1:8000/market/spot/NIFTY"

# Ingest latest NIFTY option chain into SQLite
curl -X POST "http://127.0.0.1:8000/etl/ingest/NIFTY?days_to_expiry=7"

# Query SQL CTE PCR, Support, Resistance, and per-strike OI breakdown
curl "http://127.0.0.1:8000/analytics/NIFTY"
```
