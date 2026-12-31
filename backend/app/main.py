"""FastAPI service shared by source and packaged desktop launches."""

from __future__ import annotations

import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app import __version__, voice
from app.api.routes import router as api_router
from app.sources import manager as source_manager
from app.sources.poses import manager as pose_manager

log = logging.getLogger("calib")


@asynccontextmanager
async def _lifespan(_app: FastAPI) -> AsyncIterator[None]:
    try:
        yield
    finally:
        voice.stop_mobile_server()
        pose_manager.shutdown_all()
        source_manager.shutdown_all()


def create_app() -> FastAPI:
    app = FastAPI(
        title="Calibration Workbench Backend",
        version=__version__,
        lifespan=_lifespan,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["null", "http://127.0.0.1:5173", "http://localhost:5173"],
        allow_methods=["GET", "POST"],
        allow_headers=["Content-Type"],
    )
    app.include_router(api_router)
    return app


app = create_app()


def main() -> None:
    host = os.environ.get("CALIB_HOST", "127.0.0.1")
    port = int(os.environ.get("CALIB_PORT", "8765"))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    log.info("calibration backend starting on %s:%d", host, port)
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
