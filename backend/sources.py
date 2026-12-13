"""Masterdata and AssetBundle source management (Public JP + optional local snapshot cache)."""
from __future__ import annotations

import gzip
import hashlib
import http.client
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from pjsk_crypto import decode_packed

MASTER_MIRRORS = [
    "https://metadata.pjsk.moe/jp/",
    "https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main/",
    "https://ghfast.top/https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main/",
    "https://gh-proxy.com/https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main/",
]

SIGNED_COOKIE_URL = "https://issue.sekai.colorfulpalette.org/api/signature"
APP_INFO_URL_FMT = "https://game-version.sekai.colorfulpalette.org/{app_version}/{app_hash}"

NEEDED_TABLES = (
    "systemLive2ds",
    "gameCharacters",
    "character2ds",
    "costume2ds",
)


def _env_shared_dirs() -> list[Path]:
    raw = os.environ.get("ALLEGRO_VOICE_RESEKAI_DIRS", "").strip()
    if not raw:
        return []
    return [Path(p.strip()) for p in raw.split(os.pathsep) if p.strip()]


RESEKAI_SHARED_DIRS: list[Path] = _env_shared_dirs()
USER_AGENT = "UnityPlayer/2022.3.62f2 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)"


def _http_get(url: str, headers: dict[str, str] | None = None, timeout: int = 20) -> bytes:
    req_headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "gzip"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        if (resp.headers.get("Content-Encoding") or "").strip().lower() == "gzip":
            return gzip.decompress(raw)
        return raw


_DEFAULT_HTTP_GET = _http_get


def _http_post_cookie(app_version: str, app_hash: str, timeout: int = 15) -> str:
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/octet-stream",
        "Content-Type": "application/octet-stream",
        "X-App-Version": app_version,
        "X-App-Hash": app_hash,
        "X-OS": "android",
        "X-Platform": "Android",
    }
    req = urllib.request.Request(SIGNED_COOKIE_URL, data=b"", method="POST", headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw_cookies = resp.headers.get_all("Set-Cookie") or []
        joined = "; ".join(raw_cookies)
        cf_parts = []
        for seg in joined.replace(",", ";").split(";"):
            s = seg.strip()
            if s.startswith("CloudFront-"):
                cf_parts.append(s)
        if cf_parts:
            return "; ".join(cf_parts)
        return joined


class SourceManager:
    """Handles public JP sync, local snapshot reading, and optional shared cache reuse."""

    def __init__(self, cache_dir: str | Path, local_server_dir: str | Path | None = None):
        self.cache_dir = Path(cache_dir)
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.master_root = self.cache_dir / "master"
        self.manifest_root = self.cache_dir / "manifest"
        self.bundles_root = self.cache_dir / "bundles"
        self.preference_file = self.cache_dir / "voice-source.json"
        self.check_file = self.cache_dir / "voice-check.json"
        self.session_file = self.cache_dir / "session.json"
        for d in (self.master_root, self.manifest_root, self.bundles_root):
            d.mkdir(parents=True, exist_ok=True)

        self.local_server_dir: Path | None = Path(local_server_dir) if local_server_dir else None
        self.mode = "public"  # "public" | "local"
        self.version_info: dict[str, Any] = {}
        self.app_info: dict[str, Any] = {}
        self.master: dict[str, list[dict[str, Any]]] = {}
        self.asset_index: dict[str, dict[str, Any]] = {}
        self.asset_base_url: str = ""
        self.cookie: str = ""
        self.cookie_ts: float = 0.0
        self.cookie_app_version: str = ""
        self.cookie_app_hash: str = ""
        self.public_version_info: dict[str, Any] = {}
        self.public_asset_base_url: str = ""
        self.local_snapshot_dir: Path | None = None
        self._local_reusable: dict[str, Path] | None = None
        self._reusable_lock = threading.Lock()
        self._cookie_lock = threading.Lock()
        self._download_locks_guard = threading.Lock()
        self._download_locks: dict[str, threading.Lock] = {}
        self._tls = threading.local()
        self.resekai_indexes: list[tuple[Path, dict[str, dict[str, Any]]]] = []
        self._load_session_from_disk()
        self._index_resekai_caches()

    def clone_for_sync(self, local_server_dir: Path | None = None) -> "SourceManager":
        """Create an isolated SourceManager sharing cache paths so failed syncs keep active state intact."""
        target_local = local_server_dir if local_server_dir is not None else self.local_server_dir
        cloned = SourceManager(self.cache_dir, local_server_dir=target_local)
        cloned.mode = self.mode
        cloned.version_info = dict(self.version_info)
        cloned.app_info = dict(self.app_info)
        cloned.master = self.master
        cloned.asset_index = self.asset_index
        cloned.asset_base_url = self.asset_base_url
        cloned.cookie = self.cookie
        cloned.cookie_ts = self.cookie_ts
        cloned.cookie_app_version = self.cookie_app_version
        cloned.cookie_app_hash = self.cookie_app_hash
        cloned.public_version_info = dict(self.public_version_info)
        cloned.public_asset_base_url = self.public_asset_base_url
        cloned.local_snapshot_dir = self.local_snapshot_dir
        return cloned

    def _load_session_from_disk(self) -> None:
        if self.session_file.is_file():
            try:
                data = json.loads(self.session_file.read_text(encoding="utf-8"))
                self.version_info = data.get("version_info") or {}
                self.app_info = data.get("app_info") or {}
                self.cookie = data.get("cookie") or ""
                self.cookie_ts = float(data.get("cookie_ts") or 0.0)
                self.cookie_app_version = data.get("cookie_app_version") or self.version_info.get("appVersion") or ""
                self.cookie_app_hash = data.get("cookie_app_hash") or self.version_info.get("appHash") or ""
                self.public_version_info = data.get("public_version_info") or (
                    dict(self.version_info) if self.version_info.get("dataVersion") else {}
                )
                self.public_asset_base_url = data.get("public_asset_base_url") or data.get("asset_base_url") or ""
                if data.get("asset_base_url"):
                    self.asset_base_url = data["asset_base_url"]
            except Exception:
                pass

    def _save_session_to_disk(self) -> None:
        pub_ver = dict(self.public_version_info) if self.public_version_info else (
            dict(self.version_info) if self.mode == "public" and self.version_info.get("dataVersion") else {}
        )
        pub_base = self.public_asset_base_url or (self.asset_base_url if self.mode == "public" else "")
        payload = {
            "version_info": pub_ver or self.version_info,
            "app_info": self.app_info,
            "cookie": self.cookie,
            "cookie_ts": self.cookie_ts,
            "cookie_app_version": self.cookie_app_version,
            "cookie_app_hash": self.cookie_app_hash,
            "public_version_info": pub_ver,
            "public_asset_base_url": pub_base,
            "asset_base_url": pub_base or self.asset_base_url,
        }
        self._write_json(self.session_file, payload)

    def _index_resekai_caches(self) -> None:
        indexed: list[tuple[Path, dict[str, dict[str, Any]]]] = []
        for shared in RESEKAI_SHARED_DIRS:
            manifest_dir = shared / "manifest"
            bundles_dir = shared / "bundles"
            if not manifest_dir.is_dir() or not bundles_dir.is_dir():
                continue
            bins = sorted(manifest_dir.glob("*.bin"), key=lambda p: p.stat().st_mtime, reverse=True)
            for b in bins[:2]:
                try:
                    decoded = decode_packed(b.read_bytes())
                    if isinstance(decoded, dict) and isinstance(decoded.get("bundles"), dict):
                        indexed.append((bundles_dir, decoded["bundles"]))
                except Exception:
                    continue
        self.resekai_indexes = indexed

    def has_local_server(self) -> bool:
        return bool(self.local_server_dir and (self.local_server_dir / "active-snapshot.json").is_file())

    def load_cached(self) -> bool:
        """Open the last selected snapshot, even if the server has since switched."""
        pref = self._read_json(self.preference_file)
        if pref.get("mode") == "local" and self.local_server_dir and pref.get("root") == str(self.local_server_dir):
            try:
                self._load_snapshot(self._snapshot_path(pref["id"]))
                return True
            except Exception:
                # The snapshot may have been pruned. Keep public caches usable.
                pass
        dv = self.version_info.get("dataVersion")
        av = self.version_info.get("assetVersion")
        if dv and (self.master_root / dv / "systemLive2ds.json").is_file():
            self.master = self._read_master_dir(self.master_root / dv)
            manifest_path = self.manifest_root / f"{av}.bin"
            if av and manifest_path.is_file():
                try:
                    decoded = decode_packed(manifest_path.read_bytes())
                    if isinstance(decoded, dict) and isinstance(decoded.get("bundles"), dict):
                        self.asset_index = decoded["bundles"]
                except Exception:
                    pass
            self.mode = "public"
            return bool(self.master.get("systemLive2ds"))

        # Fallback: try discovering optional shared cached master & manifest for instant offline startup
        for shared in RESEKAI_SHARED_DIRS:
            mroot = shared / "master"
            if not mroot.is_dir():
                continue
            dirs = sorted([d for d in mroot.iterdir() if d.is_dir() and (d / "systemLive2ds.json").is_file()],
                          key=lambda p: p.stat().st_mtime, reverse=True)
            if dirs:
                self.master = self._read_master_dir(dirs[0])
                self.version_info = {**self.version_info, "dataVersion": dirs[0].name}
                if self.resekai_indexes:
                    self.asset_index = self.resekai_indexes[0][1]
                self.mode = "public"
                return bool(self.master.get("systemLive2ds"))
        return False

    @staticmethod
    def _read_master_dir(d: Path) -> dict[str, list[dict[str, Any]]]:
        master: dict[str, list[dict[str, Any]]] = {}
        for t in NEEDED_TABLES:
            fp = d / f"{t}.json"
            if fp.is_file():
                try:
                    data = json.loads(fp.read_text(encoding="utf-8"))
                    master[t] = data if isinstance(data, list) else []
                except Exception:
                    master[t] = []
            else:
                master[t] = []
        return master

    @staticmethod
    def _read_json(path: Path) -> dict[str, Any]:
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    @staticmethod
    def _write_bytes_atomic(path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp")
        try:
            tmp.write_bytes(data)
            tmp.replace(path)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    @classmethod
    def _write_json(cls, path: Path, value: dict[str, Any]) -> None:
        cls._write_bytes_atomic(path, json.dumps(value, ensure_ascii=False).encode("utf-8"))

    def _snapshot_path(self, name: str) -> Path:
        if not self.local_server_dir:
            raise ValueError("未设置本地数据快照目录")
        if not isinstance(name, str) or not name or name in (".", "..") or Path(name).name != name:
            raise ValueError("本地数据编号无效")
        return self.local_server_dir / "snapshots" / name

    def _active_snapshot(self) -> Path:
        if not self.local_server_dir:
            raise ValueError("未设置本地数据快照目录")
        active = self._read_json(self.local_server_dir / "active-snapshot.json")
        return self._snapshot_path(active.get("id", ""))

    @staticmethod
    def _public_version() -> tuple[dict[str, Any], str]:
        ver_info = None
        win_base = None
        last_err = None
        for base in MASTER_MIRRORS:
            try:
                raw = _http_get(base.rstrip("/") + "/versions/current_version.json", timeout=8)
                candidate = json.loads(raw.decode("utf-8"))
                if candidate.get("appVersion") and candidate.get("dataVersion") and candidate.get("assetVersion"):
                    ver_info = candidate
                    win_base = base.rstrip("/")
                    break
            except Exception as err:
                last_err = err
        if not ver_info or not win_base:
            raise RuntimeError(f"无法获取日服最新版本信息：{last_err}")

        for key in ("assetVersion", "dataVersion"):
            if not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._-]*", str(ver_info[key])):
                raise ValueError("数据版本无效")
        return ver_info, win_base

    def check_voice_updates(self, force: bool = False) -> int:
        """Check for additions without replacing the playing catalog or fetching assets."""
        old = self._read_json(self.check_file)
        local = self.mode == "local"
        source = str(self.local_snapshot_dir) if local else self.version_info.get("dataVersion")
        current = [self.mode, source]
        if local:
            snapshot = self._active_snapshot()
            candidate = str(snapshot)
        else:
            if (not force and old.get("source") == current and
                    0 <= time.time() - old.get("checked", 0) < 6 * 3600):
                return old["count"]
            version, base = self._public_version()
            candidate = version["dataVersion"]
        if candidate == source:
            count = 0
        elif not force and old.get("source") == current and old.get("candidate") == candidate and "count" in old:
            count = int(old["count"])
        else:
            if local:
                rows = self._snapshot_tables(snapshot)["systemLive2ds"]
            else:
                rows = json.loads(_http_get(f"{base}/master/systemLive2ds.json", timeout=20))
            if not isinstance(rows, list) or not rows:
                raise ValueError("语音列表暂时不可用")
            known = {r["id"] for r in (self.master.get("systemLive2ds") or []) if r.get("voice")}
            count = len({r["id"] for r in rows if r.get("voice")} - known)
        self._write_json(self.check_file, {"source": current, "candidate": candidate,
                                           "checked": time.time(), "count": count})
        return count

    def sync_public(self) -> dict[str, Any]:
        ver_info, win_base = self._public_version()
        self.version_info = ver_info
        dv = ver_info["dataVersion"]
        av = ver_info["assetVersion"]
        ah = ver_info["assetHash"]
        app_ver = ver_info["appVersion"]
        app_hash = ver_info["appHash"]

        mdir = self.master_root / dv
        mdir.mkdir(parents=True, exist_ok=True)
        missing_tables = [t for t in NEEDED_TABLES if not (mdir / f"{t}.json").is_file()]
        manifest_path = self.manifest_root / f"{av}.bin"

        def ensure_tables() -> None:
            if not missing_tables:
                return

            def fetch_table(t: str) -> None:
                err = None
                for base in [win_base] + [b.rstrip("/") for b in MASTER_MIRRORS if b.rstrip("/") != win_base]:
                    try:
                        data = _http_get(f"{base}/master/{t}.json", timeout=20)
                        parsed = json.loads(data.decode("utf-8"))
                        if isinstance(parsed, list):
                            self._write_bytes_atomic(mdir / f"{t}.json", data)
                            return
                    except Exception as exc:
                        err = exc
                raise RuntimeError(f"下载主数据表 {t} 失败：{err}")

            with ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(fetch_table, missing_tables))

        def ensure_manifest() -> None:
            # AppInfo & Signed Cookie (reused across runs while valid)
            if self.app_info.get("_appVersion") != app_ver or not self.app_info.get("assetbundleHostHash"):
                url = APP_INFO_URL_FMT.format(app_version=app_ver, app_hash=app_hash)
                raw_app = _http_get(
                    url,
                    headers={
                        "Accept": "application/octet-stream",
                        "X-App-Version": app_ver,
                        "X-App-Hash": app_hash,
                        "X-OS": "android",
                        "X-Platform": "Android",
                    },
                    timeout=12,
                )
                info = decode_packed(raw_app)
                if not isinstance(info, dict) or not info.get("assetbundleHostHash"):
                    raise RuntimeError("解析应用资源域名失败")
                info["_appVersion"] = app_ver
                self.app_info = info

            profile = self.app_info.get("profile") or ver_info.get("systemProfile") or "production"
            host_hash = self.app_info["assetbundleHostHash"]
            self.asset_base_url = f"https://{profile}-{host_hash}-assetbundle.sekai.colorfulpalette.org/{av}/{ah}/android/"

            if not manifest_path.is_file():
                # Also check optional shared cache manifest first to avoid 38MB download!
                reused = False
                for shared in RESEKAI_SHARED_DIRS:
                    cand = shared / "manifest" / f"{av}.bin"
                    if cand.is_file():
                        manifest_path.write_bytes(cand.read_bytes())
                        reused = True
                        break
                if not reused:
                    self._ensure_cookie(force=True)
                    info_url = f"https://{profile}-{host_hash}-assetbundle-info.sekai.colorfulpalette.org/api/version/{av}/{ah}/os/android"
                    raw_man = _http_get(info_url, headers={"Cookie": self.cookie, "Accept": "application/octet-stream"}, timeout=90)
                    self._write_bytes_atomic(manifest_path, raw_man)

        with ThreadPoolExecutor(max_workers=2) as stage_pool:
            fut_tables = stage_pool.submit(ensure_tables)
            fut_manifest = stage_pool.submit(ensure_manifest)
            fut_tables.result()
            fut_manifest.result()

        self.master = self._read_master_dir(mdir)
        if not self.master.get("systemLive2ds"):
            raise ValueError("未读到有效的语音列表")

        decoded_man = decode_packed(manifest_path.read_bytes())
        if isinstance(decoded_man, dict) and isinstance(decoded_man.get("bundles"), dict):
            self.asset_index = decoded_man["bundles"]

        self.cookie_app_version = app_ver
        self.cookie_app_hash = app_hash
        self.public_version_info = dict(self.version_info)
        self.public_asset_base_url = self.asset_base_url
        self._ensure_cookie(force=False)
        self._write_json(self.preference_file, {"mode": "public"})
        self.mode = "public"
        self._save_session_to_disk()
        self.local_snapshot_dir = None
        self._local_reusable = None
        return self.status()

    def load_cached_public(self) -> bool:
        """Switch back to previously synced public master & manifest without network calls."""
        pub = self.public_version_info
        dv = (pub.get("dataVersion") or "").strip()
        av = (pub.get("assetVersion") or "").strip()
        base = (self.public_asset_base_url or "").strip()
        if not dv or not av or not base:
            return False
        mdir = self.master_root / dv
        manifest_path = self.manifest_root / f"{av}.bin"
        if not (mdir / "systemLive2ds.json").is_file() or not manifest_path.is_file():
            return False
        master = self._read_master_dir(mdir)
        if not master.get("systemLive2ds"):
            return False
        decoded_man = decode_packed(manifest_path.read_bytes())
        if not isinstance(decoded_man, dict) or not isinstance(decoded_man.get("bundles"), dict):
            return False
        self.master = master
        self.asset_index = decoded_man["bundles"]
        self.version_info = dict(pub)
        self.asset_base_url = base
        self.mode = "public"
        self.local_snapshot_dir = None
        self._local_reusable = None
        self._write_json(self.preference_file, {"mode": "public"})
        return True

    def sync_local_server(self) -> dict[str, Any]:
        snap_dir = self._active_snapshot()
        self._load_snapshot(snap_dir)
        self._write_json(self.preference_file, {"mode": "local", "id": snap_dir.name,
                                                "root": str(self.local_server_dir)})
        return self.status()

    def _snapshot_tables(self, snap_dir: Path) -> dict[str, list[dict[str, Any]]]:
        manifest = self._read_json(snap_dir / "manifest.json")
        signature = hashlib.sha256((str(snap_dir) + json.dumps(manifest)).encode()).hexdigest()
        cached = self.cache_dir / f"snapshot-{signature}.json"
        tables = self._read_json(cached)
        if tables.get("systemLive2ds"):
            return tables
        merged: dict[str, list[dict[str, Any]]] = {t: [] for t in NEEDED_TABLES}
        snap_root = snap_dir.resolve()
        for part in manifest.get("parts") or []:
            part_name = part.get("name") if isinstance(part, dict) else None
            if not isinstance(part_name, str) or not part_name:
                raise ValueError("本地快照分片路径无效")
            part_path = (snap_dir / part_name).resolve()
            if snap_root not in part_path.parents or not part_path.is_file():
                raise ValueError("本地快照分片路径无效")
            decoded = decode_packed(part_path.read_bytes())
            if isinstance(decoded, dict):
                for t in NEEDED_TABLES:
                    if isinstance(decoded.get(t), list):
                        merged[t] = decoded[t]

        if not merged["systemLive2ds"]:
            raise ValueError("本地数据缺少语音列表")
        self._write_json(cached, merged)
        return merged

    def _load_snapshot(self, snap_dir: Path) -> None:
        manifest = self._read_json(snap_dir / "manifest.json")
        version = manifest.get("version") or {}
        merged = self._snapshot_tables(snap_dir)
        idx = decode_packed((snap_dir / "asset-index.bin").read_bytes())
        self.asset_index = idx.get("bundles") or {} if isinstance(idx, dict) else {}
        self.asset_base_url = manifest.get("assetBase") or ""
        self.version_info = {
            "appVersion": version.get("appVersion", ""),
            "appHash": version.get("appHash") or self.cookie_app_hash,
            "dataVersion": version.get("dataVersion", ""),
            "assetVersion": version.get("assetVersion", ""),
            "assetHash": version.get("assetHash", ""),
        }
        self.master = merged
        self.mode = "local"
        self.local_snapshot_dir = snap_dir
        self._local_reusable = None

    @property
    def local_reusable(self) -> dict[str, Path]:
        # Don't decode every historical index to open a list or play a cached file.
        with self._reusable_lock:
            if self._local_reusable is None:
                self._local_reusable = (self._scan_local_reusable_snapshots(self.local_snapshot_dir)
                                        if self.local_snapshot_dir else {})
            return self._local_reusable

    def _scan_local_reusable_snapshots(self, current_dir: Path) -> dict[str, Path]:
        reusable: dict[str, Path] = {}
        parent = current_dir.parent
        for folder in sorted(parent.glob("*"), reverse=True):
            if folder == current_dir or not (folder / "assets").is_dir():
                continue
            try:
                idx = decode_packed((folder / "asset-index.bin").read_bytes())
                prev_bundles = idx.get("bundles") if isinstance(idx, dict) else None
                if not prev_bundles:
                    continue
                cached_files = {f.name for f in (folder / "assets").iterdir() if f.is_file()}
                for bname, entry in prev_bundles.items():
                    cur = self.asset_index.get(bname)
                    if not cur or bname in reusable:
                        continue
                    if any(entry.get(k) != cur.get(k) for k in ("hash", "crc", "fileSize")):
                        continue
                    key = hashlib.sha256(bname.encode()).hexdigest()
                    if key in cached_files:
                        reusable[bname] = folder / "assets" / key
            except Exception:
                continue
        return reusable

    def _ensure_cookie(self, force: bool = False) -> None:
        with self._cookie_lock:
            if not force and self.cookie and (time.time() - self.cookie_ts) < 3600 * 2.5:
                return
            app_ver = (self.version_info.get("appVersion") or self.cookie_app_version or "").strip()
            app_hash = (self.version_info.get("appHash") or self.cookie_app_hash or "").strip()
            if not app_ver or not app_hash:
                ver_info, _ = self._public_version()
                app_ver = str(ver_info.get("appVersion") or "").strip()
                app_hash = str(ver_info.get("appHash") or "").strip()
                if not app_ver or not app_hash:
                    raise RuntimeError("请先同步日服公开数据后再下载资源")
                self.cookie_app_version = app_ver
                self.cookie_app_hash = app_hash
                if not self.version_info.get("appHash"):
                    self.version_info = {**self.version_info, "appVersion": app_ver, "appHash": app_hash}
            self.cookie = _http_post_cookie(app_ver, app_hash)
            self.cookie_ts = time.time()

    def bundle_exists(self, bundle_name: str) -> bool:
        if not self.asset_index:
            return True
        return bundle_name in self.asset_index

    def _find_in_resekai(self, bundle_name: str) -> Path | None:
        cur_entry = self.asset_index.get(bundle_name)
        for bundles_dir, idx in self.resekai_indexes:
            entry = idx.get(bundle_name)
            if not entry:
                continue
            if cur_entry and entry.get("hash") and cur_entry.get("hash") and entry.get("hash") != cur_entry.get("hash"):
                continue
            h = entry.get("hash") or f"{int(entry.get('crc') or 0):08x}"
            cdir = entry.get("cacheDirectoryName") or ""
            cname = entry.get("cacheFileName") or ""
            if not cname:
                continue
            cand = bundles_dir / cdir / f"{cname}.{h}" if cdir else bundles_dir / f"{cname}.{h}"
            if cand.is_file():
                return cand
        return None

    def _bundle_lock(self, bundle_name: str) -> threading.Lock:
        with self._download_locks_guard:
            lock = self._download_locks.get(bundle_name)
            if lock is None:
                lock = threading.Lock()
                self._download_locks[bundle_name] = lock
            return lock

    def _bundle_cache_path(self, bundle_name: str) -> Path:
        entry = self.asset_index.get(bundle_name)
        cache_key = hashlib.sha256(f"{bundle_name}|{entry.get('hash', '') if entry else ''}".encode()).hexdigest()
        return self.bundles_root / cache_key

    def is_bundle_cached_locally(self, bundle_name: str) -> bool:
        if not bundle_name:
            return False
        if self.mode == "local" and self.local_snapshot_dir:
            key = hashlib.sha256(bundle_name.encode()).hexdigest()
            if (self.local_snapshot_dir / "assets" / key).is_file():
                return True
            if bundle_name in self.local_reusable and self.local_reusable[bundle_name].is_file():
                return True
        if self._bundle_cache_path(bundle_name).is_file():
            return True
        return self._find_in_resekai(bundle_name) is not None

    def _cdn_get(self, url: str, cookie: str, timeout: int = 45) -> bytes:
        if _http_get is not _DEFAULT_HTTP_GET or urllib.request.getproxies():
            return _http_get(url, headers={"Cookie": cookie}, timeout=timeout)
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        req_path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        conns: dict[tuple[str, int, str], http.client.HTTPConnection] | None = getattr(self._tls, "conns", None)
        if conns is None:
            conns = {}
            self._tls.conns = conns
        key = (host, port, parsed.scheme)
        conn = conns.get(key)
        if conn is None:
            conn = (
                http.client.HTTPSConnection(host, port, timeout=timeout)
                if parsed.scheme == "https"
                else http.client.HTTPConnection(host, port, timeout=timeout)
            )
            conns[key] = conn
        try:
            conn.request("GET", req_path, headers={"User-Agent": USER_AGENT, "Cookie": cookie, "Connection": "keep-alive"})
            resp = conn.getresponse()
            body = resp.read()
            if resp.status >= 400:
                raise urllib.error.HTTPError(url, resp.status, resp.reason, resp.headers, None)
            return body
        except urllib.error.HTTPError:
            raise
        except Exception:
            try:
                conn.close()
            except Exception:
                pass
            conns.pop(key, None)
            raise

    def get_bundle_bytes(self, bundle_name: str) -> bytes:
        """Resolve bundle from local caches first, falling back to official CDN download."""
        if not bundle_name:
            raise ValueError("Empty bundle name")

        # 1. Local snapshot cache
        if self.mode == "local" and self.local_snapshot_dir:
            key = hashlib.sha256(bundle_name.encode()).hexdigest()
            p = self.local_snapshot_dir / "assets" / key
            if p.is_file():
                return p.read_bytes()
            if bundle_name in self.local_reusable and self.local_reusable[bundle_name].is_file():
                return self.local_reusable[bundle_name].read_bytes()

        # 2. Local bundle cache (versioned by manifest hash when known)
        cached_path = self._bundle_cache_path(bundle_name)
        if cached_path.is_file():
            return cached_path.read_bytes()

        # 3. Optional shared cache reuse
        resekai_path = self._find_in_resekai(bundle_name)
        if resekai_path is not None:
            return resekai_path.read_bytes()

        # 4. Download from official CDN (serialized per bundle, Keep-Alive + transient retry)
        if not self.asset_base_url:
            raise RuntimeError(f"资源尚未同步，无法下载 {bundle_name}")
        if self.asset_index and bundle_name not in self.asset_index:
            raise FileNotFoundError(f"资源清单中不存在 {bundle_name}")

        with self._bundle_lock(bundle_name):
            if cached_path.is_file():
                return cached_path.read_bytes()
            url = self.asset_base_url.rstrip("/") + "/" + bundle_name.lstrip("/")
            last_was_403 = False
            for attempt in range(3):
                previous_ts = self.cookie_ts
                self._ensure_cookie(force=last_was_403)
                if self.cookie_ts != previous_ts:
                    with self._cookie_lock:
                        self._save_session_to_disk()
                last_was_403 = False
                try:
                    raw = self._cdn_get(url, self.cookie, timeout=45)
                    self._write_bytes_atomic(cached_path, raw)
                    return raw
                except urllib.error.HTTPError as err:
                    if err.code == 403 and attempt < 2:
                        last_was_403 = True
                        continue
                    raise RuntimeError(f"下载资源 {bundle_name} 失败：HTTP {err.code}") from err
                except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as err:
                    if attempt < 2:
                        time.sleep(0.25 * (attempt + 1))
                        continue
                    raise RuntimeError(f"下载资源 {bundle_name} 失败：{err}") from err
        raise RuntimeError(f"下载资源 {bundle_name} 失败")

    def status(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "ready": bool(self.master.get("systemLive2ds")),
            "acceptsEncodedVideo": True,
            "needsResourceSync": self.mode == "public" and not self.asset_base_url,
            "dataVersion": self.version_info.get("dataVersion", ""),
            "assetVersion": self.version_info.get("assetVersion", ""),
            "appVersion": self.version_info.get("appVersion", ""),
            "hasLocalServer": self.has_local_server(),
            "localServerDir": str(self.local_server_dir) if self.local_server_dir else "",
            "bundleCount": len(self.asset_index),
        }
