"""ShotFilm desktop backend entrypoint.

Electron owns this process and passes all mutable paths through environment
variables. Keeping this wrapper separate from app.main avoids importing settings
before the desktop data directory and SQLite URL are set.
"""

from __future__ import annotations

import multiprocessing
import os
import secrets
import sys
from pathlib import Path


def _prepare_desktop_environment() -> None:
    data_dir = Path(
        os.environ.get("SHOTFILM_DATA_DIR")
        or Path(os.environ.get("LOCALAPPDATA", Path.home())) / "ShotFilm"
    ).resolve()
    static_dir = data_dir / "static"
    static_dir.mkdir(parents=True, exist_ok=True)

    os.environ["DESKTOP_MODE"] = "true"
    os.environ.setdefault("DEBUG", "false")
    os.environ.setdefault("DESKTOP_ADMIN_EMAIL", "admin")
    os.environ.setdefault("STATIC_DIR", str(static_dir))
    os.environ.setdefault(
        "DATABASE_URL",
        f"sqlite+aiosqlite:///{(data_dir / 'shotfilm.db').as_posix()}",
    )
    os.environ.setdefault("SERVE_FRONTEND", "false")
    os.environ.setdefault("SERVE_ADMIN", "false")
    os.environ.setdefault("TASK_RUNTIME_MAX_CONCURRENCY", "2")
    os.environ.setdefault("TASK_USER_MAX_CONCURRENCY", "2")
    os.environ.setdefault("TASK_POLL_MAX_CONCURRENCY", "4")
    if not os.environ.get("CODEX_IMAGE_BIN") and os.environ.get("LOCALAPPDATA"):
        from app.config import installed_codex_binary

        binary = installed_codex_binary(Path(os.environ["LOCALAPPDATA"]) / "OpenAI" / "Codex" / "bin")
        if binary:
            os.environ["CODEX_IMAGE_BIN"] = str(binary)
    if not os.environ.get("CODEX_IMAGE_BIN"):
        bundled = Path(os.environ.get("SHOTFILM_BUNDLED_CODEX", ""))
        if bundled.is_absolute() and bundled.is_file():
            os.environ["CODEX_IMAGE_BIN"] = str(bundled)
    os.environ.setdefault("CODEX_TEXT_MODEL", "gpt-6.3-astra")
    if os.environ["CODEX_TEXT_MODEL"] == "gpt-6.3-astra":
        os.environ.setdefault("CODEX_TEXT_REASONING_EFFORT", "low")
        os.environ.setdefault("CODEX_TEXT_SERVICE_TIER", "fast")
    # 本机桥接独立鉴权，不读取或打包 Codex 账号凭据。
    os.environ["CODEX_IMAGE_TOKEN"] = secrets.token_urlsafe(32)


def main() -> None:
    multiprocessing.freeze_support()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    if "--mcp" in sys.argv[1:]:
        from app.mcp_server import main as mcp_main

        raise SystemExit(mcp_main(sys.argv[2:]))

    _prepare_desktop_environment()

    import uvicorn

    from app.main import app

    uvicorn.run(
        app,
        host="127.0.0.1",
        port=int(os.environ.get("PORT", "18765")),
        access_log=False,
    )


if __name__ == "__main__":
    main()
