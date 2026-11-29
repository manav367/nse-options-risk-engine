"""One-command launcher for both FastAPI Risk Engine (:8000) and React Trading Terminal (:5173)."""

from __future__ import annotations

import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FRONTEND_DIR = ROOT / "frontend"
NODE_USER_DIR = Path(r"C:\Users\qccs\AppData\Local\Programs\nodejs")


def _port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.3)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _build_env() -> dict[str, str]:
    env = os.environ.copy()
    if NODE_USER_DIR.exists():
        env["PATH"] = f"{NODE_USER_DIR};{env.get('PATH', '')}"
    return env


def main() -> None:
    env = _build_env()
    venv_python = ROOT / ".venv" / "Scripts" / "python.exe"
    python_exe = str(venv_python) if venv_python.exists() else sys.executable
    procs: list[subprocess.Popen[bytes]] = []

    if _port_in_use(8000):
        print("FastAPI backend already running on http://127.0.0.1:8000")
    else:
        print("Starting FastAPI Risk Engine on http://127.0.0.1:8000 ...")
        procs.append(
            subprocess.Popen(
                [python_exe, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8000"],
                cwd=str(ROOT),
                env=env,
            )
        )
        time.sleep(1.2)

    if _port_in_use(5173):
        print("Vite frontend already running on http://127.0.0.1:5173")
    else:
        npm_cmd = shutil.which("npm.cmd", path=env.get("PATH")) or shutil.which("npm", path=env.get("PATH"))
        if not npm_cmd:
            raise RuntimeError("Could not locate 'npm'. Ensure Node.js is installed.")
        print("Starting React Trading Terminal on http://127.0.0.1:5173 ...")
        procs.append(
            subprocess.Popen(
                [npm_cmd, "run", "dev"],
                cwd=str(FRONTEND_DIR),
                env=env,
            )
        )

    print("\nTrading Terminal Live -> http://127.0.0.1:5173")
    print("Swagger API Docs      -> http://127.0.0.1:8000/docs")
    if not procs:
        print("Both servers are already active.")
        return

    print("Press Ctrl+C to stop.\n")
    try:
        while all(p.poll() is None for p in procs):
            time.sleep(0.5)
    except KeyboardInterrupt:
        print("\nShutting down servers...")
    finally:
        for proc in procs:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()


if __name__ == "__main__":
    main()
