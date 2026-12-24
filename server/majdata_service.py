from __future__ import annotations

import hashlib
import json
import logging
import mimetypes
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

logger = logging.getLogger("naiwa.majdata")

MAJDATA_API_BASE = "https://majdata.net/api3/api/maichart"
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

CHART_ID_RE = re.compile(r"^[0-9a-fA-F-]{8,64}$")
ALLOWED_SORTS = {"", "timep", "likep", "commp", "playp", "scorep", "topp"}

MAX_CHART_BYTES = 10 * 1024 * 1024
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_TRACK_BYTES = 80 * 1024 * 1024

LIST_CACHE_TTL_SEC = 30.0
SUMMARY_CACHE_TTL_SEC = 120.0
LIST_CACHE_MAX_ENTRIES = 128

EXT_BY_CONTENT_TYPE: dict[str, str] = {
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/ogg": ".ogg",
    "application/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/flac": ".flac",
    "audio/x-flac": ".flac",
    "audio/mp4": ".m4a",
    "audio/aac": ".aac",
    "audio/webm": ".webm",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
}


class MajdataUpstreamError(RuntimeError):
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def validate_chart_id(chart_id: str) -> str:
    cleaned = chart_id.strip()
    if not CHART_ID_RE.match(cleaned):
        raise MajdataUpstreamError(400, "Invalid Majdata.Net chart ID")
    return cleaned


def _normalize_media_type(content_type: str | None, fallback: str) -> str:
    if not content_type:
        return fallback
    return content_type.split(";", 1)[0].strip().lower() or fallback


def _pick_extension(content_type: str, final_url: str, fallback: str) -> str:
    if content_type in EXT_BY_CONTENT_TYPE:
        return EXT_BY_CONTENT_TYPE[content_type]
    parsed_path = urllib.parse.urlparse(final_url).path
    suffix = Path(parsed_path).suffix.lower()
    if suffix and len(suffix) <= 6 and suffix[1:].isalnum():
        return suffix
    guessed = mimetypes.guess_extension(content_type)
    if guessed:
        return guessed
    return fallback


class MajdataService:
    """Proxy and disk-cache service for Majdata.Net public charts."""

    def __init__(self, cache_path: Path, timeout_sec: float = 20.0) -> None:
        self.cache_dir = cache_path / "majdata"
        self.timeout_sec = timeout_sec
        self._mem_lock = threading.Lock()
        self._list_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}
        self._summary_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._resource_locks_guard = threading.Lock()
        self._resource_locks: dict[str, threading.Lock] = {}

    def _get_lock(self, key: str) -> threading.Lock:
        with self._resource_locks_guard:
            lock = self._resource_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._resource_locks[key] = lock
            return lock

    def _fetch_bytes(
        self,
        url: str,
        *,
        max_bytes: int,
        timeout_sec: float | None = None,
    ) -> tuple[bytes, str, str, str]:
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": DEFAULT_USER_AGENT,
                "Accept": "*/*",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout_sec or self.timeout_sec) as resp:
                content_type = resp.headers.get("Content-Type", "")
                upstream_hash = resp.headers.get("hash", "")
                final_url = resp.geturl()
                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise MajdataUpstreamError(
                            502, f"Upstream file exceeds size limit ({max_bytes} bytes)"
                        )
                    chunks.append(chunk)
                return b"".join(chunks), content_type, final_url, upstream_hash
        except urllib.error.HTTPError as exc:
            status = exc.code
            if status == 404:
                raise MajdataUpstreamError(404, "Majdata.Net resource not found") from exc
            raise MajdataUpstreamError(
                502, f"Majdata.Net upstream HTTP {status}"
            ) from exc
        except MajdataUpstreamError:
            raise
        except Exception as exc:
            raise MajdataUpstreamError(502, f"Majdata.Net request failed: {exc}") from exc

    def _fetch_json(self, url: str) -> Any:
        data, _, _, _ = self._fetch_bytes(url, max_bytes=4 * 1024 * 1024)
        try:
            return json.loads(data.decode("utf-8", errors="replace"))
        except Exception as exc:
            raise MajdataUpstreamError(502, f"Invalid JSON from Majdata.Net: {exc}") from exc

    def list_charts(
        self,
        *,
        search: str = "",
        sort: str = "timep",
        page: int = 0,
        ranking: bool = False,
    ) -> list[dict[str, Any]]:
        clean_sort = sort if sort in ALLOWED_SORTS else "timep"
        clean_page = max(0, min(page, 200))
        clean_search = search.strip()

        if ranking and not clean_search:
            qs = urllib.parse.urlencode({"isRanking": "true", "sort": clean_sort or "scorep"})
        else:
            qs = urllib.parse.urlencode(
                {"sort": clean_sort, "page": str(clean_page), "search": clean_search}
            )
        url = f"{MAJDATA_API_BASE}/list?{qs}"

        now = time.monotonic()
        with self._mem_lock:
            cached = self._list_cache.get(url)
            if cached and now - cached[0] < LIST_CACHE_TTL_SEC:
                return cached[1]

        payload = self._fetch_json(url)
        if not isinstance(payload, list):
            raise MajdataUpstreamError(502, "Unexpected list response from Majdata.Net")

        with self._mem_lock:
            if len(self._list_cache) >= LIST_CACHE_MAX_ENTRIES:
                self._list_cache.clear()
            self._list_cache[url] = (now, payload)
        return payload

    def get_summary(self, chart_id: str) -> dict[str, Any]:
        cid = validate_chart_id(chart_id)
        now = time.monotonic()
        with self._mem_lock:
            cached = self._summary_cache.get(cid)
            if cached and now - cached[0] < SUMMARY_CACHE_TTL_SEC:
                return cached[1]

        url = f"{MAJDATA_API_BASE}/{urllib.parse.quote(cid)}/summary"
        payload = self._fetch_json(url)
        if not isinstance(payload, dict) or not payload.get("id"):
            raise MajdataUpstreamError(404, "Majdata.Net chart not found")

        with self._mem_lock:
            if len(self._summary_cache) >= LIST_CACHE_MAX_ENTRIES:
                self._summary_cache.clear()
            self._summary_cache[cid] = (now, payload)
        return payload

    def _chart_cache_dir(self, chart_id: str) -> Path:
        return self.cache_dir / chart_id

    def _read_meta(self, chart_dir: Path) -> dict[str, Any]:
        meta_path = chart_dir / "meta.json"
        if not meta_path.is_file():
            return {}
        try:
            return json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def _write_meta(self, chart_dir: Path, updates: dict[str, Any]) -> None:
        chart_dir.mkdir(parents=True, exist_ok=True)
        meta = self._read_meta(chart_dir)
        meta.update(updates)
        tmp = chart_dir / f"meta.json.tmp.{threading.get_ident()}"
        tmp.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        tmp.replace(chart_dir / "meta.json")

    def _cache_version_tag(self, version_hint: str) -> str:
        cleaned = version_hint.strip()
        if not cleaned:
            return ""
        return hashlib.sha1(cleaned.encode("utf-8")).hexdigest()[:16]

    def get_chart_text(self, chart_id: str, *, version_hint: str = "") -> str:
        cid = validate_chart_id(chart_id)
        ver = self._cache_version_tag(version_hint)
        chart_dir = self._chart_cache_dir(cid)
        target = chart_dir / "maidata.txt"

        with self._get_lock(f"{cid}:chart"):
            meta = self._read_meta(chart_dir)
            if target.is_file() and (not ver or meta.get("chart_ver") == ver):
                return target.read_text(encoding="utf-8-sig", errors="replace")

            url = f"{MAJDATA_API_BASE}/{urllib.parse.quote(cid)}/chart"
            raw, _, _, upstream_hash = self._fetch_bytes(url, max_bytes=MAX_CHART_BYTES)
            text = raw.decode("utf-8-sig", errors="replace")
            chart_dir.mkdir(parents=True, exist_ok=True)
            tmp = chart_dir / f"maidata.txt.tmp.{threading.get_ident()}"
            tmp.write_text(text, encoding="utf-8")
            tmp.replace(target)
            self._write_meta(
                chart_dir,
                {
                    "chart_ver": ver or meta.get("chart_ver", ""),
                    "chart_hash": upstream_hash,
                    "updated_at": int(time.time()),
                },
            )
            return text

    def ensure_binary_asset(
        self,
        chart_id: str,
        *,
        kind: str,
        endpoint_suffix: str,
        max_bytes: int,
        fallback_media_type: str,
        fallback_ext: str,
        version_hint: str = "",
        timeout_sec: float = 35.0,
    ) -> tuple[Path, str]:
        cid = validate_chart_id(chart_id)
        ver = self._cache_version_tag(version_hint)
        chart_dir = self._chart_cache_dir(cid)
        file_key = f"{kind}_file"
        mime_key = f"{kind}_mime"
        ver_key = f"{kind}_ver"

        with self._get_lock(f"{cid}:{kind}"):
            meta = self._read_meta(chart_dir)
            cached_name = meta.get(file_key)
            if cached_name and (not ver or meta.get(ver_key) == ver):
                cached_path = chart_dir / cached_name
                if cached_path.is_file() and cached_path.stat().st_size > 0:
                    return cached_path, str(meta.get(mime_key) or fallback_media_type)

            url = f"{MAJDATA_API_BASE}/{urllib.parse.quote(cid)}/{endpoint_suffix}"
            raw, content_type, final_url, upstream_hash = self._fetch_bytes(
                url,
                max_bytes=max_bytes,
                timeout_sec=timeout_sec,
            )
            media_type = _normalize_media_type(content_type, fallback_media_type)
            ext = _pick_extension(media_type, final_url, fallback_ext)
            file_name = f"{kind}{ext}"
            target = chart_dir / file_name

            chart_dir.mkdir(parents=True, exist_ok=True)
            tmp = chart_dir / f"{file_name}.tmp.{threading.get_ident()}"
            tmp.write_bytes(raw)
            tmp.replace(target)

            if cached_name and cached_name != file_name:
                old_path = chart_dir / cached_name
                if old_path.is_file():
                    try:
                        old_path.unlink()
                    except OSError:
                        pass

            self._write_meta(
                chart_dir,
                {
                    file_key: file_name,
                    mime_key: media_type,
                    ver_key: ver or meta.get(ver_key, ""),
                    f"{kind}_hash": upstream_hash,
                    "updated_at": int(time.time()),
                },
            )
            return target, media_type

    def ensure_track(self, chart_id: str, *, version_hint: str = "") -> tuple[Path, str]:
        return self.ensure_binary_asset(
            chart_id,
            kind="track",
            endpoint_suffix="track",
            max_bytes=MAX_TRACK_BYTES,
            fallback_media_type="audio/mpeg",
            fallback_ext=".mp3",
            version_hint=version_hint,
            timeout_sec=45.0,
        )

    def ensure_image(
        self,
        chart_id: str,
        *,
        full: bool = False,
        version_hint: str = "",
    ) -> tuple[Path, str]:
        return self.ensure_binary_asset(
            chart_id,
            kind="image_full" if full else "image_thumb",
            endpoint_suffix="image?fullImage=true" if full else "image",
            max_bytes=MAX_IMAGE_BYTES,
            fallback_media_type="image/jpeg",
            fallback_ext=".jpg",
            version_hint=version_hint,
            timeout_sec=25.0,
        )
