use crate::{backend::supervise, Paths};
use anyhow::{bail, ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{Read, Write},
    os::windows::{io::OwnedHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    width: usize,
    height: usize,
    fps: u32,
    format: String,
    audio_path: PathBuf,
    output_path: PathBuf,
    duration_sec: f64,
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
    format!("vflip,scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format={pixel_format},setparams=range=limited:colorspace=bt709:color_primaries=bt709:color_trc=bt709")
}
struct Job {
    id: String,
    child: Child,
    _guard: OwnedHandle,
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
#[derive(Default)]
pub struct Exports(Mutex<Option<Job>>);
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
fn encoder(
    exe: &Path,
    size: &str,
    fps: &str,
    hardware: bool,
) -> (&'static str, &'static [&'static str]) {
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
        &["-preset", "veryfast", "-crf", "16", "-threads", "4"],
    )
}
impl Exports {
    pub fn active(&self) -> bool {
        self.0.lock().unwrap().is_some()
    }
    pub fn start(&self, paths: &Paths, opt: Options) -> Result<Value> {
        let mut slot = self.0.lock().unwrap();
        ensure!(slot.is_none(), "已有导出任务");
        let cfg = paths.load().map_err(anyhow::Error::msg)?;
        let exe = ffmpeg(&cfg.ffmpeg_path).context("未找到 FFmpeg，请在设置中指定路径")?;
        let (w, h) = (opt.width, opt.height);
        ensure!(
            (16..=7680).contains(&w)
                && (16..=7680).contains(&h)
                && (1..=120).contains(&opt.fps)
                && opt.duration_sec.is_finite()
                && opt.duration_sec > 0.,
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
        c.args(["-r", &fps, "-i", "pipe:0", "-i"]).arg(audio);
        let mut codec = "";
        match ext {
            "mp4" => {
                if opt.encoded_color.is_some() {
                    codec = "copy";
                    c.args(["-c:v", "copy"]);
                } else {
                    let (name, opts) = encoder(&exe, &size, &fps, opt.hardware);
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
        let duration = format!("{:.6}", opt.duration_sec);
        let mut child = c
            .args([
                "-af",
                &format!("apad=whole_dur={duration}"),
                "-t",
                &duration,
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
        let status = json!({"jobId":id,"encoder":codec,"outputPath":out});
        *slot = Some(Job {
            id,
            child,
            _guard: guard,
            log: Some(log),
            out,
            tmp,
            start: Instant::now(),
            frames: 0,
            expected: (opt.duration_sec * opt.fps as f64).round() as usize,
            frame_bytes: if opt.encoded_color.is_some() {
                0
            } else {
                w * h * 4
            },
        });
        Ok(status)
    }
    fn push(&self, id: &str, bytes: &[u8], count: usize) -> Result<()> {
        let mut slot = self.0.lock().unwrap();
        let j = slot
            .as_mut()
            .filter(|j| j.id == id)
            .context("导出任务已结束")?;
        ensure!(
            !bytes.is_empty()
                && count != 0
                && count <= j.expected - j.frames
                && (j.frame_bytes == 0 || bytes.len() == j.frame_bytes * count),
            "帧数据不完整"
        );
        j.child
            .stdin
            .as_mut()
            .context("编码器已关闭")?
            .write_all(bytes)?;
        j.frames += count;
        Ok(())
    }
    pub fn finish(&self, id: &str) -> Result<Value> {
        let mut slot = self.0.lock().unwrap();
        let mut j = slot.take_if(|j| j.id == id).context("导出任务已结束")?;
        drop(slot);
        ensure!(j.frames == j.expected, "帧数不匹配，已放弃写入");
        drop(j.child.stdin.take());
        let now = Instant::now();
        let status = loop {
            if let Some(status) = j.child.try_wait()? {
                break status;
            }
            ensure!(now.elapsed() < Duration::from_secs(300), "编码超时");
            thread::sleep(Duration::from_millis(20))
        };
        let error = j.log.take().unwrap().join().unwrap_or_default();
        ensure!(
            status.success() && j.tmp.metadata()?.len() > 0,
            "编码失败 {error}"
        );
        let size = j.tmp.metadata()?.len();
        fs::rename(&j.tmp, &j.out)?;
        Ok(
            json!({"ok":true,"outputPath":j.out,"bytes":size,"frames":j.frames,"elapsedSec":j.start.elapsed().as_secs_f64()}),
        )
    }
    pub fn cancel(&self, id: Option<&str>) {
        self.0
            .lock()
            .unwrap()
            .take_if(|j| id.is_none_or(|i| i == j.id));
    }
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
    let count = header("x-frames").parse().unwrap_or(0);
    let data = data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<Exports>()
            .push(&id, &data, count)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(test)]
mod tests {
    use super::*;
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
        crate::atomic(&wav, b"test")?;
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
            duration_sec: 1.,
            hardware: false,
            encoded_color: None,
        };
        let info = exports.start(&paths, opts())?;
        let job = crate::text(&info, "jobId");
        assert!(exports.push(job, &[0; 5], 1).is_err());
        exports.cancel(Some(job));
        assert_eq!(fs::read(&out)?, b"previous");
        assert_eq!(fs::read_dir(&paths.output)?.count(), 1);
        let info = exports.start(&paths, opts())?;
        assert!(exports.finish(crate::text(&info, "jobId")).is_err());
        assert_eq!(fs::read(&out)?, b"previous");
        assert_eq!(fs::read_dir(&paths.output)?.count(), 1);
        Ok(())
    }
}
