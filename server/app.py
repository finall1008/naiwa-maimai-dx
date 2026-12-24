from __future__ import annotations

import gzip
import json
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles

from .hdd_service import MaimaiHddService
from .majdata_service import MajdataService, MajdataUpstreamError

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("naiwa.app")

HDD_PATH = Path(os.environ.get("HDD_PATH", "/hdd"))
CACHE_PATH = Path(os.environ.get("CACHE_PATH", "/cache"))
STATIC_DIR = Path(os.environ.get("STATIC_DIR", "/app/dist"))
ASSET_OVERRIDE_DIR = Path(
    os.environ.get("ASSET_OVERRIDE_DIR", str(CACHE_PATH / "custom_assets"))
)
VGMSTREAM_BIN = os.environ.get("VGMSTREAM_BIN", "vgmstream-cli")
FFMPEG_BIN = os.environ.get("FFMPEG_BIN", "ffmpeg")
SEVENZIP_BIN = os.environ.get("SEVENZIP_BIN", "7z")
FSDECRYPT_BIN = os.environ.get("FSDECRYPT_BIN", "fsdecrypt")
MAIMAI_HCA_KEY = os.environ.get("MAIMAI_HCA_KEY", "")

hdd = MaimaiHddService(
    hdd_path=HDD_PATH,
    cache_path=CACHE_PATH,
    vgmstream_bin=VGMSTREAM_BIN,
    ffmpeg_bin=FFMPEG_BIN,
    sevenzip_bin=SEVENZIP_BIN,
    fsdecrypt_bin=FSDECRYPT_BIN,
    hca_key=MAIMAI_HCA_KEY,
)
majdata = MajdataService(cache_path=CACHE_PATH)

_catalog_gz_cache: tuple[int, bytes] | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    hdd.start()
    yield


app = FastAPI(title="Naiwa Maimai DX Server", lifespan=lifespan)


@app.get("/api/health")
def api_health() -> dict:
    return {"ok": True, "hdd": hdd.get_status()}


@app.get("/api/hdd/status")
def api_hdd_status() -> JSONResponse:
    return JSONResponse(hdd.get_status(), headers={"Cache-Control": "no-store"})


@app.get("/api/catalog")
def api_catalog(request: Request) -> Response:
    global _catalog_gz_cache
    payload = hdd.get_catalog_payload()
    cache_hdr = "public, max-age=30" if payload.get("mode") == "hdd" else "no-store"
    accept_enc = request.headers.get("accept-encoding", "")
    if payload.get("mode") == "hdd" and "gzip" in accept_enc.lower():
        payload_id = id(payload)
        if _catalog_gz_cache is None or _catalog_gz_cache[0] != payload_id:
            raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            _catalog_gz_cache = (payload_id, gzip.compress(raw, compresslevel=6))
        return Response(
            content=_catalog_gz_cache[1],
            media_type="application/json; charset=utf-8",
            headers={
                "Content-Encoding": "gzip",
                "Vary": "Accept-Encoding",
                "Cache-Control": cache_hdr,
            },
        )
    return JSONResponse(payload, headers={"Cache-Control": cache_hdr})


@app.get("/api/songs/{music_id}/chart/{slot}")
def api_song_chart(music_id: int, slot: int) -> PlainTextResponse:
    ma2_path = hdd.get_chart_path(music_id, slot)
    if ma2_path is None or not ma2_path.is_file():
        raise HTTPException(status_code=404, detail="Chart not found")
    content = ma2_path.read_text(encoding="utf-8-sig", errors="replace")
    return PlainTextResponse(
        content,
        media_type="text/plain; charset=utf-8",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.get("/api/songs/{music_id}/audio")
def api_song_audio(music_id: int) -> FileResponse:
    try:
        mp3_path = hdd.ensure_audio_mp3(music_id)
    except Exception as exc:
        logger.exception("Audio decode failed for music_id=%d", music_id)
        raise HTTPException(status_code=500, detail=f"Audio decode error: {exc}") from exc
    if mp3_path is None:
        raise HTTPException(status_code=404, detail="Audio not found")
    return FileResponse(
        mp3_path,
        media_type="audio/mpeg",
        headers={"Cache-Control": "public, max-age=604800"},
    )


@app.get("/api/songs/{music_id}/jacket")
def api_song_jacket(music_id: int) -> FileResponse:
    try:
        webp_path = hdd.ensure_jacket_webp(music_id)
    except Exception as exc:
        logger.exception("Jacket decode failed for music_id=%d", music_id)
        raise HTTPException(status_code=500, detail=f"Jacket decode error: {exc}") from exc
    if webp_path is None:
        raise HTTPException(status_code=404, detail="Jacket not found")
    return FileResponse(
        webp_path,
        media_type="image/webp",
        headers={"Cache-Control": "public, max-age=604800"},
    )


@app.get("/api/majdata/list")
def api_majdata_list(
    search: str = "",
    sort: str = "timep",
    page: int = 0,
    ranking: int = 0,
) -> JSONResponse:
    try:
        items = majdata.list_charts(
            search=search,
            sort=sort,
            page=page,
            ranking=bool(ranking),
        )
    except MajdataUpstreamError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return JSONResponse(items, headers={"Cache-Control": "public, max-age=30"})


@app.get("/api/majdata/charts/{chart_id}/summary")
def api_majdata_summary(chart_id: str) -> JSONResponse:
    try:
        data = majdata.get_summary(chart_id)
    except MajdataUpstreamError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return JSONResponse(data, headers={"Cache-Control": "public, max-age=60"})


@app.get("/api/majdata/charts/{chart_id}/chart")
def api_majdata_chart(chart_id: str, v: str = "") -> PlainTextResponse:
    try:
        content = majdata.get_chart_text(chart_id, version_hint=v)
    except MajdataUpstreamError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return PlainTextResponse(
        content,
        media_type="text/plain; charset=utf-8",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@app.get("/api/majdata/charts/{chart_id}/track")
def api_majdata_track(chart_id: str, v: str = "") -> FileResponse:
    try:
        track_path, media_type = majdata.ensure_track(chart_id, version_hint=v)
    except MajdataUpstreamError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return FileResponse(
        track_path,
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=604800"},
    )


@app.get("/api/majdata/charts/{chart_id}/image")
def api_majdata_image(chart_id: str, full: int = 0, v: str = "") -> FileResponse:
    try:
        img_path, media_type = majdata.ensure_image(
            chart_id,
            full=bool(full),
            version_hint=v,
        )
    except MajdataUpstreamError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return FileResponse(
        img_path,
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=604800"},
    )


def _resolve_safe_file(base_dir: Path, filename: str) -> Path | None:
    if not filename or "/" in filename or "\\" in filename or filename in (".", ".."):
        return None
    try:
        base_resolved = base_dir.resolve()
        candidate = (base_dir / filename).resolve()
        candidate.relative_to(base_resolved)
    except Exception:
        return None
    return candidate if candidate.is_file() else None


@app.get("/assets/{category}/{filename}")
def serve_customizable_asset(category: str, filename: str) -> FileResponse:
    if category in ("sfx", "skins"):
        override_file = _resolve_safe_file(ASSET_OVERRIDE_DIR / category, filename)
        if override_file is not None:
            return FileResponse(
                override_file,
                headers={"Cache-Control": "public, max-age=3600"},
            )
    static_file = _resolve_safe_file(STATIC_DIR / "assets" / category, filename)
    if static_file is not None:
        return FileResponse(
            static_file,
            headers={"Cache-Control": "public, max-age=86400"},
        )
    raise HTTPException(status_code=404, detail="Asset not found")


# Mount built frontend assets if present
if (STATIC_DIR / "assets").is_dir():
    app.mount(
        "/assets",
        StaticFiles(directory=str(STATIC_DIR / "assets")),
        name="assets",
    )


@app.get("/")
@app.get("/index.html")
def serve_index() -> FileResponse:
    idx = STATIC_DIR / "index.html"
    if not idx.is_file():
        raise HTTPException(status_code=404, detail="Frontend build not found")
    return FileResponse(
        idx,
        media_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-cache"},
    )
