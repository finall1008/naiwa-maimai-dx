from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

logger = logging.getLogger("naiwa.hdd")

DIFF_NAMES = ["BASIC", "ADVANCED", "EXPERT", "MASTER", "Re:MASTER"]
SLOT_SUFFIX = {0: "bas", 1: "adv", 2: "exp", 3: "mas", 4: "rem"}

FALLBACK_VERSIONS: dict[int, str] = {
    0: "maimai",
    1: "maimai PLUS",
    2: "GreeN",
    3: "GreeN PLUS",
    4: "ORANGE",
    5: "ORANGE PLUS",
    6: "PiNK",
    7: "PiNK PLUS",
    8: "MURASAKi",
    9: "MURASAKi PLUS",
    10: "MiLK",
    11: "MiLK PLUS",
    12: "FiNALE",
    13: "maimai DX",
    14: "maimai DX PLUS",
    15: "Splash",
    16: "Splash PLUS",
    17: "UNiVERSE",
    18: "UNiVERSE PLUS",
    19: "FESTiVAL",
    20: "FESTiVAL PLUS",
    21: "BUDDiES",
    22: "BUDDiES PLUS",
    23: "PRiSM",
    24: "PRiSM PLUS",
    25: "CiRCLE",
}

PACK_RE = re.compile(r"^A(\d+)", re.IGNORECASE)
MUSIC_FILE_RE = re.compile(r"^music(\d+)\.(awb|acb)$", re.IGNORECASE)
JACKET_FILE_RE = re.compile(r"^ui_jacket_(\d+)\.ab$", re.IGNORECASE)


def _layer_sort_key(path: Path) -> tuple[int, int, str]:
    parts = path.parts
    is_option = 1 if any(p.lower() == "option" for p in parts) else 0
    pack_num = -1
    for p in parts:
        m = PACK_RE.match(p)
        if m:
            pack_num = int(m.group(1))
            if pack_num > 0:
                is_option = 1
    return (is_option, pack_num, str(path).lower())


def _safe_int(text: str | None, default: int = 0) -> int:
    if not text:
        return default
    try:
        return int(text.strip())
    except ValueError:
        return default


def _safe_float(text: str | None, default: float = 0.0) -> float:
    if not text:
        return default
    try:
        return float(text.strip())
    except ValueError:
        return default


def _format_level(level: int, decimal: int) -> str:
    if level <= 0:
        return "?"
    if level >= 7 and decimal >= 6:
        return f"{level}+"
    return str(level)


@dataclass
class ChartRecord:
    key: str
    slot: int
    difficulty: str
    constant: str
    constant_num: float
    level: str
    designer: str
    max_notes: int
    ma2_path: Path

    def to_api(self, music_id: int) -> dict[str, Any]:
        return {
            "key": self.key,
            "slot": self.slot,
            "difficulty": self.difficulty,
            "constant": self.constant,
            "constantNum": self.constant_num,
            "level": self.level,
            "designer": self.designer,
            "maxNotes": self.max_notes,
            "chartUrl": f"/api/songs/{music_id}/chart/{self.slot}",
        }


@dataclass
class SongRecord:
    music_id: int
    cue_id: int
    title: str
    sort_name: str
    artist: str
    genre: str
    version_id: int
    version: str
    bpm: float
    chart_type: str  # DX | STD | UTAGE
    charts: dict[int, ChartRecord] = field(default_factory=dict)

    def to_api(self) -> dict[str, Any]:
        return {
            "musicId": self.music_id,
            "cueId": self.cue_id,
            "title": self.title,
            "sortName": self.sort_name,
            "artist": self.artist,
            "genre": self.genre,
            "versionId": self.version_id,
            "version": self.version,
            "bpm": self.bpm,
            "chartType": self.chart_type,
            "audioUrl": f"/api/songs/{self.music_id}/audio",
            "jacketUrl": f"/api/songs/{self.music_id}/jacket",
            "charts": [
                self.charts[slot].to_api(self.music_id)
                for slot in sorted(self.charts.keys())
            ],
        }


class MaimaiHddService:
    """
    Read-only maimai DX HDD adapter with automatic archive extraction (for mounted
    .7z/.zip download folders) and on-demand cached audio/jacket decoding.
    """

    def __init__(
        self,
        hdd_path: Path,
        cache_path: Path,
        vgmstream_bin: str = "vgmstream-cli",
        ffmpeg_bin: str = "ffmpeg",
        sevenzip_bin: str = "7z",
        fsdecrypt_bin: str = "fsdecrypt",
        hca_key: str = "",
    ) -> None:
        self.hdd_path = hdd_path
        self.cache_path = cache_path
        self.vgmstream_bin = vgmstream_bin
        self.ffmpeg_bin = ffmpeg_bin
        self.sevenzip_bin = sevenzip_bin
        self.fsdecrypt_bin = fsdecrypt_bin
        self.hca_key = hca_key.strip()

        self.extracted_root = cache_path / "hdd_extracted"
        self.audio_cache_dir = cache_path / "audio"
        self.jacket_cache_dir = cache_path / "jackets"
        self.manifest_path = self.extracted_root / ".manifest.json"

        self.cache_path.mkdir(parents=True, exist_ok=True)
        self.audio_cache_dir.mkdir(parents=True, exist_ok=True)
        self.jacket_cache_dir.mkdir(parents=True, exist_ok=True)

        self._state_lock = threading.RLock()
        self._audio_locks: dict[int, threading.Lock] = {}
        self._jacket_locks: dict[int, threading.Lock] = {}
        self._locks_guard = threading.Lock()

        self.status: str = "builtin"  # builtin | extracting | indexing | ready | error
        self.message: str = "未检测到 HDD 挂载目录，可使用 Majdata.Net 在线选谱或本地导入"
        self.last_error: str | None = None
        self.scan_root: Path | None = None

        self.songs_by_id: dict[int, SongRecord] = {}
        self.sound_by_cue: dict[int, dict[str, Path]] = {}  # cue_id -> {'awb': ..., 'acb': ...}
        self.jacket_by_id: dict[int, Path] = {}
        self.missing_audio_count: int = 0
        self.catalog_payload_cache: dict[str, Any] | None = None

        self._worker_thread: threading.Thread | None = None

    def start(self) -> None:
        if not self.hdd_path.exists() or not self.hdd_path.is_dir():
            self.status = "builtin"
            self.message = f"未挂载 HDD 目录（{self.hdd_path}），可使用 Majdata.Net 在线选谱或本地导入"
            logger.info(self.message)
            return

        # Quick check: does /hdd already have unpacked Music.xml files?
        if self._has_direct_music_xml(self.hdd_path):
            self.status = "indexing"
            self.message = "检测到已解压 HDD 目录，正在扫描全曲库索引..."
            self._worker_thread = threading.Thread(
                target=self._run_direct_index, name="hdd-indexer", daemon=True
            )
            self._worker_thread.start()
            return

        # Otherwise check if /hdd contains .7z / A*.zip archives (download folder layout)
        archives = self._discover_archives(self.hdd_path)
        if archives["base_7z"] is not None or archives["update_zips"]:
            self.status = "extracting"
            self.message = "检测到 HDD 压缩包，正在检查/提取谱面、音频与曲绘..."
            self._worker_thread = threading.Thread(
                target=self._run_archive_pipeline,
                args=(archives,),
                name="hdd-extractor",
                daemon=True,
            )
            self._worker_thread.start()
            return

        # Newer SEGA HDD releases ship encrypted .app/.opt containers (SEGA_INS/dliOpt)
        containers = self._discover_sega_containers(self.hdd_path)
        if containers["base_apps"] or containers["options"]:
            self.status = "extracting"
            self.message = "检测到新版 SEGA HDD 容器（.app/.opt），正在解密并提取谱面、音频与曲绘..."
            self._worker_thread = threading.Thread(
                target=self._run_sega_pipeline,
                args=(containers,),
                name="hdd-sega-extractor",
                daemon=True,
            )
            self._worker_thread.start()
            return

        self.status = "builtin"
        self.message = f"HDD 目录 {self.hdd_path} 中未找到 Music.xml 或游戏本体压缩包，请使用 Majdata.Net 或本地导入"
        logger.warning(self.message)

    def _has_direct_music_xml(self, root: Path) -> bool:
        for dirpath, dirnames, filenames in os.walk(root):
            rel_depth = len(Path(dirpath).relative_to(root).parts)
            if rel_depth > 7:
                dirnames.clear()
                continue
            if "Music.xml" in filenames:
                return True
        return False

    def _discover_archives(self, root: Path) -> dict[str, Any]:
        sevenz_files: list[Path] = []
        zip_files: list[Path] = []
        for dirpath, dirnames, filenames in os.walk(root):
            rel_depth = len(Path(dirpath).relative_to(root).parts)
            if rel_depth > 3:
                dirnames.clear()
                continue
            for fn in filenames:
                low = fn.lower()
                full = Path(dirpath) / fn
                if low.endswith(".7z"):
                    sevenz_files.append(full)
                elif low.endswith(".zip") and PACK_RE.match(fn):
                    zip_files.append(full)

        # Pick largest .7z as main HDD base archive (e.g. SDGB_156_noBGA.7z)
        base_7z = max(sevenz_files, key=lambda p: p.stat().st_size) if sevenz_files else None
        # Sort update zips by pack number A005 -> A011 -> ... -> A041
        zip_files.sort(key=lambda p: (int(PACK_RE.match(p.name).group(1)), p.name.lower()))  # type: ignore[union-attr]
        return {"base_7z": base_7z, "update_zips": zip_files}

    def _discover_sega_containers(self, root: Path) -> dict[str, list[Path]]:
        apps: list[Path] = []
        options: list[Path] = []
        for dirpath, dirnames, filenames in os.walk(root):
            rel_depth = len(Path(dirpath).relative_to(root).parts)
            if rel_depth > 4:
                dirnames.clear()
                continue
            for fn in filenames:
                low = fn.lower()
                full = Path(dirpath) / fn
                if low.endswith(".app"):
                    apps.append(full)
                elif low.endswith(".opt"):
                    options.append(full)
        # Base .app sorts before delta .app updates (which carry _1_, _2_ before extension)
        apps.sort(key=lambda p: (1 if re.search(r"_\d+_\d+\.\d+\.\d+\.app$", p.name, re.IGNORECASE) else 0, p.name.lower()))
        options.sort(key=lambda p: (self._sega_pack_name(p), p.name.lower()))
        return {"base_apps": apps, "options": options}

    @staticmethod
    def _sega_pack_name(path: Path) -> str:
        m = re.search(r"_(A\d+)_", path.name, re.IGNORECASE)
        return m.group(1).upper() if m else path.stem

    def _compute_sega_manifest(self, containers: dict[str, Any]) -> dict[str, Any]:
        entries = []
        for p in [*containers["base_apps"], *containers["options"]]:
            st = p.stat()
            entries.append(
                {
                    "rel": str(p.relative_to(self.hdd_path)),
                    "size": st.st_size,
                    "mtime_ns": st.st_mtime_ns,
                }
            )
        digest = hashlib.sha256(json.dumps(entries, sort_keys=True).encode("utf-8")).hexdigest()
        return {"schema": 2, "kind": "sega", "digest": digest, "files": entries}

    def _fsdecrypt_extract(self, files: list[Path], tmp_root: Path) -> list[Path]:
        work = tmp_root / f"run_{time.time_ns()}"
        work.mkdir(parents=True, exist_ok=True)
        # fsdecrypt writes decrypted .vhd and extracted folders next to the input
        # path; /hdd is mounted read-only, so feed it symlinks inside the writable
        # temp dir instead of the original container paths.
        links: list[Path] = []
        for src in files:
            link = work / src.name
            os.symlink(src, link)
            links.append(link)
        proc = subprocess.run(
            [self.fsdecrypt_bin, *[str(p) for p in links]],
            cwd=str(work),
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"fsdecrypt failed (code={proc.returncode}): {(proc.stderr or proc.stdout)[-500:]}"
            )
        out_dirs = sorted(p for p in work.iterdir() if p.is_dir() and not p.is_symlink())
        if not out_dirs:
            raise RuntimeError(f"fsdecrypt produced no output for {[p.name for p in files]}")
        return out_dirs

    def _copy_hdd_assets(self, out_dirs: list[Path], dest_dir: Path) -> int:
        copied = 0
        for src_root in out_dirs:
            for dirpath, _dirnames, filenames in os.walk(src_root):
                dp = Path(dirpath)
                for fn in filenames:
                    low = fn.lower()
                    keep = (
                        low == "music.xml"
                        or low.endswith(".ma2")
                        or (low.startswith("music") and (low.endswith(".acb") or low.endswith(".awb")))
                        or (
                            low.startswith("ui_jacket_")
                            and low.endswith(".ab")
                            and not low.endswith("_s.ab")
                        )
                    )
                    if not keep:
                        continue
                    src = dp / fn
                    target = dest_dir / src.relative_to(src_root)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, target)
                    copied += 1
        return copied

    def _compute_archive_manifest(self, archives: dict[str, Any]) -> dict[str, Any]:
        entries = []
        items: list[Path] = []
        if archives["base_7z"] is not None:
            items.append(archives["base_7z"])
        items.extend(archives["update_zips"])
        for p in items:
            st = p.stat()
            entries.append(
                {
                    "rel": str(p.relative_to(self.hdd_path)),
                    "size": st.st_size,
                    "mtime_ns": st.st_mtime_ns,
                }
            )
        digest = hashlib.sha256(json.dumps(entries, sort_keys=True).encode("utf-8")).hexdigest()
        return {"schema": 1, "digest": digest, "files": entries}

    def _run_direct_index(self) -> None:
        try:
            self._build_index(self.hdd_path)
        except Exception as exc:
            logger.exception("HDD direct indexing failed")
            with self._state_lock:
                self.status = "error"
                self.last_error = str(exc)
                self.message = f"HDD 索引失败: {exc}"

    def _run_archive_pipeline(self, archives: dict[str, Any]) -> None:
        try:
            want_manifest = self._compute_archive_manifest(archives)
            old_manifest: dict[str, Any] | None = None
            if self.manifest_path.is_file():
                try:
                    old_manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
                except Exception:
                    old_manifest = None

            if (
                old_manifest
                and old_manifest.get("schema") == want_manifest["schema"]
                and old_manifest.get("digest") == want_manifest["digest"]
                and old_manifest.get("complete") is True
                and self._has_direct_music_xml(self.extracted_root)
            ):
                logger.info("Archive manifest unchanged; skipping extraction")
                with self._state_lock:
                    self.status = "indexing"
                    self.message = "缓存命中，正在快速加载全曲库索引..."
                self._build_index(self.extracted_root)
                return

            self.extracted_root.mkdir(parents=True, exist_ok=True)
            base_dir = self.extracted_root / "Base"
            opt_dir = self.extracted_root / "Option"

            # Check if base 7z already extracted and unchanged (so adding a new A051.zip won't re-extract 10GB 7z!)
            base_7z: Path | None = archives["base_7z"]
            base_stamp_path = self.extracted_root / ".base_stamp.json"
            if base_7z is not None:
                st = base_7z.stat()
                want_base = {"name": base_7z.name, "size": st.st_size, "mtime_ns": st.st_mtime_ns}
                old_base = None
                if base_stamp_path.is_file():
                    try:
                        old_base = json.loads(base_stamp_path.read_text(encoding="utf-8"))
                    except Exception:
                        old_base = None
                if old_base != want_base or not self._has_direct_music_xml(base_dir):
                    t0 = time.monotonic()
                    with self._state_lock:
                        self.status = "extracting"
                        self.message = f"首次解包本体 {base_7z.name}（仅提取谱面/音频/曲绘，预计 1~3 分钟）..."
                    logger.info("Extracting required assets from %s", base_7z)
                    if base_dir.exists():
                        shutil.rmtree(base_dir)
                    base_dir.mkdir(parents=True, exist_ok=True)
                    cmd = [
                        self.sevenzip_bin,
                        "x",
                        "-y",
                        "-bd",
                        f"-o{base_dir}",
                        str(base_7z),
                        "-ir!Music.xml",
                        "-ir!*.ma2",
                        "-ir!music*.acb",
                        "-ir!music*.awb",
                        "-ir!ui_jacket_*.ab",
                        "-xr!*_s.ab",
                        "-xr!*.manifest",
                    ]
                    proc = subprocess.run(cmd, capture_output=True, text=True)
                    if proc.returncode != 0:
                        raise RuntimeError(
                            f"7z extract failed (code={proc.returncode}): {proc.stderr[-500:]}"
                        )
                    base_stamp_path.write_text(json.dumps(want_base, indent=2), encoding="utf-8")
                    logger.info("Base 7z extracted in %.1fs", time.monotonic() - t0)

            # Extract update zips A005..A041 selectively
            update_zips: list[Path] = archives["update_zips"]
            if opt_dir.exists():
                shutil.rmtree(opt_dir)
            opt_dir.mkdir(parents=True, exist_ok=True)
            for idx, zp in enumerate(update_zips, 1):
                with self._state_lock:
                    self.status = "extracting"
                    self.message = f"正在解包更新包 ({idx}/{len(update_zips)}) {zp.name}..."
                pack_out = (opt_dir / zp.stem).resolve()
                pack_out.mkdir(parents=True, exist_ok=True)
                self._extract_update_zip(zp, pack_out)

            want_manifest["complete"] = True
            tmp_manifest = self.manifest_path.with_suffix(".tmp")
            tmp_manifest.write_text(json.dumps(want_manifest, indent=2), encoding="utf-8")
            tmp_manifest.replace(self.manifest_path)

            with self._state_lock:
                self.status = "indexing"
                self.message = "解包完成，正在合并全曲库索引..."
            self._build_index(self.extracted_root)
        except Exception as exc:
            logger.exception("HDD archive extraction/indexing failed")
            with self._state_lock:
                self.status = "error"
                self.last_error = str(exc)
                self.message = f"HDD 解包或索引失败: {exc}"

    def _run_sega_pipeline(self, containers: dict[str, Any]) -> None:
        tmp_root = self.cache_path / f".sega_tmp_{os.getpid()}_{time.time_ns()}"
        try:
            want_manifest = self._compute_sega_manifest(containers)
            old_manifest: dict[str, Any] | None = None
            if self.manifest_path.is_file():
                try:
                    old_manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
                except Exception:
                    old_manifest = None

            base_dir = self.extracted_root / "Base"
            opt_dir = self.extracted_root / "Option"
            if (
                old_manifest
                and old_manifest.get("schema") == 2
                and old_manifest.get("digest") == want_manifest["digest"]
                and old_manifest.get("complete") is True
                and self._has_direct_music_xml(base_dir)
            ):
                logger.info("SEGA container manifest unchanged; reusing extracted assets")
                with self._state_lock:
                    self.status = "indexing"
                    self.message = "新版 HDD 缓存命中，正在快速加载全曲库索引..."
                self._build_index(self.extracted_root)
                return

            self.extracted_root.mkdir(parents=True, exist_ok=True)

            base_stamp_path = self.extracted_root / ".sega_base_stamp.json"
            want_base_stamp = [
                {"name": p.name, "size": p.stat().st_size, "mtime_ns": p.stat().st_mtime_ns}
                for p in containers["base_apps"]
            ]
            old_base_stamp = None
            if base_stamp_path.is_file():
                try:
                    old_base_stamp = json.loads(base_stamp_path.read_text(encoding="utf-8"))
                except Exception:
                    old_base_stamp = None

            if containers["base_apps"] and (
                old_base_stamp != want_base_stamp or not self._has_direct_music_xml(base_dir)
            ):
                with self._state_lock:
                    self.status = "extracting"
                    self.message = "首次解密新版 HDD 本体 .app（约 65GB，预计数分钟）..."
                if base_dir.exists():
                    shutil.rmtree(base_dir)
                base_dir.mkdir(parents=True, exist_ok=True)
                out_dirs = self._fsdecrypt_extract(containers["base_apps"], tmp_root)
                copied = self._copy_hdd_assets(out_dirs, base_dir)
                logger.info("Extracted %d required files from base .app", copied)
                base_stamp_path.write_text(json.dumps(want_base_stamp, indent=2), encoding="utf-8")
                shutil.rmtree(tmp_root, ignore_errors=True)
            elif containers["base_apps"]:
                logger.info("SEGA base .app unchanged; reusing extracted assets")

            if opt_dir.exists():
                shutil.rmtree(opt_dir)
            opt_dir.mkdir(parents=True, exist_ok=True)
            for idx, opt_path in enumerate(containers["options"], 1):
                with self._state_lock:
                    self.status = "extracting"
                    self.message = f"正在解密更新包 ({idx}/{len(containers['options'])}) {opt_path.name}..."
                out_dirs = self._fsdecrypt_extract([opt_path], tmp_root)
                pack_dir = opt_dir / self._sega_pack_name(opt_path)
                pack_dir.mkdir(parents=True, exist_ok=True)
                self._copy_hdd_assets(out_dirs, pack_dir)
                shutil.rmtree(tmp_root, ignore_errors=True)

            want_manifest["complete"] = True
            tmp_manifest = self.manifest_path.with_suffix(".tmp")
            tmp_manifest.write_text(json.dumps(want_manifest, indent=2), encoding="utf-8")
            tmp_manifest.replace(self.manifest_path)

            with self._state_lock:
                self.status = "indexing"
                self.message = "新版 HDD 解包完成，正在合并全曲库索引..."
            self._build_index(self.extracted_root)
        except Exception as exc:
            logger.exception("SEGA HDD extraction/indexing failed")
            with self._state_lock:
                self.status = "error"
                self.last_error = str(exc)
                self.message = f"新版 HDD 解密解包或索引失败: {exc}"
        finally:
            shutil.rmtree(tmp_root, ignore_errors=True)

    def _extract_update_zip(self, zip_path: Path, dest_dir: Path) -> None:
        with zipfile.ZipFile(zip_path, "r") as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                norm = info.filename.replace("\\", "/")
                name = norm.rsplit("/", 1)[-1]
                low = name.lower()
                keep = (
                    low == "music.xml"
                    or low.endswith(".ma2")
                    or (low.startswith("music") and (low.endswith(".acb") or low.endswith(".awb")))
                    or (
                        low.startswith("ui_jacket_")
                        and low.endswith(".ab")
                        and not low.endswith("_s.ab")
                    )
                )
                if not keep:
                    continue
                target = (dest_dir / norm).resolve()
                if os.path.commonpath([str(dest_dir), str(target)]) != str(dest_dir):
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, target.open("wb") as dst:
                    shutil.copyfileobj(src, dst, length=1024 * 1024)

    def _build_index(self, root: Path) -> None:
        t0 = time.monotonic()
        music_xmls: list[Path] = []
        sound_files: list[Path] = []
        jacket_files: list[Path] = []

        for dirpath, _dirnames, filenames in os.walk(root):
            dp = Path(dirpath)
            for fn in filenames:
                low = fn.lower()
                if low == "music.xml":
                    music_xmls.append(dp / fn)
                elif MUSIC_FILE_RE.match(fn):
                    sound_files.append(dp / fn)
                elif JACKET_FILE_RE.match(fn):
                    jacket_files.append(dp / fn)

        music_xmls.sort(key=_layer_sort_key)
        sound_files.sort(key=_layer_sort_key)
        jacket_files.sort(key=_layer_sort_key)

        sound_by_cue: dict[int, dict[str, Path]] = {}
        for sf in sound_files:
            m = MUSIC_FILE_RE.match(sf.name)
            if not m:
                continue
            cue_id = int(m.group(1))
            ext = m.group(2).lower()
            entry = sound_by_cue.setdefault(cue_id, {})
            entry[ext] = sf

        jacket_by_id: dict[int, Path] = {}
        for jf in jacket_files:
            m = JACKET_FILE_RE.match(jf.name)
            if not m:
                continue
            jid = int(m.group(1))
            jacket_by_id[jid] = jf

        # Layer-merged Music.xml map: later layers override earlier layers by music_id
        merged_xml: dict[int, tuple[Path, ET.Element]] = {}
        version_names: dict[int, str] = dict(FALLBACK_VERSIONS)

        for xml_path in music_xmls:
            try:
                tree = ET.parse(xml_path)
                xml_root = tree.getroot()
            except Exception as exc:
                logger.warning("Failed to parse %s: %s", xml_path, exc)
                continue
            mid = _safe_int(xml_root.findtext("name/id"), -1)
            if mid < 0:
                continue
            vid = _safe_int(xml_root.findtext("AddVersion/id"), -1)
            vstr = (xml_root.findtext("AddVersion/str") or "").strip()
            if vid >= 0 and vstr:
                version_names[vid] = vstr
            merged_xml[mid] = (xml_path, xml_root)

        songs_by_id: dict[int, SongRecord] = {}
        missing_audio = 0

        for mid, (xml_path, xml_root) in merged_xml.items():
            if (xml_root.findtext("disable") or "").strip().lower() == "true":
                continue

            title = (xml_root.findtext("name/str") or "").strip()
            if not title:
                continue
            sort_name = (xml_root.findtext("sortName") or "").strip()
            artist = (xml_root.findtext("artistName/str") or "").strip()
            genre = (xml_root.findtext("genreName/str") or "").strip()
            bpm = _safe_float(xml_root.findtext("bpm"), 120.0)
            vid = _safe_int(xml_root.findtext("AddVersion/id"), 0)
            vstr = (xml_root.findtext("AddVersion/str") or "").strip() or version_names.get(
                vid, f"Ver.{vid}"
            )
            cue_raw = _safe_int(xml_root.findtext("cueName/id"), -1)
            cue_id = cue_raw if cue_raw > 0 else (mid % 10000)

            utage_kanji = (xml_root.findtext("utageKanjiName") or "").strip()
            utage_style = _safe_int(xml_root.findtext("utagePlayStyle"), 0)
            is_utage = bool(utage_kanji) or mid >= 100000
            # Skip 2P Buddy UTAGE (requires two separate _L/_R players)
            if is_utage and utage_style == 1:
                continue

            chart_type = "UTAGE" if is_utage else ("DX" if mid >= 10000 else "STD")

            # Resolve audio existence (try cue_id, fallback mid % 10000, fallback mid)
            resolved_cue = cue_id
            if resolved_cue not in sound_by_cue:
                if (mid % 10000) in sound_by_cue:
                    resolved_cue = mid % 10000
                elif mid in sound_by_cue:
                    resolved_cue = mid
                else:
                    missing_audio += 1
                    continue

            charts: dict[int, ChartRecord] = {}
            notes_nodes = xml_root.findall("notesData/Notes")
            for slot, node in enumerate(notes_nodes):
                if not is_utage and slot >= 5:
                    continue
                if is_utage and slot > 0:
                    continue
                is_enable = (node.findtext("isEnable") or "").strip().lower() == "true"
                rel_file = (node.findtext("file/path") or "").strip()
                if not is_enable or not rel_file:
                    continue
                ma2_path = xml_path.parent / rel_file
                if not ma2_path.is_file():
                    continue

                level_num = _safe_int(node.findtext("level"), 0)
                level_dec = _safe_int(node.findtext("levelDecimal"), 0)
                constant_num = round(level_num + level_dec / 10.0, 1)
                constant_str = f"{level_num}.{level_dec}"
                level_str = _format_level(level_num, level_dec)
                designer = (node.findtext("notesDesigner/str") or "").strip()
                max_notes = _safe_int(node.findtext("maxNotes"), 0)
                diff_name = "UTAGE" if is_utage else DIFF_NAMES[slot]
                suffix = "utg" if is_utage else SLOT_SUFFIX[slot]
                charts[slot] = ChartRecord(
                    key=f"{mid}_{suffix}",
                    slot=slot,
                    difficulty=diff_name,
                    constant=constant_str,
                    constant_num=constant_num,
                    level=level_str,
                    designer=designer,
                    max_notes=max_notes,
                    ma2_path=ma2_path,
                )

            if not charts:
                continue

            songs_by_id[mid] = SongRecord(
                music_id=mid,
                cue_id=resolved_cue,
                title=title,
                sort_name=sort_name,
                artist=artist,
                genre=genre,
                version_id=vid,
                version=vstr,
                bpm=bpm,
                chart_type=chart_type,
                charts=charts,
            )

        total_charts = sum(len(s.charts) for s in songs_by_id.values())
        elapsed = time.monotonic() - t0
        songs_sorted = sorted(
            songs_by_id.values(),
            key=lambda s: (
                -max((c.constant_num for c in s.charts.values()), default=0.0),
                -s.music_id,
            ),
        )

        payload = {
            "mode": "hdd",
            "hddStatus": "ready",
            "hddMessage": f"已加载 HDD 全曲库：{len(songs_by_id)} 曲 / {total_charts} 张谱面",
            "songCount": len(songs_by_id),
            "chartCount": total_charts,
            "songs": [s.to_api() for s in songs_sorted],
        }

        with self._state_lock:
            self.scan_root = root
            self.songs_by_id = songs_by_id
            self.sound_by_cue = sound_by_cue
            self.jacket_by_id = jacket_by_id
            self.missing_audio_count = missing_audio
            self.catalog_payload_cache = payload
            self.status = "ready"
            self.last_error = None
            self.message = payload["hddMessage"]

        logger.info(
            "HDD catalog ready in %.2fs: %d songs, %d charts, %d audio cues, %d jackets (%d skipped missing audio)",
            elapsed,
            len(songs_by_id),
            total_charts,
            len(sound_by_cue),
            len(jacket_by_id),
            missing_audio,
        )

    def get_status(self) -> dict[str, Any]:
        with self._state_lock:
            return {
                "status": self.status,
                "message": self.message,
                "lastError": self.last_error,
                "songCount": len(self.songs_by_id),
                "chartCount": sum(len(s.charts) for s in self.songs_by_id.values()),
                "audioCueCount": len(self.sound_by_cue),
                "jacketCount": len(self.jacket_by_id),
                "missingAudioCount": self.missing_audio_count,
                "cachedAudioFiles": len(list(self.audio_cache_dir.glob("*.mp3"))),
                "cachedJacketFiles": len(list(self.jacket_cache_dir.glob("*.webp"))),
            }

    def get_catalog_payload(self) -> dict[str, Any]:
        with self._state_lock:
            if self.status == "ready" and self.catalog_payload_cache is not None:
                return self.catalog_payload_cache
            return {
                "mode": "builtin",
                "hddStatus": self.status,
                "hddMessage": self.message,
                "songCount": 0,
                "chartCount": 0,
                "songs": [],
            }

    def get_chart_path(self, music_id: int, slot: int) -> Path | None:
        with self._state_lock:
            song = self.songs_by_id.get(music_id)
            if not song:
                return None
            chart = song.charts.get(slot)
            return chart.ma2_path if chart else None

    def _get_audio_lock(self, cue_id: int) -> threading.Lock:
        with self._locks_guard:
            lock = self._audio_locks.get(cue_id)
            if lock is None:
                lock = threading.Lock()
                self._audio_locks[cue_id] = lock
            return lock

    def _get_jacket_lock(self, jid: int) -> threading.Lock:
        with self._locks_guard:
            lock = self._jacket_locks.get(jid)
            if lock is None:
                lock = threading.Lock()
                self._jacket_locks[jid] = lock
            return lock

    def ensure_audio_mp3(self, music_id: int) -> Path | None:
        with self._state_lock:
            song = self.songs_by_id.get(music_id)
            cue_id = song.cue_id if song else (music_id % 10000)
            src_map = self.sound_by_cue.get(cue_id)
            if not src_map:
                return None
            awb_path = src_map.get("awb")
            acb_path = src_map.get("acb")

        out_mp3 = self.audio_cache_dir / f"music{cue_id:06d}.mp3"
        if out_mp3.is_file() and out_mp3.stat().st_size > 1024:
            return out_mp3

        lock = self._get_audio_lock(cue_id)
        with lock:
            if out_mp3.is_file() and out_mp3.stat().st_size > 1024:
                return out_mp3

            candidates = [p for p in (awb_path, acb_path) if p is not None and p.is_file()]
            if not candidates:
                return None

            with tempfile.TemporaryDirectory(prefix=f"naiwa_aud_{cue_id}_") as td:
                td_path = Path(td)
                tmp_wav = td_path / "decoded.wav"
                tmp_mp3 = self.audio_cache_dir / f".music{cue_id:06d}.{os.getpid()}.tmp.mp3"

                decoded = False
                last_err = ""
                for src in candidates:
                    proc = subprocess.run(
                        [self.vgmstream_bin, "-i", "-o", str(tmp_wav), str(src)],
                        capture_output=True,
                        text=True,
                    )
                    if proc.returncode == 0 and tmp_wav.is_file() and tmp_wav.stat().st_size > 1024:
                        decoded = True
                        break
                    last_err = (proc.stderr or proc.stdout or "").strip()

                    # Optional fallback with explicit .hcakey file if provided
                    if self.hca_key:
                        link_src = td_path / src.name
                        if not link_src.exists():
                            os.symlink(src, link_src)
                        if acb_path and acb_path != src and not (td_path / acb_path.name).exists():
                            os.symlink(acb_path, td_path / acb_path.name)
                        if awb_path and awb_path != src and not (td_path / awb_path.name).exists():
                            os.symlink(awb_path, td_path / awb_path.name)
                        (td_path / ".hcakey").write_text(self.hca_key + "\n", encoding="utf-8")
                        proc2 = subprocess.run(
                            [self.vgmstream_bin, "-i", "-o", str(tmp_wav), str(link_src)],
                            capture_output=True,
                            text=True,
                        )
                        if proc2.returncode == 0 and tmp_wav.is_file() and tmp_wav.stat().st_size > 1024:
                            decoded = True
                            break
                        last_err = (proc2.stderr or proc2.stdout or "").strip()

                if not decoded:
                    raise RuntimeError(f"vgmstream decode failed for cue {cue_id}: {last_err}")

                try:
                    ff = subprocess.run(
                        [
                            self.ffmpeg_bin,
                            "-hide_banner",
                            "-loglevel",
                            "error",
                            "-y",
                            "-i",
                            str(tmp_wav),
                            "-vn",
                            "-c:a",
                            "libmp3lame",
                            "-b:a",
                            "192k",
                            "-ar",
                            "44100",
                            str(tmp_mp3),
                        ],
                        capture_output=True,
                        text=True,
                    )
                    if ff.returncode != 0 or not tmp_mp3.is_file():
                        raise RuntimeError(f"ffmpeg encode failed for cue {cue_id}: {ff.stderr}")
                    os.replace(tmp_mp3, out_mp3)
                finally:
                    if tmp_mp3.exists():
                        tmp_mp3.unlink(missing_ok=True)

            return out_mp3

    def ensure_jacket_webp(self, music_id: int) -> Path | None:
        with self._state_lock:
            song = self.songs_by_id.get(music_id)
            candidates_ids = []
            if song:
                candidates_ids.append(song.cue_id)
            if (music_id % 10000) not in candidates_ids:
                candidates_ids.append(music_id % 10000)
            if music_id not in candidates_ids:
                candidates_ids.append(music_id)

            chosen_id: int | None = None
            ab_path: Path | None = None
            for cid in candidates_ids:
                p = self.jacket_by_id.get(cid)
                if p and p.is_file():
                    chosen_id = cid
                    ab_path = p
                    break
            if chosen_id is None or ab_path is None:
                return None

        out_webp = self.jacket_cache_dir / f"jacket_{chosen_id:06d}.webp"
        if out_webp.is_file() and out_webp.stat().st_size > 256:
            return out_webp

        lock = self._get_jacket_lock(chosen_id)
        with lock:
            if out_webp.is_file() and out_webp.stat().st_size > 256:
                return out_webp

            import UnityPy  # lazy import so startup stays snappy

            env = UnityPy.load(str(ab_path))
            img = None
            for obj in env.objects:
                if obj.type.name in ("Texture2D", "Sprite"):
                    data = obj.read()
                    pil_img = getattr(data, "image", None)
                    if pil_img is not None:
                        img = pil_img
                        break
            if img is None:
                return None

            tmp_webp = self.jacket_cache_dir / f".jacket_{chosen_id:06d}.{os.getpid()}.tmp.webp"
            try:
                if img.mode not in ("RGB", "RGBA"):
                    img = img.convert("RGB")
                img.save(tmp_webp, format="WEBP", quality=88)
                os.replace(tmp_webp, out_webp)
            finally:
                if tmp_webp.exists():
                    tmp_webp.unlink(missing_ok=True)
            return out_webp
