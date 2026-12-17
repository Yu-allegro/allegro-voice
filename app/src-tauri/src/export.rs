use crate::{backend::supervise, LockExt, Paths};
use anyhow::{bail, ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{Read, Write},
    os::windows::{
        io::{AsRawHandle, OwnedHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{WaitForSingleObject, CREATE_NO_WINDOW},
};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    width: usize,
    height: usize,
    fps: u32,
    format: String,
    audio_path: PathBuf,
    output_path: PathBuf,
    total_frames: u32,
    hardware: bool,
    encoded_color: Option<VideoColor>,
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum VideoColor {
    Full709,
    Limited709,
    Full601,
    Limited601,
}

impl VideoColor {
    // Keep the H.264 SPS and MP4 colr atom consistent. Stream-copy must not
    // rescale pixels that WebCodecs has already converted to YUV.
    fn apply(self, cmd: &mut Command, stream_copy: bool) {
        let full = matches!(self, Self::Full709 | Self::Full601);
        let (matrix, coefficient) = if matches!(self, Self::Full601 | Self::Limited601) {
            ("smpte170m", 6)
        } else {
            ("bt709", 1)
        };
        cmd.args([
            "-color_range",
            if full { "pc" } else { "tv" },
            "-colorspace",
            matrix,
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
        ]);
        if stream_copy {
            cmd.arg("-bsf:v").arg(format!(
                "h264_metadata=video_full_range_flag={}:colour_primaries=1:transfer_characteristics=1:matrix_coefficients={coefficient}",
                u8::from(full)
            ));
        }
    }
}

// WebGL readback is full-range RGBA. Explicitly convert as well as tag it.
fn raw_filter(pixel_format: &str) -> String {
    // Alpha readback is already top-down on both GPU and CPU.
    let flip = if pixel_format == "yuv420p" {
        "vflip,"
    } else {
        ""
    };
    format!("{flip}scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format={pixel_format},setparams=range=limited:colorspace=bt709:color_primaries=bt709:color_trc=bt709")
}
// Keep the large-frame memory ceiling. Amortize WebView round trips for
// small raw frames using two slots of at most 1 MiB each.
fn shared_stride(bytes: usize) -> usize {
    bytes * (1_048_576 / bytes.max(1)).clamp(1, 4)
}

struct Job {
    child: Child,
    shared: Option<crate::shared::Frames>,
    start: Instant,
    tmp: PathBuf,
    out: PathBuf,
    frame_bytes: usize,
    frames: usize,
    expected: usize,
    log: Option<thread::JoinHandle<String>>,
}
impl Drop for Job {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_file(&self.tmp);
    }
}
// Keep the kill-on-close handle reachable while a writer or finisher blocks.
struct Active {
    id: String,
    _guard: OwnedHandle,
    job: Arc<Mutex<Option<Job>>>,
}
type Encoder = (&'static str, &'static [&'static str]);
type ProbeKey = (PathBuf, String, String);
#[derive(Default)]
pub struct Exports {
    active_job: Mutex<Option<Active>>,
    encoders: Mutex<std::collections::HashMap<ProbeKey, Encoder>>,
}
pub fn ffmpeg(path: &str) -> Option<PathBuf> {
    if !path.trim().is_empty() {
        let p = PathBuf::from(path.trim());
        return (p.is_absolute() && p.is_file() && p.extension()?.eq_ignore_ascii_case("exe"))
            .then_some(p);
    }
    env::split_paths(&env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|p| p.join("ffmpeg.exe"))
        .find(|p| p.is_file())
}
fn cmd(p: &Path) -> Command {
    let mut c = Command::new(p);
    c.creation_flags(CREATE_NO_WINDOW)
        .args(["-hide_banner", "-loglevel", "error", "-nostdin"])
        .stdout(Stdio::null());
    c
}
fn encoder(exe: &Path, size: &str, fps: &str, hardware: bool) -> Encoder {
    if hardware {
        for (name, opts) in [
            (
                "h264_nvenc",
                &["-preset", "p4", "-cq", "18", "-b:v", "0"][..],
            ),
            ("h264_qsv", &["-preset", "fast", "-global_quality", "18"]),
            (
                "h264_amf",
                &[
                    "-quality", "balanced", "-rc", "cqp", "-qp_i", "18", "-qp_p", "20",
                ],
            ),
        ] {
            let Ok(mut probe) = cmd(exe)
                .args([
                    "-f",
                    "lavfi",
                    "-i",
                    &format!("color=s={size}:r={fps}"),
                    "-frames:v",
                    "2",
                    "-c:v",
                    name,
                ])
                .args(opts)
                .args(["-pix_fmt", "yuv420p", "-f", "null", "-"])
                .stderr(Stdio::null())
                .spawn()
            else {
                continue;
            };
            let now = Instant::now();
            while now.elapsed() < Duration::from_secs(6) {
                if let Ok(Some(code)) = probe.try_wait() {
                    if code.success() {
                        return (name, opts);
                    }
                    break;
                }
                thread::sleep(Duration::from_millis(25))
            }
            let _ = probe.kill();
            let _ = probe.wait();
        }
    }
    (
        "libx264",
        &["-preset", "veryfast", "-crf", "16", "-threads", "0"],
    )
}
impl Exports {
    pub fn temporary(&self, out: &Path, clean: bool) -> Result<usize> {
        let pattern = regex::Regex::new(r"^\.voice-[a-f0-9]{16}\.tmp\.(mp4|webm|mov)$")?;
        let slot = self.active_job.acquire();
        ensure!(!clean || slot.is_none(), "导出期间无法清理临时文件");
        let mut removed = 0;
        for entry in fs::read_dir(out)? {
            let entry = entry?;
            if entry.file_type()?.is_file()
                && pattern.is_match(&entry.file_name().to_string_lossy())
            {
                if clean {
                    fs::remove_file(entry.path())?;
                }
                removed += 1;
            }
        }
        Ok(removed)
    }
    pub fn active(&self) -> bool {
        self.active_job.acquire().is_some()
    }
    fn encoder(&self, exe: &Path, size: &str, fps: &str, hardware: bool) -> Encoder {
        if !hardware {
            return encoder(exe, size, fps, false);
        }
        let key = (exe.to_owned(), size.to_owned(), fps.to_owned());
        if let Some(found) = self.encoders.acquire().get(&key) {
            return *found;
        }
        let result = encoder(exe, size, fps, true);
        self.encoders.acquire().insert(key, result);
        result
    }
    pub fn start(&self, paths: &Paths, opt: Options) -> Result<Value> {
        ensure!(!self.active(), "已有导出任务");
        ensure!(!crate::update::installing(), "正在更新，请重启后再导出");
        let cfg = paths.load().map_err(anyhow::Error::msg)?;
        let exe = ffmpeg(&cfg.ffmpeg_path).context("未找到 FFmpeg，请在设置中指定路径")?;
        let (w, h) = (opt.width, opt.height);
        ensure!(
            (16..=7680).contains(&w)
                && (16..=7680).contains(&h)
                && (1..=120).contains(&opt.fps)
                && opt.total_frames > 0,
            "画面参数无效"
        );
        let ext = match opt.format.as_str() {
            "mp4" => "mp4",
            "webm_alpha" => "webm",
            "mov_alpha" => "mov",
            _ => bail!("不支持的视频格式"),
        };
        ensure!(opt.encoded_color.is_none() || ext == "mp4", "不支持的编码");
        ensure!(
            ext != "mp4" || (w % 2 == 0 && h % 2 == 0),
            "MP4 需要偶数尺寸"
        );
        let audio = opt.audio_path.canonicalize()?;
        ensure!(
            audio.starts_with(
                paths
                    .data
                    .join("data-cache/unpacked/voices")
                    .canonicalize()?
            ) && audio.extension().is_some_and(|s| s == "wav"),
            "无效的语音路径"
        );
        let out = opt.output_path;
        ensure!(
            out.extension().is_some_and(|v| v == ext) && out.is_absolute(),
            "导出路径无效"
        );
        let dir = out.parent().context("无输出目录")?;
        paths.check_output(dir)?;
        let id = format!(
            "{:016x}",
            getrandom::u64().map_err(|e| anyhow::anyhow!(e.to_string()))?
        );
        let tmp = dir.join(format!(".voice-{id}.tmp.{ext}"));
        let size = format!("{w}x{h}");
        let fps = opt.fps.to_string();
        let mut c = cmd(&exe);
        c.arg("-n");
        if opt.encoded_color.is_some() {
            c.args(["-f", "h264"]);
        } else {
            c.args(["-f", "rawvideo", "-pix_fmt", "rgba", "-s", &size]);
        }
        c.args(["-r", &fps, "-i", "pipe:0", "-i"]).arg(&audio);
        let mut codec = "";
        match ext {
            "mp4" => {
                if opt.encoded_color.is_some() {
                    codec = "copy";
                    c.args(["-c:v", "copy"]);
                } else {
                    let (name, opts) = self.encoder(&exe, &size, &fps, opt.hardware);
                    codec = name;
                    c.args(["-vf", &raw_filter("yuv420p"), "-c:v", name])
                        .args(opts)
                        .args(["-pix_fmt", "yuv420p"]);
                }
                c.args([
                    "-c:a",
                    "aac",
                    "-b:a",
                    "192k",
                    "-movflags",
                    "+faststart+write_colr",
                ]);
            }
            "mov" => {
                c.args([
                    "-vf",
                    &raw_filter("yuva444p10le"),
                    "-c:v",
                    "prores_ks",
                    "-profile:v",
                    "4",
                    "-alpha_bits",
                    "16",
                    "-c:a",
                    "pcm_s16le",
                ]);
            }
            _ => {
                c.args([
                    "-vf",
                    &raw_filter("yuva420p"),
                    "-c:v",
                    "libvpx-vp9",
                    "-deadline",
                    "good",
                    "-cpu-used",
                    "2",
                    "-crf",
                    "24",
                    "-b:v",
                    "0",
                    "-pix_fmt",
                    "yuva420p",
                    "-metadata:s:v:0",
                    "alpha_mode=1",
                    "-row-mt",
                    "1",
                    "-auto-alt-ref",
                    "0",
                    "-c:a",
                    "libopus",
                    "-b:a",
                    "160k",
                ]);
            }
        }
        opt.encoded_color
            .unwrap_or(VideoColor::Limited709)
            .apply(&mut c, opt.encoded_color.is_some());
        let rate = if ext == "webm" {
            48000
        } else {
            hound::WavReader::open(&audio)
                .context("无法读取语音，请重新缓存")?
                .spec()
                .sample_rate
        };
        let samples = (u64::from(opt.total_frames) * u64::from(rate) + u64::from(opt.fps / 2))
            / u64::from(opt.fps);
        // MP4 edit lists use the movie clock. The 1 kHz default can truncate
        // AAC by 29 samples at 44.1 kHz, even when the filter count is exact.
        if ext != "webm" {
            c.arg("-movie_timescale").arg(rate.to_string());
        }
        let mut slot = self.active_job.acquire();
        ensure!(slot.is_none(), "已有导出任务");
        ensure!(!crate::update::installing(), "正在更新，请重启后再导出");
        let mut child = c
            .args([
                "-af",
                &format!("aresample={rate},apad=whole_len={samples},atrim=end_sample={samples}"),
            ])
            .arg(&tmp)
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let guard = supervise(&child).inspect_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
            let _ = fs::remove_file(&tmp);
        })?;
        let mut pipe = child.stderr.take().unwrap();
        let log = thread::spawn(move || {
            let mut tail = Vec::new();
            let mut b = [0; 2048];
            while let Ok(n) = pipe.read(&mut b) {
                if n == 0 {
                    break;
                }
                tail.extend_from_slice(&b[..n]);
                if tail.len() > 8192 {
                    tail.drain(..tail.len() - 8192);
                }
            }
            String::from_utf8_lossy(&tail).to_string()
        });
        let status = json!({"jobId":id,"encoder":codec,"outputPath":out,
            "sharedStride":shared_stride(w * h * 4)});
        let job = Job {
            child,
            shared: None,
            log: Some(log),
            out,
            tmp,
            start: Instant::now(),
            frames: 0,
            expected: opt.total_frames as usize,
            frame_bytes: if opt.encoded_color.is_some() {
                0
            } else {
                w * h * 4
            },
        };
        *slot = Some(Active {
            id,
            _guard: guard,
            job: Arc::new(Mutex::new(Some(job))),
        });
        Ok(status)
    }
    fn job(&self, id: &str) -> Result<Arc<Mutex<Option<Job>>>> {
        self.active_job
            .acquire()
            .as_ref()
            .filter(|j| j.id == id)
            .map(|j| j.job.clone())
            .context("导出任务已结束")
    }
    pub fn push_shared(&self, id: &str, frame: usize) -> Result<()> {
        let job = self.job(id)?;
        let mut lock = job.acquire();
        let j = lock.as_mut().context("导出任务已结束")?;
        ensure!(
            frame == j.frames && frame < j.expected,
            "帧顺序错误，请重新导出"
        );
        let shared = j.shared.as_ref().context("未分配共享帧")?;
        let per_slot = shared_stride(j.frame_bytes) / j.frame_bytes;
        let count = per_slot.min(j.expected - frame);
        shared
            .write(
                j.child.stdin.as_mut().context("编码器已关闭")?,
                frame / per_slot,
                count * j.frame_bytes,
            )
            .context("FFmpeg 写入失败，请检查磁盘空间和编码器")?;
        j.frames += count;
        Ok(())
    }
    fn push(&self, id: &str, bytes: &[u8], first: usize, count: usize) -> Result<()> {
        let job = self.job(id)?;
        let mut lock = job.acquire();
        let j = lock.as_mut().context("导出任务已结束")?;
        ensure!(
            first == j.frames
                && !bytes.is_empty()
                && count != 0
                && count <= j.expected - j.frames
                && (j.frame_bytes == 0 || bytes.len() == j.frame_bytes * count),
            "视频帧顺序错误或数据不完整，请重新导出"
        );
        j.child
            .stdin
            .as_mut()
            .context("编码器已关闭")?
            .write_all(bytes)
            .context("FFmpeg 写入失败，请检查磁盘空间和编码器")?;
        j.frames += count;
        Ok(())
    }
    pub fn finish(&self, id: &str) -> Result<Value> {
        let job = self.job(id)?;
        let mut j = job.acquire().take().context("导出任务已结束")?;
        let result = self.finalize(id, &mut j);
        self.cancel(Some(id));
        result
    }
    fn finalize(&self, id: &str, j: &mut Job) -> Result<Value> {
        ensure!(j.frames == j.expected, "帧数不匹配，已放弃写入");
        drop(j.child.stdin.take());
        // SAFETY: j owns the process handle until wait returns. Cancellation
        // terminates the process via its job object, which also signals this wait.
        match unsafe { WaitForSingleObject(j.child.as_raw_handle(), 300_000) } {
            WAIT_OBJECT_0 => {}
            WAIT_TIMEOUT => bail!("编码超时"),
            _ => return Err(std::io::Error::last_os_error().into()),
        }
        let status = j.child.wait()?;
        let error = j.log.take().unwrap().join().unwrap_or_default();
        ensure!(
            status.success() && j.tmp.metadata()?.len() > 0,
            "编码失败 {error}"
        );
        let size = j.tmp.metadata()?.len();
        // Cancel and publication are serialized. A canceled or replaced job
        // can never publish, even if FFmpeg already exited successfully.
        let mut slot = self.active_job.acquire();
        ensure!(slot.as_ref().is_some_and(|s| s.id == id), "已取消导出");
        fs::rename(&j.tmp, &j.out).with_context(|| {
            format!(
                "无法保存 {}，请关闭占用该文件的程序并检查目录权限",
                j.out.display()
            )
        })?;
        *slot = None;
        Ok(
            json!({"ok":true,"outputPath":j.out,"bytes":size,"frames":j.frames,"elapsedSec":j.start.elapsed().as_secs_f64()}),
        )
    }
    pub fn cancel(&self, id: Option<&str>) {
        let active = self
            .active_job
            .acquire()
            .take_if(|j| id.is_none_or(|i| i == j.id));
        drop(active);
    }
}
#[tauri::command]
pub async fn share_frames(
    window: tauri::WebviewWindow,
    exports: tauri::State<'_, Exports>,
    job_id: String,
) -> Result<(), String> {
    let job = exports.job(&job_id).map_err(|e| e.to_string())?;
    let (tx, rx) = std::sync::mpsc::channel();
    window
        .with_webview(move |view| {
            let result = (|| -> Result<()> {
                let mut lock = job
                    .try_lock()
                    .map_err(|_| anyhow::anyhow!("正在写入视频"))?;
                let j = lock.as_mut().context("导出任务已结束")?;
                ensure!(j.frames == 0 && j.shared.is_none(), "已开始传输");
                j.shared = Some(crate::shared::Frames::post(
                    view,
                    &job_id,
                    shared_stride(j.frame_bytes),
                )?);
                Ok(())
            })();
            let _ = tx.send(result.map_err(|e| e.to_string()));
        })
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(3)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn frames(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    use tauri::Manager;
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("需要二进制帧".into());
    };
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|s| s.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    let id = header("x-job");
    let first = header("x-first").parse().map_err(|_| "缺少首帧编号")?;
    let count = header("x-frames").parse().unwrap_or(0);
    let data = data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Exports>()
            .push(&id, &data, first, count)
            .map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn color_metadata_matches_h264_and_container() {
        for (color, range, matrix, flag, coeff) in [
            (VideoColor::Full709, "pc", "bt709", 1, 1),
            (VideoColor::Limited709, "tv", "bt709", 0, 1),
            (VideoColor::Full601, "pc", "smpte170m", 1, 6),
            (VideoColor::Limited601, "tv", "smpte170m", 0, 6),
        ] {
            for copy in [true, false] {
                let mut command = Command::new("ffmpeg");
                color.apply(&mut command, copy);
                let args = command
                    .get_args()
                    .map(|a| a.to_str().unwrap())
                    .collect::<Vec<_>>();
                assert_eq!(args[..4], ["-color_range", range, "-colorspace", matrix]);
                assert_eq!(args.contains(&"-bsf:v"), copy);
                if copy {
                    let filter = args.last().unwrap();
                    assert!(filter.contains(&format!("video_full_range_flag={flag}:")));
                    assert!(filter.ends_with(&format!("matrix_coefficients={coeff}")));
                }
            }
        }
    }

    #[test]
    fn shared_slots_are_whole_and_bounded() {
        for bytes in [
            1,
            320 * 180 * 4,
            512 * 512 * 4,
            1920 * 1080 * 4,
            3840 * 2160 * 4,
        ] {
            let stride = shared_stride(bytes);
            assert_eq!(stride % bytes, 0);
            assert!((1..=4).contains(&(stride / bytes)));
            assert!(stride <= bytes.max(1_048_576));
        }
        assert_eq!(shared_stride(0), 0);
    }

    #[test]
    fn temporary_cleanup_only_removes_exact_files() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        let exports = Exports::default();
        for name in [
            ".voice-0123456789abcdef.tmp.mov",
            ".voice-0123456789abcdef.tmp.mp4.bak",
            ".voice-xyz.tmp.webm",
            "project.mov",
        ] {
            fs::write(dir.join(name), b"test")?;
        }
        fs::create_dir(dir.join(".voice-0123456789abcdef.tmp.webm"))?;
        assert_eq!(exports.temporary(dir, false)?, 1);
        assert_eq!(exports.temporary(dir, true)?, 1);
        assert_eq!(fs::read_dir(dir)?.count(), 4);
        assert_eq!(exports.temporary(dir, false)?, 0);
        assert!(raw_filter("yuv420p").starts_with("vflip,"));
        for fmt in ["yuva420p", "yuva444p10le"] {
            assert!(!raw_filter(fmt).contains("vflip"));
        }
        Ok(())
    }

    #[test]
    fn canceled_job_keeps_previous_output() -> Result<()> {
        if ffmpeg("").is_none() {
            return Ok(());
        }
        let temp = tempfile::tempdir()?;
        let paths = Paths {
            data: temp.path().into(),
            output: temp.path().join("exports"),
            smoke: true,
            smoke_group: false,
        };
        let wav = paths.data.join("data-cache/unpacked/voices/test.wav");
        fs::create_dir_all(wav.parent().unwrap())?;
        let mut writer = hound::WavWriter::create(
            &wav,
            hound::WavSpec {
                channels: 1,
                sample_rate: 44100,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )?;
        writer.write_sample(0i16)?;
        writer.finalize()?;
        let out = paths.output.join("test.mp4");
        crate::atomic(&out, b"previous")?;
        let exports = Exports::default();
        let opts = || Options {
            width: 64,
            height: 64,
            fps: 30,
            format: "mp4".into(),
            audio_path: wav.clone(),
            output_path: out.clone(),
            total_frames: 30,
            hardware: false,
            encoded_color: None,
        };
        let info = exports.start(&paths, opts())?;
        let job = crate::text(&info, "jobId");
        assert!(exports.temporary(&paths.output, true).is_err());
        assert!(exports.start(&paths, opts()).is_err());
        exports.cancel(Some("stale"));
        assert!(exports.active());
        assert!(exports.push_shared(job, 0).is_err());
        assert!(exports.push_shared(job, 1).is_err());
        assert!(exports.push(job, &[], 0, 0).is_err());
        assert!(exports.push(job, &[0; 5], 0, 1).is_err());
        assert!(exports.push(job, &[0; 64 * 64 * 4], 1, 1).is_err());
        exports.cancel(Some(job));
        assert_eq!(fs::read(&out)?, b"previous");
        assert_eq!(fs::read_dir(&paths.output)?.count(), 1);
        let info = exports.start(&paths, opts())?;
        assert!(exports.finish(crate::text(&info, "jobId")).is_err());
        assert_eq!(fs::read(&out)?, b"previous");
        assert_eq!(fs::read_dir(&paths.output)?.count(), 1);

        // Pause at the exact point where finish owns the job. An old
        // finisher must not publish after cancel, or cancel a newer job.
        let info = exports.start(&paths, opts())?;
        let id = crate::text(&info, "jobId");
        exports.push(id, &vec![0; 64 * 64 * 4 * 30], 0, 30)?;
        assert!(exports.push(id, &[0; 64 * 64 * 4], 30, 1).is_err());
        let mut finishing = exports.job(id)?.acquire().take().unwrap();
        drop(finishing.child.stdin.take());
        assert!(finishing.child.wait()?.success());
        assert!(exports.active());
        exports.cancel(Some(id));
        let next = exports.start(&paths, opts())?;
        assert!(exports.finalize(id, &mut finishing).is_err());
        assert!(exports.active());
        exports.cancel(Some(crate::text(&next, "jobId")));
        drop(finishing);
        assert_eq!(fs::read(&out)?, b"previous");
        assert_eq!(fs::read_dir(&paths.output)?.count(), 1);

        // For 44.1 kHz and 60 fps each frame covers 735 samples exactly.
        let mov = paths.output.join("test.mov");
        let info = exports.start(
            &paths,
            Options {
                output_path: mov.clone(),
                format: "mov_alpha".into(),
                total_frames: 31,
                fps: 60,
                ..opts()
            },
        )?;
        let id = crate::text(&info, "jobId");
        exports.push(id, &[0; 64 * 64 * 4], 0, 1)?;
        assert!(exports.push(id, &[0; 64 * 64 * 4], 0, 1).is_err());
        exports.push(id, &vec![0; 64 * 64 * 4 * 30], 1, 30)?;
        exports.finish(id)?;
        let decoded = Command::new(ffmpeg("").unwrap())
            .arg("-v")
            .arg("error")
            .arg("-i")
            .arg(mov)
            .args(["-map", "0:a", "-f", "s16le", "-"])
            .output()?;
        assert!(decoded.status.success());
        assert_eq!(decoded.stdout.len(), 31 * 735 * 2);
        let probe = ffmpeg("").unwrap().with_file_name("ffprobe.exe");
        if probe.is_file() {
            let info = exports.start(
                &paths,
                Options {
                    total_frames: 23,
                    ..opts()
                },
            )?;
            let id = crate::text(&info, "jobId");
            exports.push(id, &vec![0; 64 * 64 * 4 * 23], 0, 23)?;
            exports.finish(id)?;
            let metadata = Command::new(probe)
                .args(["-v", "error", "-show_streams", "-of", "json"])
                .arg(out)
                .output()?;
            let streams: Value = serde_json::from_slice(&metadata.stdout)?;
            let audio = &streams["streams"][1];
            assert_eq!(audio["start_pts"], 0);
            assert_eq!(audio["time_base"], "1/44100");
            assert_eq!(audio["duration_ts"], 23 * 1470);
        }
        Ok(())
    }
}
