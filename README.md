# NSE Options Risk Engine

Production-grade quantitative options pricing, portfolio Value-at-Risk (VaR), and market-structure analytics backend built with **FastAPI**, **SciPy**, and **SQLAlchemy** for National Stock Exchange of India (NSE) equity index derivatives.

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
- **Resilient NSE Option Chain ETL & SQL CTE Analytics (`app/data_ingestor.py`, `app/database.py`)**:
  - Scrapes live NSE option chains (`±800` points around spot) via `nsepython`, enriches each strike with Black-Scholes IV and Greeks, and persists timestamped batches into SQL (`SQLite` by default or `PostgreSQL` via `DATABASE_URL`).
  - Automatic offline/CI fallback generates a calibrated downside volatility-skew option chain centered at `24200.0` whenever NSE rate-limits or blocks automated traffic.
  - Raw SQL CTE (`WITH latest_batch AS ...`) computes `total_put_oi`, `total_call_oi`, `pcr_oi` (Put-Call Ratio), `max_call_oi_strike` (resistance), and `max_put_oi_strike` (support).

---

## System Architecture

```text
+-------------------------------------------------------------------+
|                   NSE Live API (nsepython)                        |
|        Fallback: Calibrated Volatility-Skew Generator (24200)     |
+---------------------------------+---------------------------------+
                                  |
                                  v
+-------------------------------------------------------------------+
|                 ETL & Quant Enrichment Layer                      |
|  app/data_ingestor.py  <--->  app/quant_math.py (BSM + brentq IV) |
|  - Filter strikes within +/- 800 pts of Spot                      |
|  - Solve Implied Volatility & compute analytical Delta / Gamma    |
+---------------------------------+---------------------------------+
                                  |
                                  v
+-------------------------------------------------------------------+
|                  SQL Persistence & CTE Analytics                  |
|  app/database.py  (SQLite nse_options.db / PostgreSQL)            |
|  - Table: option_chain_snapshots                                  |
|  - CTE:   WITH latest_batch AS (...) -> PCR, Support & Resistance |
+---------------------------------+---------------------------------+
                                  |
                                  v
+-------------------------------------------------------------------+
|                   FastAPI Service & Risk Engine                   |
|  app/main.py  +  app/risk_engine.py (NIFTY=65, BANKNIFTY=30)      |
|  - GET  /health               - POST /etl/ingest/{symbol}         |
|  - POST /pricing/greeks       - GET  /analytics/{symbol}          |
|  - POST /risk/portfolio-var                                       |
+-------------------------------------------------------------------+
```

---

## Project Structure

```text
nse-options-risk-engine/
├── .github/workflows/ci.yml   # GitHub Actions CI pipeline (Python 3.12 + pytest)
├── app/
│   ├── __init__.py
│   ├── main.py                # FastAPI lifespan, Pydantic schemas & HTTP routes
│   ├── quant_math.py          # Black-Scholes-Merton pricing, Greeks & Brent IV solver
│   ├── risk_engine.py         # Portfolio Greeks roll-up & Delta-Normal / Delta-Gamma VaR
│   ├── database.py            # SQLAlchemy ORM & SQL CTE PCR / Max-OI analytics
│   └── data_ingestor.py       # NSE option chain ETL with calibrated skew fallback
├── tests/
│   ├── __init__.py
│   ├── test_quant_math.py     # Pricing, Greeks, IV, Straddle VaR & API integration tests
│   ├── test_risk_engine.py    # 2026 NSE lot-size & convexity VaR unit tests
│   └── test_api_and_etl.py    # SQL CTE batch isolation & ETL fallback/live tests
├── Dockerfile                 # Production container image (port 8000)
├── requirements.txt           # Python dependencies
└── README.md
```

---

## Local Setup & Execution

### 1. Create Virtual Environment & Install Dependencies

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

### 2. Run Test Suite

```bash
pytest -v
```

### 3. Start FastAPI Server

```bash
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

- Interactive Swagger UI: `http://localhost:8000/docs`
- Health Probe: `http://localhost:8000/health`

### 4. Docker Build & Run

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

Short 1-lot ATM NIFTY straddle (`quantity = -65` CE and `-65` PE):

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
      "quantity": -65,
      "iv": 0.145
    },
    {
      "strike": 24200.0,
      "days_to_expiry": 7,
      "option_type": "PE",
      "quantity": -65,
      "iv": 0.150
    }
  ]
}
```

### 3. Option Chain ETL & PCR / Max-OI Analytics

```bash
# Ingest latest NIFTY option chain (auto-falls back to calibrated skew chain offline)
curl -X POST "http://localhost:8000/etl/ingest/NIFTY?days_to_expiry=7"

# Query SQL CTE Put-Call Ratio, Support (Max Put OI), and Resistance (Max Call OI)
curl "http://localhost:8000/analytics/NIFTY"
```
