"""Streaming FFmpeg video exporter for MP4, Transparent WebM (VP9), and Transparent MOV (ProRes 4444)."""
from __future__ import annotations

from functools import lru_cache
import os
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

H264_OPTIONS = {
    "h264_nvenc": ["-preset", "p4", "-cq", "18", "-b:v", "0"],
    "h264_qsv": ["-preset", "fast", "-global_quality", "18"],
    "h264_amf": ["-quality", "balanced", "-rc", "cqp", "-qp_i", "18", "-qp_p", "20"],
    "libx264": ["-preset", "veryfast", "-crf", "16", "-threads", "4"],
}
_FORMAT_TAIL = {
    "webm_alpha": ("format=yuva420p", ["-c:v", "libvpx-vp9", "-crf", "24", "-b:v", "0", "-pix_fmt", "yuva420p", "-metadata:s:v:0", "alpha_mode=1", "-row-mt", "1", "-auto-alt-ref", "0", "-c:a", "libopus", "-b:a", "160k"]),
    "mov_alpha": ("format=yuva444p10le", ["-c:v", "prores_ks", "-profile:v", "4", "-alpha_bits", "16", "-c:a", "pcm_s16le"]),
}


def find_ffmpeg(custom_path: str | None = None) -> str:
    exe = "ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"
    base = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
    candidates: list[Path] = []
    if custom_path and str(custom_path).strip():
        candidates.append(Path(str(custom_path).strip()))
    candidates.extend(Path(v) for k in ("ALLEGRO_VOICE_FFMPEG", "FFMPEG_PATH") if (v := os.environ.get(k, "").strip()))
    candidates.extend((base / "bin" / exe, base / exe))
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    if found := shutil.which("ffmpeg"):
        return found
    if sys.platform == "win32":
        win_cands = [Path(r"C:\ffmpeg\bin\ffmpeg.exe")]
        if local_app := os.environ.get("LOCALAPPDATA", "").strip():
            win_cands.append(Path(local_app) / "Microsoft" / "WinGet" / "Links" / "ffmpeg.exe")
        for cand in win_cands:
            if cand.is_file():
                return str(cand)
    raise FileNotFoundError("未找到 FFmpeg。请安装 FFmpeg 并加入系统 PATH（例如运行 winget install Gyan.FFmpeg），或在设置中指定 FFmpeg 可执行文件路径。")


def probe_ffmpeg(custom_path: str | None = None) -> dict[str, Any]:
    try:
        return {"available": True, "path": find_ffmpeg(custom_path)}
    except FileNotFoundError:
        return {"available": False, "path": ""}


@lru_cache(maxsize=16)
def choose_h264(ffmpeg: str, width: int, height: int, fps: int) -> str:
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    for codec, options in H264_OPTIONS.items():
        if codec == "libx264":
            break
        try:
            res = subprocess.run(
                [ffmpeg, "-v", "error", "-f", "lavfi", "-i", f"color=s={width}x{height}:r={fps}",
                 "-frames:v", "2", "-c:v", codec, *options, "-pix_fmt", "yuv420p", "-f", "null", "-"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=6, creationflags=flags,
            )
            if res.returncode == 0:
                return codec
        except (OSError, subprocess.TimeoutExpired):
            continue
    return "libx264"


def _close_stream(stream: Any, flush: bool = False) -> None:
    if not stream:
        return
    try:
        if flush:
            stream.flush()
        stream.close()
    except Exception:
        pass


class ExportJob:
    def __init__(self, job_id: str, proc: subprocess.Popen, output_path: Path, tmp_out: Path, frame_bytes: int):
        self.job_id, self.proc, self.output_path, self.tmp_out = job_id, proc, output_path, tmp_out
        self.frame_bytes, self.started_at, self.frames_written = frame_bytes, time.monotonic(), 0
        self.lock, self.stderr_tail = threading.Lock(), []
        self._stderr_thread = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_thread.start()

    def _drain_stderr(self) -> None:
        if not self.proc.stderr:
            return
        try:
            for line in iter(self.proc.stderr.readline, b""):
                if text := line.decode("utf-8", "replace").strip():
                    self.stderr_tail.append(text)
                    if len(self.stderr_tail) > 40:
                        self.stderr_tail.pop(0)
        except Exception:
            pass


class ExportManager:
    def __init__(self, ffmpeg_path: str | None = None):
        self._jobs: dict[str, ExportJob] = {}
        self._lock = threading.Lock()
        self.ffmpeg_path = (ffmpeg_path or "").strip() or None

    def _pop_job(self, job_id: str) -> ExportJob | None:
        with self._lock:
            return self._jobs.pop(job_id, None)

    @staticmethod
    def _kill_proc(job: ExportJob) -> None:
        try:
            job.proc.terminate()
            job.proc.wait(timeout=5)
        except Exception:
            job.proc.kill()

    def start(
        self, width: int, height: int, fps: int, fmt: str, audio_path: str | Path, output_path: str | Path,
        duration_sec: float, vflip: bool = True, hardware: bool = True, encoded: bool = False, ffmpeg_path: str | None = None,
    ) -> dict[str, Any]:
        if not (16 <= width <= 7680) or not (16 <= height <= 7680):
            raise ValueError("视频分辨率必须在 16×16 到 7680×7680 之间")
        if fmt == "mp4" and (width % 2 or height % 2):
            raise ValueError("MP4 视频的宽度和高度必须为偶数")
        if not (1 <= fps <= 120):
            raise ValueError("帧率必须在 1 到 120 之间")
        if duration_sec <= 0:
            raise ValueError("视频时长必须大于 0")
        if encoded and fmt != "mp4":
            raise ValueError("仅标准视频可直接使用显卡画面")

        ffmpeg = find_ffmpeg(ffmpeg_path or self.ffmpeg_path)
        out = Path(output_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        job_id = uuid.uuid4().hex[:12]
        tmp_out = out.with_name(f".{out.stem}.{job_id}.tmp{out.suffix}")
        tmp_out.unlink(missing_ok=True)
        audio = Path(audio_path)
        if not audio.is_file():
            raise FileNotFoundError(f"未找到语音音频文件：{audio}")

        video_in = ["-f", "h264", "-r", str(fps)] if encoded else ["-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{width}x{height}", "-r", str(fps)]
        cmd = [ffmpeg, "-y", "-loglevel", "error", *video_in, "-i", "pipe:0", "-i", str(audio)]
        vf = ["vflip"] if (vflip and not encoded) else []
        codec = ""

        if fmt == "mp4":
            codec = "copy" if encoded else (choose_h264(ffmpeg, width, height, fps) if hardware else "libx264")
            v_args = ["-c:v", codec, *([] if encoded else [*H264_OPTIONS[codec], "-pix_fmt", "yuv420p"]), "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]
        elif fmt in _FORMAT_TAIL:
            pix_vf, v_args = _FORMAT_TAIL[fmt]
            vf.append(pix_vf)
        else:
            raise ValueError(f"不支持的导出格式：{fmt}")

        if vf:
            cmd += ["-vf", ",".join(vf)]
        cmd += [*v_args, "-af", f"apad=whole_dur={duration_sec:.4f}", "-t", f"{duration_sec:.4f}", str(tmp_out)]

        proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            bufsize=65536 if encoded else width * height * 4 * 2, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        with self._lock:
            self._jobs[job_id] = ExportJob(job_id, proc, out, tmp_out, 0 if encoded else width * height * 4)
        return {"jobId": job_id, "outputPath": str(out), "encoder": codec}

    def write_frames(self, job_id: str, payload: bytes, frames: int = 0) -> dict[str, Any]:
        with self._lock:
            job = self._jobs.get(job_id)
        if not job:
            raise KeyError(f"导出任务不存在或已结束：{job_id}")
        with job.lock:
            if job.proc.poll() is not None:
                err = "\n".join(job.stderr_tail) or f"ffmpeg exited {job.proc.returncode}"
                raise RuntimeError(f"视频编码意外中止：{err}")
            if not job.proc.stdin:
                raise RuntimeError("视频编码通道已关闭")
            job.proc.stdin.write(payload)
            job.frames_written += len(payload) // job.frame_bytes if job.frame_bytes else frames
            return {"framesWritten": job.frames_written}

    def finish(self, job_id: str) -> dict[str, Any]:
        if not (job := self._pop_job(job_id)):
            raise KeyError(f"导出任务不存在或已结束：{job_id}")
        with job.lock:
            _close_stream(job.proc.stdin, flush=True)
            try:
                rc = job.proc.wait(timeout=300)
            except subprocess.TimeoutExpired as exc:
                self._kill_proc(job)
                job.tmp_out.unlink(missing_ok=True)
                raise RuntimeError("视频编码超时，已中止导出") from exc
            finally:
                job._stderr_thread.join(timeout=5)
                _close_stream(job.proc.stderr)
            if rc != 0 or not job.tmp_out.is_file() or job.tmp_out.stat().st_size == 0:
                job.tmp_out.unlink(missing_ok=True)
                err = "\n".join(job.stderr_tail) or f"FFmpeg 退出码 {rc}"
                raise RuntimeError(f"导出视频失败：{err}")
            job.tmp_out.replace(job.output_path)
            return {
                "ok": True, "outputPath": str(job.output_path),
                "bytes": job.output_path.stat().st_size, "frames": job.frames_written,
                "elapsedSec": round(time.monotonic() - job.started_at, 2),
            }

    def cancel(self, job_id: str) -> dict[str, Any]:
        if job := self._pop_job(job_id):
            with job.lock:
                _close_stream(job.proc.stdin)
                self._kill_proc(job)
                _close_stream(job.proc.stderr)
                job.tmp_out.unlink(missing_ok=True)
        return {"ok": True}

    def cancel_all(self) -> None:
        with self._lock:
            job_ids = list(self._jobs.keys())
        for job_id in job_ids:
            try:
                self.cancel(job_id)
            except Exception:
                pass
