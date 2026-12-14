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
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from pjsk_crypto import decode_packed
from unpacker import _write_bytes_atomic

MASTER_MIRRORS = [
    "https://metadata.pjsk.moe/jp/",
    "https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main/",
    "https://ghfast.top/https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main/",
    "https://gh-proxy.com/https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main/",
]
SIGNED_COOKIE_URL = "https://issue.sekai.colorfulpalette.org/api/signature"
APP_INFO_URL_FMT = "https://game-version.sekai.colorfulpalette.org/{app_version}/{app_hash}"
NEEDED_TABLES = ("systemLive2ds", "gameCharacters", "character2ds", "costume2ds")
USER_AGENT = "UnityPlayer/2022.3.62f2 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)"
RESEKAI_SHARED_DIRS: list[Path] = [Path(p.strip()) for p in os.environ.get("ALLEGRO_VOICE_RESEKAI_DIRS", "").split(os.pathsep) if p.strip()]
_RELEVANT_PREFIXES = ("live2d/model/", "live2d/motion/", "sound/system_live2d/voice/", "area/", "worldmap/", "character_archive/")


def _http_get(url: str, headers: dict[str, str] | None = None, timeout: int = 20) -> bytes:
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Encoding": "gzip", **(headers or {})}), timeout=timeout) as resp:
        raw = resp.read()
        return gzip.decompress(raw) if (resp.headers.get("Content-Encoding") or "").strip().lower() == "gzip" else raw


_DEFAULT_HTTP_GET = _http_get


def _http_post_cookie(app_version: str, app_hash: str, timeout: int = 15) -> str:
    headers = {
        "User-Agent": USER_AGENT, "Accept": "application/octet-stream", "Content-Type": "application/octet-stream",
        "X-App-Version": app_version, "X-App-Hash": app_hash, "X-OS": "android", "X-Platform": "Android",
    }
    with urllib.request.urlopen(urllib.request.Request(SIGNED_COOKIE_URL, data=b"", method="POST", headers=headers), timeout=timeout) as resp:
        joined = "; ".join(resp.headers.get_all("Set-Cookie") or [])
        cf_parts = [s.strip() for s in joined.replace(",", ";").split(";") if s.strip().startswith("CloudFront-")]
        return "; ".join(cf_parts) if cf_parts else joined


def _decode_bundles(path: Path) -> dict[str, dict[str, Any]] | None:
    try:
        decoded = decode_packed(path.read_bytes())
        return decoded["bundles"] if isinstance(decoded, dict) and isinstance(decoded.get("bundles"), dict) else None
    except Exception:
        return None


class SourceManager:
    """Handles public JP sync, local snapshot reading, and optional shared cache reuse."""

    def __init__(self, cache_dir: str | Path, local_server_dir: str | Path | None = None):
        self.cache_dir = Path(cache_dir)
        self.master_root, self.manifest_root, self.bundles_root = self.cache_dir / "master", self.cache_dir / "manifest", self.cache_dir / "bundles"
        for d in (self.cache_dir, self.master_root, self.manifest_root, self.bundles_root):
            d.mkdir(parents=True, exist_ok=True)
        self.preference_file, self.check_file, self.session_file = self.cache_dir / "voice-source.json", self.cache_dir / "voice-check.json", self.cache_dir / "session.json"

        self.local_server_dir: Path | None = Path(local_server_dir) if local_server_dir else None
        self.mode = "public"
        self.version_info: dict[str, Any] = {}
        self.app_info: dict[str, Any] = {}
        self.master: dict[str, list[dict[str, Any]]] = {}
        self._asset_index: dict[str, dict[str, Any]] = {}
        self._bundle_names: frozenset[str] = frozenset()
        self._bundle_hashes: dict[str, str] = {}
        self._model_bundles: frozenset[str] = frozenset()
        self._motion_bundles: frozenset[str] = frozenset()
        self._bundle_path_cache: dict[str, Path] = {}
        self._sha256_to_bundle: dict[str, str] | None = None
        self.asset_base_url = self.cookie = self.cookie_app_version = self.cookie_app_hash = self.public_asset_base_url = ""
        self.cookie_ts = 0.0
        self.public_version_info: dict[str, Any] = {}
        self.local_snapshot_dir: Path | None = None
        self._local_reusable: dict[str, Path] | None = None
        self._reusable_lock, self._cookie_lock, self._download_locks_guard = threading.Lock(), threading.Lock(), threading.Lock()
        self._download_locks: dict[str, threading.Lock] = {}
        self._tls = threading.local()
        self.resekai_indexes: list[tuple[Path, dict[str, dict[str, Any]]]] = []
        self._load_session_from_disk()
        self._index_resekai_caches()

    @property
    def asset_index(self) -> dict[str, dict[str, Any]]:
        return self._asset_index

    @asset_index.setter
    def asset_index(self, bundles: dict[str, dict[str, Any]]) -> None:
        self._asset_index = bundles or {}
        names = frozenset(self._asset_index)
        self._bundle_names = names
        self._bundle_hashes = {k: (v.get("hash") or "") for k, v in self._asset_index.items()}
        self._model_bundles = frozenset(k for k in names if k.startswith("live2d/model/"))
        self._motion_bundles = frozenset(k for k in names if k.startswith("live2d/motion/"))
        self._bundle_path_cache.clear()
        self._sha256_to_bundle = None

    def clone_for_sync(self, local_server_dir: Path | None = None) -> "SourceManager":
        cloned = SourceManager(self.cache_dir, local_server_dir=local_server_dir if local_server_dir is not None else self.local_server_dir)
        for attr in ("mode", "asset_base_url", "cookie", "cookie_ts", "cookie_app_version", "cookie_app_hash", "public_asset_base_url", "local_snapshot_dir", "master"):
            setattr(cloned, attr, getattr(self, attr))
        for attr in ("version_info", "app_info", "public_version_info"):
            setattr(cloned, attr, dict(getattr(self, attr)))
        cloned.asset_index = self._asset_index
        return cloned

    def _load_session_from_disk(self) -> None:
        if not (data := self._read_json(self.session_file)):
            return
        self.version_info, self.app_info = data.get("version_info") or {}, data.get("app_info") or {}
        self.cookie, self.cookie_ts = data.get("cookie") or "", float(data.get("cookie_ts") or 0.0)
        self.cookie_app_version = data.get("cookie_app_version") or self.version_info.get("appVersion") or ""
        self.cookie_app_hash = data.get("cookie_app_hash") or self.version_info.get("appHash") or ""
        self.public_version_info = data.get("public_version_info") or (dict(self.version_info) if self.version_info.get("dataVersion") else {})
        self.public_asset_base_url = data.get("public_asset_base_url") or data.get("asset_base_url") or ""
        if data.get("asset_base_url"):
            self.asset_base_url = data["asset_base_url"]

    def _save_session_to_disk(self) -> None:
        pub_ver = dict(self.public_version_info) if self.public_version_info else (
            dict(self.version_info) if self.mode == "public" and self.version_info.get("dataVersion") else {}
        )
        pub_base = self.public_asset_base_url or (self.asset_base_url if self.mode == "public" else "")
        self._write_json(self.session_file, {
            "version_info": pub_ver or self.version_info, "app_info": self.app_info, "cookie": self.cookie,
            "cookie_ts": self.cookie_ts, "cookie_app_version": self.cookie_app_version, "cookie_app_hash": self.cookie_app_hash,
            "public_version_info": pub_ver, "public_asset_base_url": pub_base, "asset_base_url": pub_base or self.asset_base_url,
        })

    def _index_resekai_caches(self) -> None:
        self.resekai_indexes = [
            (bundles_dir, bundles)
            for shared in RESEKAI_SHARED_DIRS
            if (manifest_dir := shared / "manifest").is_dir() and (bundles_dir := shared / "bundles").is_dir()
            for b in sorted(manifest_dir.glob("*.bin"), key=lambda p: p.stat().st_mtime, reverse=True)[:2]
            if (bundles := _decode_bundles(b))
        ]

    def has_local_server(self) -> bool:
        return bool(self.local_server_dir and (self.local_server_dir / "active-snapshot.json").is_file())

    def _activate_public(self, master: dict[str, list[dict[str, Any]]], bundles: dict[str, dict[str, Any]] | None) -> bool:
        self.master = master
        if bundles is not None:
            self.asset_index = bundles
        self.mode, self.local_snapshot_dir, self._local_reusable = "public", None, None
        return bool(master.get("systemLive2ds"))

    def load_cached(self) -> bool:
        pref = self._read_json(self.preference_file)
        if pref.get("mode") == "local" and self.local_server_dir and pref.get("root") == str(self.local_server_dir):
            try:
                self._load_snapshot(self._snapshot_path(pref["id"]))
                return True
            except Exception:
                pass
        dv, av = self.version_info.get("dataVersion"), self.version_info.get("assetVersion")
        if dv and (self.master_root / dv / "systemLive2ds.json").is_file():
            bundles = _decode_bundles(self.manifest_root / f"{av}.bin") if av and (self.manifest_root / f"{av}.bin").is_file() else None
            return self._activate_public(self._read_master_dir(self.master_root / dv), bundles)

        for shared in RESEKAI_SHARED_DIRS:
            mroot = shared / "master"
            if not mroot.is_dir():
                continue
            dirs = sorted((d for d in mroot.iterdir() if d.is_dir() and (d / "systemLive2ds.json").is_file()), key=lambda p: p.stat().st_mtime, reverse=True)
            if dirs:
                self.version_info = {**self.version_info, "dataVersion": dirs[0].name}
                return self._activate_public(self._read_master_dir(dirs[0]), self.resekai_indexes[0][1] if self.resekai_indexes else None)
        return False

    @staticmethod
    def _read_master_dir(d: Path) -> dict[str, list[dict[str, Any]]]:
        out: dict[str, list[dict[str, Any]]] = {}
        for t in NEEDED_TABLES:
            try:
                data = json.loads((d / f"{t}.json").read_text(encoding="utf-8"))
                out[t] = data if isinstance(data, list) else []
            except (OSError, ValueError):
                out[t] = []
        return out

    @staticmethod
    def _read_json(path: Path) -> dict[str, Any]:
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    @staticmethod
    def _write_json(path: Path, value: dict[str, Any]) -> None:
        _write_bytes_atomic(path, json.dumps(value, ensure_ascii=False).encode("utf-8"))

    def _snapshot_path(self, name: str) -> Path:
        if not self.local_server_dir:
            raise ValueError("未设置本地数据快照目录")
        if not isinstance(name, str) or not name or name in (".", "..") or Path(name).name != name:
            raise ValueError("本地数据编号无效")
        return self.local_server_dir / "snapshots" / name

    def _active_snapshot(self) -> Path:
        if not self.local_server_dir:
            raise ValueError("未设置本地数据快照目录")
        return self._snapshot_path(self._read_json(self.local_server_dir / "active-snapshot.json").get("id", ""))

    @staticmethod
    def _public_version() -> tuple[dict[str, Any], str]:
        last_err = None
        for base in MASTER_MIRRORS:
            try:
                cand = json.loads(_http_get(base.rstrip("/") + "/versions/current_version.json", timeout=8).decode("utf-8"))
                if cand.get("appVersion") and cand.get("dataVersion") and cand.get("assetVersion"):
                    for key in ("assetVersion", "dataVersion"):
                        if not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._-]*", str(cand[key])):
                            raise ValueError("数据版本无效")
                    return cand, base.rstrip("/")
            except Exception as err:
                last_err = err
        raise RuntimeError(f"无法获取日服最新版本信息：{last_err}")

    def check_voice_updates(self, force: bool = False) -> int:
        old = self._read_json(self.check_file)
        local = self.mode == "local"
        source = str(self.local_snapshot_dir) if local else self.version_info.get("dataVersion")
        current = [self.mode, source]
        if local:
            snapshot = self._active_snapshot()
            candidate = str(snapshot)
        else:
            if not force and old.get("source") == current and 0 <= time.time() - old.get("checked", 0) < 6 * 3600:
                return old["count"]
            version, base = self._public_version()
            candidate = version["dataVersion"]

        if candidate == source:
            count = 0
        elif not force and old.get("source") == current and old.get("candidate") == candidate and "count" in old:
            count = int(old["count"])
        else:
            rows = self._snapshot_tables(snapshot)["systemLive2ds"] if local else json.loads(_http_get(f"{base}/master/systemLive2ds.json", timeout=20))
            if not isinstance(rows, list) or not rows:
                raise ValueError("语音列表暂时不可用")
            known = {r["id"] for r in (self.master.get("systemLive2ds") or []) if r.get("voice")}
            count = len({r["id"] for r in rows if r.get("voice")} - known)
        self._write_json(self.check_file, {"source": current, "candidate": candidate, "checked": time.time(), "count": count})
        return count

    def sync_public(self) -> dict[str, Any]:
        ver_info, win_base = self._public_version()
        self.version_info = ver_info
        dv, av, ah, app_ver, app_hash = ver_info["dataVersion"], ver_info["assetVersion"], ver_info["assetHash"], ver_info["appVersion"], ver_info["appHash"]
        mdir = self.master_root / dv
        mdir.mkdir(parents=True, exist_ok=True)
        missing = [t for t in NEEDED_TABLES if not (mdir / f"{t}.json").is_file()]
        manifest_path = self.manifest_root / f"{av}.bin"
        mirrors = [win_base] + [b.rstrip("/") for b in MASTER_MIRRORS if b.rstrip("/") != win_base]

        def fetch_table(t: str) -> None:
            err = None
            for base in mirrors:
                try:
                    data = _http_get(f"{base}/master/{t}.json", timeout=20)
                    if isinstance(json.loads(data.decode("utf-8")), list):
                        return _write_bytes_atomic(mdir / f"{t}.json", data)
                except Exception as exc:
                    err = exc
            raise RuntimeError(f"下载主数据表 {t} 失败：{err}")

        def ensure_manifest() -> None:
            if self.app_info.get("_appVersion") != app_ver or not self.app_info.get("assetbundleHostHash"):
                info = decode_packed(_http_get(
                    APP_INFO_URL_FMT.format(app_version=app_ver, app_hash=app_hash),
                    headers={"Accept": "application/octet-stream", "X-App-Version": app_ver, "X-App-Hash": app_hash, "X-OS": "android", "X-Platform": "Android"},
                    timeout=12,
                ))
                if not isinstance(info, dict) or not info.get("assetbundleHostHash"):
                    raise RuntimeError("解析应用资源域名失败")
                info["_appVersion"] = app_ver
                self.app_info = info
            profile = self.app_info.get("profile") or ver_info.get("systemProfile") or "production"
            host_hash = self.app_info["assetbundleHostHash"]
            self.asset_base_url = f"https://{profile}-{host_hash}-assetbundle.sekai.colorfulpalette.org/{av}/{ah}/android/"
            if manifest_path.is_file():
                return
            for shared in RESEKAI_SHARED_DIRS:
                if (cand := shared / "manifest" / f"{av}.bin").is_file():
                    return _write_bytes_atomic(manifest_path, cand.read_bytes())
            self._ensure_cookie(force=True)
            info_url = f"https://{profile}-{host_hash}-assetbundle-info.sekai.colorfulpalette.org/api/version/{av}/{ah}/os/android"
            _write_bytes_atomic(manifest_path, _http_get(info_url, headers={"Cookie": self.cookie, "Accept": "application/octet-stream"}, timeout=90))

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_man = pool.submit(ensure_manifest)
            if missing:
                with ThreadPoolExecutor(max_workers=4) as tpool:
                    list(tpool.map(fetch_table, missing))
            f_man.result()

        master = self._read_master_dir(mdir)
        if not master.get("systemLive2ds"):
            raise ValueError("未读到有效的语音列表")
        self._activate_public(master, _decode_bundles(manifest_path))
        self.cookie_app_version, self.cookie_app_hash = app_ver, app_hash
        self.public_version_info, self.public_asset_base_url = dict(self.version_info), self.asset_base_url
        self._ensure_cookie(force=False)
        self._write_json(self.preference_file, {"mode": "public"})
        self._save_session_to_disk()
        return self.status()

    def load_cached_public(self) -> bool:
        pub = self.public_version_info
        dv, av, base = (pub.get("dataVersion") or "").strip(), (pub.get("assetVersion") or "").strip(), (self.public_asset_base_url or "").strip()
        mdir, manifest_path = self.master_root / dv, self.manifest_root / f"{av}.bin"
        if not (dv and av and base and (mdir / "systemLive2ds.json").is_file() and manifest_path.is_file()):
            return False
        master, bundles = self._read_master_dir(mdir), _decode_bundles(manifest_path)
        if not master.get("systemLive2ds") or bundles is None:
            return False
        self.version_info, self.asset_base_url = dict(pub), base
        self._activate_public(master, bundles)
        self._write_json(self.preference_file, {"mode": "public"})
        return True

    def sync_local_server(self) -> dict[str, Any]:
        snap_dir = self._active_snapshot()
        self._load_snapshot(snap_dir)
        self._write_json(self.preference_file, {"mode": "local", "id": snap_dir.name, "root": str(self.local_server_dir)})
        return self.status()

    def _snapshot_tables(self, snap_dir: Path) -> dict[str, list[dict[str, Any]]]:
        manifest = self._read_json(snap_dir / "manifest.json")
        cached = self.cache_dir / f"snapshot-{hashlib.sha256((str(snap_dir) + json.dumps(manifest)).encode()).hexdigest()}.json"
        if (tables := self._read_json(cached)).get("systemLive2ds"):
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
            if isinstance(decoded := decode_packed(part_path.read_bytes()), dict):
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
        self.master = self._snapshot_tables(snap_dir)
        self.asset_index = _decode_bundles(snap_dir / "asset-index.bin") or {}
        self.asset_base_url = manifest.get("assetBase") or ""
        self.version_info = {
            "appVersion": version.get("appVersion", ""), "appHash": version.get("appHash") or self.cookie_app_hash,
            "dataVersion": version.get("dataVersion", ""), "assetVersion": version.get("assetVersion", ""), "assetHash": version.get("assetHash", ""),
        }
        self.mode, self.local_snapshot_dir, self._local_reusable = "local", snap_dir, None

    @property
    def local_reusable(self) -> dict[str, Path]:
        with self._reusable_lock:
            if self._local_reusable is None:
                self._local_reusable = self._scan_local_reusable_snapshots(self.local_snapshot_dir) if self.local_snapshot_dir else {}
            return self._local_reusable

    def _scan_local_reusable_snapshots(self, current_dir: Path) -> dict[str, Path]:
        reusable: dict[str, Path] = {}
        sha256 = hashlib.sha256
        relevant_map: dict[str, str] | None = None
        for folder in sorted(current_dir.parent.glob("*"), reverse=True):
            assets_dir = folder / "assets"
            if folder == current_dir or not assets_dir.is_dir():
                continue
            cached_files = [f.name for f in os.scandir(assets_dir) if f.is_file()]
            if not cached_files or not (prev := _decode_bundles(folder / "asset-index.bin")):
                continue
            if relevant_map is None:
                relevant_map = {sha256(b.encode()).hexdigest(): b for b in self._bundle_names if b.startswith(_RELEVANT_PREFIXES)}
            for key in cached_files:
                bname = relevant_map.get(key)
                if not bname:
                    if self._sha256_to_bundle is None:
                        self._sha256_to_bundle = {sha256(b.encode()).hexdigest(): b for b in self._bundle_names}
                    bname = self._sha256_to_bundle.get(key)
                if not bname or bname in reusable:
                    continue
                entry, cur = prev.get(bname), self._asset_index.get(bname)
                if entry and cur and all(entry.get(k) == cur.get(k) for k in ("hash", "crc", "fileSize")):
                    reusable[bname] = assets_dir / key
        return reusable

    def _ensure_cookie(self, force: bool = False) -> None:
        with self._cookie_lock:
            if not force and self.cookie and (time.time() - self.cookie_ts) < 3600 * 2.5:
                return
            app_ver = (self.version_info.get("appVersion") or self.cookie_app_version or "").strip()
            app_hash = (self.version_info.get("appHash") or self.cookie_app_hash or "").strip()
            if not app_ver or not app_hash:
                ver_info, _ = self._public_version()
                app_ver, app_hash = str(ver_info.get("appVersion") or "").strip(), str(ver_info.get("appHash") or "").strip()
                if not app_ver or not app_hash:
                    raise RuntimeError("请先同步日服公开数据后再下载资源")
                self.cookie_app_version, self.cookie_app_hash = app_ver, app_hash
                if not self.version_info.get("appHash"):
                    self.version_info = {**self.version_info, "appVersion": app_ver, "appHash": app_hash}
            self.cookie, self.cookie_ts = _http_post_cookie(app_ver, app_hash), time.time()

    def bundle_exists(self, bundle_name: str) -> bool:
        if not self._bundle_names:
            return True
        if bundle_name.startswith("live2d/model/"):
            return bundle_name in self._model_bundles
        if bundle_name.startswith("live2d/motion/"):
            return bundle_name in self._motion_bundles
        return bundle_name in self._bundle_names

    def _find_in_resekai(self, bundle_name: str) -> Path | None:
        cur_hash = self._bundle_hashes.get(bundle_name, "")
        for bundles_dir, idx in self.resekai_indexes:
            entry = idx.get(bundle_name)
            if not entry or (cur_hash and entry.get("hash") and entry["hash"] != cur_hash) or not (cname := entry.get("cacheFileName") or ""):
                continue
            h, cdir = entry.get("hash") or f"{int(entry.get('crc') or 0):08x}", entry.get("cacheDirectoryName") or ""
            cand = bundles_dir / cdir / f"{cname}.{h}" if cdir else bundles_dir / f"{cname}.{h}"
            if cand.is_file():
                return cand
        return None

    def _bundle_cache_path(self, bundle_name: str) -> Path:
        if cached := self._bundle_path_cache.get(bundle_name):
            return cached
        path = self._bundle_path_cache[bundle_name] = self.bundles_root / hashlib.sha256(f"{bundle_name}|{self._bundle_hashes.get(bundle_name, '')}".encode()).hexdigest()
        return path

    def _find_cached_bundle_path(self, bundle_name: str) -> Path | None:
        if self.mode == "local" and self.local_snapshot_dir:
            if (p := self.local_snapshot_dir / "assets" / hashlib.sha256(bundle_name.encode()).hexdigest()).is_file():
                return p
            if (rp := self.local_reusable.get(bundle_name)) and rp.is_file():
                return rp
        return cp if (cp := self._bundle_cache_path(bundle_name)).is_file() else self._find_in_resekai(bundle_name)

    def is_bundle_cached_locally(self, bundle_name: str) -> bool:
        return bool(bundle_name and self._find_cached_bundle_path(bundle_name) is not None)

    def _cdn_get(self, url: str, cookie: str, timeout: int = 45) -> bytes:
        if _http_get is not _DEFAULT_HTTP_GET or urllib.request.getproxies():
            return _http_get(url, headers={"Cookie": cookie}, timeout=timeout)
        parsed = urlsplit(url)
        host, port = parsed.hostname or "", parsed.port or (443 if parsed.scheme == "https" else 80)
        req_path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        conns = getattr(self._tls, "conns", None)
        if conns is None:
            conns = self._tls.conns = {}
        key = (host, port, parsed.scheme)
        if (conn := conns.get(key)) is None:
            conn = conns[key] = (http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection)(host, port, timeout=timeout)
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
        if not bundle_name:
            raise ValueError("Empty bundle name")
        if local := self._find_cached_bundle_path(bundle_name):
            return local.read_bytes()
        if not self.asset_base_url:
            raise RuntimeError(f"资源尚未同步，无法下载 {bundle_name}")
        if self._bundle_names and bundle_name not in self._bundle_names:
            raise FileNotFoundError(f"资源清单中不存在 {bundle_name}")

        cached_path = self._bundle_cache_path(bundle_name)
        with self._download_locks_guard:
            lock = self._download_locks.setdefault(bundle_name, threading.Lock())
        with lock:
            if cached_path.is_file():
                return cached_path.read_bytes()
            url = self.asset_base_url.rstrip("/") + "/" + bundle_name.lstrip("/")
            last_403 = False
            for attempt in range(3):
                prev_ts = self.cookie_ts
                self._ensure_cookie(force=last_403)
                if self.cookie_ts != prev_ts:
                    with self._cookie_lock:
                        self._save_session_to_disk()
                last_403 = False
                try:
                    raw = self._cdn_get(url, self.cookie, timeout=45)
                    _write_bytes_atomic(cached_path, raw)
                    return raw
                except urllib.error.HTTPError as err:
                    if err.code == 403 and attempt < 2:
                        last_403 = True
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
            "mode": self.mode, "ready": bool(self.master.get("systemLive2ds")), "acceptsEncodedVideo": True,
            "needsResourceSync": self.mode == "public" and not self.asset_base_url,
            "dataVersion": self.version_info.get("dataVersion", ""), "assetVersion": self.version_info.get("assetVersion", ""),
            "appVersion": self.version_info.get("appVersion", ""), "hasLocalServer": self.has_local_server(),
            "localServerDir": str(self.local_server_dir) if self.local_server_dir else "", "bundleCount": len(self._asset_index),
        }
