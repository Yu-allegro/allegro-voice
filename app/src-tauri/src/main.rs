#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod assets;
mod cache;
mod catalog;
mod export;
mod library;
mod shared;
mod update;
fn num(v: &Value, key: &str) -> u64 {
    v[key].as_u64().unwrap_or(0)
}
fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}
fn read_json(p: &std::path::Path) -> anyhow::Result<Value> {
    let data = fs::read(p)?;
    Ok(serde_json::from_slice(
        data.strip_prefix(&[239, 187, 191]).unwrap_or(&data),
    )?)
}
fn atomic(p: &std::path::Path, data: &[u8]) -> anyhow::Result<()> {
    use std::io::Write;
    let dir = p.parent().ok_or_else(|| anyhow::anyhow!("路径无效"))?;
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(data)?;
    tmp.as_file().sync_all()?;
    tmp.persist(p)?;
    Ok(())
}
pub(crate) fn is_reparse(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 != 0
}
pub(crate) fn is_local_disk_path(path: &std::path::Path) -> bool {
    use std::path::{Component, Prefix};
    let mut comps = path.components();
    let Some(Component::Prefix(prefix)) = comps.next() else {
        return false;
    };
    if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
        return false;
    }
    path.is_absolute() && !path.components().any(|c| matches!(c, Component::ParentDir))
}
fn hex_lower(bytes: impl AsRef<[u8]>) -> String {
    use std::fmt::Write;
    let bytes = bytes.as_ref();
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}
mod backend;

trait LockExt<T> {
    fn acquire(&self) -> std::sync::MutexGuard<'_, T>;
}
impl<T> LockExt<T> for std::sync::Mutex<T> {
    fn acquire(&self) -> std::sync::MutexGuard<'_, T> {
        self.lock().unwrap_or_else(|poison| poison.into_inner())
    }
}
use backend::Backend;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{env, fs, path::PathBuf, process::Command, time::Duration};
use tauri::{Manager, State};

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Config {
    manual_master: bool,
    master_source: library::MasterSource,
    asset_source: library::AssetSource,
    local_server_dir: String,
    ffmpeg_path: String,
    output_dir: String,
}

// Keep bundle parsing and the Unity HTTP client on the same game engine version.
const UNITY_VERSION: &str = "2022.3.62f2";

struct Paths {
    data: PathBuf,
    output: PathBuf,
    smoke: bool,
    smoke_group: bool,
}
impl Paths {
    fn load(&self) -> Result<Config, String> {
        match fs::read(self.data.join("settings.json")) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|e| format!("无法解析应用设置：{e}"))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
            Err(e) => Err(e.to_string()),
        }
    }
}

fn software_rendering() -> bool {
    env::args_os().any(|arg| arg == "--software-rendering")
}

fn smoke_env(smoke: bool, name: &str) -> bool { smoke && env::var(name).as_deref() == Ok("1") }
#[tauri::command]
fn app_info(paths: State<Paths>) -> Value {
    json!({"platform":"tauri", "shellVersion":env!("CARGO_PKG_VERSION"),
        "masterSources":library::MasterSource::list(),"mirrorUrl":library::MIRROR_URL,
        "softwareRendering":software_rendering(), "checkpoint":read_json(&paths.data.join("batch.json")).ok(),
        "defaultOutputDir":paths.output,"cacheDir":paths.data.join("data-cache"),"smoke":paths.smoke, "smokeGroup":paths.smoke_group,
        "stressCount":env::var("ALLEGRO_TEST_COUNT").ok().and_then(|n| n.parse::<u32>().ok()).filter(|n| (1..=1000).contains(n)).unwrap_or(1000),
        "smokeBench":smoke_env(paths.smoke,"ALLEGRO_TEST_BENCH"), "smokeStress":smoke_env(paths.smoke,"ALLEGRO_TEST_STRESS"),
        "smokeColor":smoke_env(paths.smoke,"ALLEGRO_TEST_COLOR"), "smokeImport":smoke_env(paths.smoke,"ALLEGRO_TEST_IMPORT"),
        "smokeBrowse":smoke_env(paths.smoke,"ALLEGRO_TEST_BROWSE")})
}
#[tauri::command]
fn load_config(paths: State<Paths>) -> Result<Config, String> {
    paths.load()
}
#[tauri::command]
async fn save_config(paths: State<'_, Paths>, cfg: Config) -> Result<(), String> {
    let file = paths.data.join("settings.json");
    tauri::async_runtime::spawn_blocking(move || save_settings(&file, cfg))
        .await
        .map_err(|e| e.to_string())?
}

fn save_settings(file: &std::path::Path, cfg: Config) -> Result<(), String> {
    let output = std::path::Path::new(&cfg.output_dir);
    if !is_local_disk_path(output) {
        return Err("导出目录须使用本机磁盘绝对路径（不支持网络共享路径）".into());
    }
    if !cfg.ffmpeg_path.is_empty() && export::ffmpeg(&cfg.ffmpeg_path).is_none() {
        return Err("请选择本机存在的 FFmpeg 程序（ffmpeg*.exe 绝对路径）".into());
    }
    if !cfg.local_server_dir.is_empty() {
        let root = std::path::Path::new(&cfg.local_server_dir);
        if !is_local_disk_path(root) || !root.join("active-snapshot.json").is_file() {
            return Err(
                "本地快照目录中未找到 active-snapshot.json，请选择本机快照根目录或清空此项".into(),
            );
        }
    }
    fs::create_dir_all(output)
        .and_then(|_| tempfile::NamedTempFile::new_in(output))
        .map_err(|e| format!("导出目录不可写：{e}"))?;
    atomic(
        file,
        &serde_json::to_vec_pretty(&cfg).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pick(window: tauri::WebviewWindow, kind: String, title: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = rfd::FileDialog::new().set_parent(&window).set_title(&title);
        let path = match kind.as_str() {
            "dir" => dialog.pick_folder(),
            "exe" => dialog.add_filter("FFmpeg", &["exe"]).pick_file(),
            "image" => dialog
                .add_filter("图片", &["jpg", "jpeg", "png", "webp"])
                .pick_file(),
            _ => return Err("不支持的文件类型".into()),
        };
        let Some(path) = path else {
            return Ok(json!({"ok":false,"canceled":true}));
        };
        let mut result = json!({"ok":true,"path":path});
        if kind == "image" {
            let ext = path
                .extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            let mime = match ext.as_str() {
                "png" | "webp" => ext.as_str(),
                "jpg" | "jpeg" => "jpeg",
                _ => return Err("不支持的图片格式".into()),
            };
            use std::io::Read;
            const LIMIT: u64 = 20 << 20;
            let file = fs::File::open(path).map_err(|e| e.to_string())?;
            let mut data = Vec::new();
            file.take(LIMIT + 1)
                .read_to_end(&mut data)
                .map_err(|e| e.to_string())?;
            if data.len() as u64 > LIMIT {
                return Err("背景图片超过 20 MiB，请压缩后重试".into());
            }
            use sha2::Digest;
            result["hash"] = json!(hex_lower(sha2::Sha256::digest(&data)));
            result["dataUrl"] = Value::String(format!(
                "data:image/{mime};base64,{}",
                STANDARD.encode(data)
            ));
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn open_in_explorer(arg: impl AsRef<std::ffi::OsStr>) -> Result<(), String> {
    let win = env::var_os("SystemRoot").ok_or("找不到系统目录")?;
    Command::new(PathBuf::from(win).join("explorer.exe")).arg(arg).spawn().map(|_| ()).map_err(|e| e.to_string())
}
#[tauri::command]
fn open_project(url: String) -> Result<(), String> {
    let projects: Value = serde_json::from_str(include_str!("../../studio/lib/projects.json")).map_err(|e| e.to_string())?;
    let allowed = url.starts_with("https://") && (url == "https://github.com/Yu-allegro/allegro-voice/releases"
        || projects.as_array().is_some_and(|items| items.iter().any(|item| item["url"] == url)));
    if !allowed { return Err("不支持的项目链接".into()); }
    open_in_explorer(url)
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum OpenDirTarget { Cache, Output }
fn resolve_open_dir_target(paths: &Paths, target: OpenDirTarget) -> Result<PathBuf, String> {
    let path = match target {
        OpenDirTarget::Cache => paths.data.join("data-cache"),
        OpenDirTarget::Output => {
            let configured = paths.load()?.output_dir;
            let dir = if configured.is_empty() { paths.output.clone() } else { configured.into() };
            paths.check_output(&dir).map_err(|e| e.to_string())?;
            dir
        }
    };
    if !path.is_absolute() { return Err("请使用完整目录路径".into()); }
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    if matches!(target, OpenDirTarget::Cache) && !path.canonicalize().map_err(|e| e.to_string())?.starts_with(paths.data.canonicalize().map_err(|e| e.to_string())?) {
        return Err("缓存目录无效".into());
    }
    Ok(path)
}
#[tauri::command]
fn open_dir(paths: State<Paths>, target: OpenDirTarget) -> Result<(), String> { open_in_explorer(resolve_open_dir_target(&paths, target)?) }

#[tauri::command]
fn smoke_result(app: tauri::AppHandle, paths: State<Paths>, report: Value) -> Result<(), String> {
    if !paths.smoke {
        return Err("非测试模式".into());
    }
    fs::write(paths.data.join("report.json"), report.to_string()).map_err(|e| e.to_string())?;
    app.exit(if report["ok"] == true { 0 } else { 1 });
    Ok(())
}

fn configure_webview(app: &tauri::App) {
    let Some(win) = app.get_webview_window("main") else { return; };
    let _ = win.with_webview(|wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Settings4, ICoreWebView2Settings5, ICoreWebView2Settings6,
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        };
        use windows_core::Interface;
        let Ok(core) = wv.controller().CoreWebView2() else { return; };
        if let Ok(v19) = core.cast::<ICoreWebView2_19>() {
            let _ = v19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
        }
        if let Ok(s) = core.Settings() {
            let _ = s.SetIsStatusBarEnabled(false);
            let _ = s.SetIsBuiltInErrorPageEnabled(false);
            let _ = s.SetIsZoomControlEnabled(false);
            if let Ok(s4) = s.cast::<ICoreWebView2Settings4>() {
                let _ = s4.SetIsPasswordAutosaveEnabled(false);
                let _ = s4.SetIsGeneralAutofillEnabled(false);
            }
            if let Ok(s5) = s.cast::<ICoreWebView2Settings5>() {
                let _ = s5.SetIsPinchZoomEnabled(false);
            }
            if let Ok(s6) = s.cast::<ICoreWebView2Settings6>() {
                let _ = s6.SetIsSwipeNavigationEnabled(false);
            }
        }
    });
}

fn browser_args(warp: bool) -> String {
    let base = "--autoplay-policy=no-user-gesture-required \
--disable-extensions --disable-background-networking --disable-component-update \
--disable-domain-reliability --disable-sync --disable-breakpad --no-pings \
--renderer-process-limit=1 --disk-cache-size=8388608 --media-cache-size=4194304 \
--enable-low-end-device-mode --force-gpu-mem-available-mb=32 \
--disable-gpu-compositing --disable-gpu-rasterization --disable-accelerated-2d-canvas \
--disable-gpu-shader-disk-cache --webgl-msaa-sample-count=0 \
--js-flags=--max-old-space-size=64 \
--disable-features=SkiaGraphite,msSmartScreenProtection,msEdgeLLM,msEdgeShopping,Translate,\
OptimizationGuideModelDownloading,OptimizationHintsFetching,MediaRouter,\
SpareRendererForSitePerProcess,BackForwardCache,InterestFeedContentSuggestions,\
AutofillServerCommunication,msEdgeSidebarV2,msWebOOUI,CalculateNativeWinOcclusion";
    if warp { format!("--use-angle=d3d11-warp {base}") } else { base.into() }
}

fn main() {
    let mut context = tauri::generate_context!();
    let smoke = env::var_os("ALLEGRO_PREVIEW_SMOKE_DIR").map(PathBuf::from);
    let window = &mut context.config_mut().app.windows[0];
    let warp = software_rendering();
    window.additional_browser_args = Some(browser_args(warp));
    if warp {
        window.data_directory = Some("software-renderer".into());
    }
    if let Some(dir) = &smoke {
        assert!(dir.is_absolute(), "测试目录需要绝对路径");
        window.visible = false;
        // Isolate WebView localStorage and browser caches as well as Rust data.
        let folder = if software_rendering() {
            "webview-warp"
        } else {
            "webview"
        };
        env::set_var("WEBVIEW2_USER_DATA_FOLDER", dir.join(folder));
    }
    tauri::Builder::default()
        .on_window_event(|_, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if update::installing() {
                    api.prevent_close();
                }
            }
        })
        .manage(Backend::default())
        .manage(export::Exports::default())
        .register_asynchronous_uri_scheme_protocol("voice", backend::asset)
        .setup(move |app| {
            let data = match &smoke {
                Some(p) => p.clone(),
                None => app.path().app_local_data_dir()?,
            };
            fs::create_dir_all(&data)?;
            let output = if smoke.is_some() {
                data.join("exports")
            } else {
                app.path()
                    .video_dir()
                    .unwrap_or_else(|_| data.clone())
                    .join("AllegroVoice Studio")
            };

            let smoke_group =
                smoke.is_some() && env::var("ALLEGRO_TEST_GROUP").as_deref() == Ok("1");
            app.manage(Paths {
                smoke_group,
                data,
                output,
                smoke: smoke.is_some(),
            });
            configure_webview(app);
            if smoke.is_some() {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let seconds = if env::var("ALLEGRO_TEST_STRESS").as_deref() == Ok("1") {
                        3600
                    } else if smoke_group {
                        360
                    } else {
                        90
                    };
                    std::thread::sleep(Duration::from_secs(seconds));
                    handle.exit(2);
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            update::check_update,
            update::install_update,
            load_config,
            save_config,
            pick,
            open_dir,
            open_project,
            backend::native,
            export::frames,
            export::share_frames,
            smoke_result
        ])
        .build(context)
        .expect("无法初始化 Allegro Voice Studio")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<export::Exports>().cancel(None);
            }
        });
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn config_and_directory_targets() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let paths = Paths { data: root.path().into(), output: root.path().join("default"), smoke: false, smoke_group: false };
        let resolve = |t| resolve_open_dir_target(&paths, t).map_err(anyhow::Error::msg);
        assert_eq!(resolve(OpenDirTarget::Output)?, paths.output);
        assert_eq!(resolve(OpenDirTarget::Cache)?, paths.data.join("data-cache"));
        assert!(serde_json::from_value::<OpenDirTarget>(json!("other")).is_err());
        for flag in [false, true] {
            let dir = root.path().join("custom");
            let value = serde_json::to_value(Config { manual_master: flag, output_dir: dir.display().to_string(), ..Default::default() })?;
            assert_eq!(value["manualMaster"], flag);
            fs::write(paths.data.join("settings.json"), serde_json::to_vec(&value)?)?;
            assert_eq!(paths.load().unwrap().manual_master, flag);
            assert_eq!(resolve(OpenDirTarget::Output)?, dir);
        }
        fs::write(paths.data.join("settings.json"), r#"{"outputDir":"relative"}"#)?;
        assert!(resolve(OpenDirTarget::Output).is_err());
        Ok(())
    }
    #[test]
    fn invalid_settings_do_not_replace_previous_config() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let (file, output) = (root.path().join("settings.json"), root.path().join("exports"));
        let config = || Config { output_dir: output.to_string_lossy().into_owned(), ..Config::default() };
        save_settings(&file, config()).map_err(anyhow::Error::msg)?;
        let saved = fs::read(&file)?;
        for invalid in [
            Config { output_dir: "relative".into(), ..config() },
            Config { ffmpeg_path: "missing.exe".into(), ..config() },
            Config { local_server_dir: output.to_string_lossy().into_owned(), ..config() },
            Config { output_dir: file.to_string_lossy().into_owned(), ..config() },
        ] { assert!(save_settings(&file, invalid).is_err()); assert_eq!(saved, fs::read(&file)?); }
        assert_eq!(fs::read_dir(output)?.count(), 0);
        Ok(())
    }
    #[test]
    fn settings_rejects_unc_paths_and_non_ffmpeg_executables() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let (file, output) = (root.path().join("settings.json"), root.path().join("exports"));
        let base = || Config { output_dir: output.to_string_lossy().into_owned(), ..Config::default() };
        assert!(save_settings(&file, Config { output_dir: r"\\127.0.0.1\c$\pwn".into(), ..base() }).is_err());
        assert!(save_settings(&file, Config { local_server_dir: r"\\127.0.0.1\c$\snap".into(), ..base() }).is_err());
        assert!(save_settings(&file, Config { ffmpeg_path: r"\\127.0.0.1\c$\ffmpeg.exe".into(), ..base() }).is_err());
        let cmd_exe = PathBuf::from(env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into())).join("System32\\cmd.exe");
        if cmd_exe.is_file() {
            assert!(export::ffmpeg(&cmd_exe.to_string_lossy()).is_none(), "cmd.exe must not be accepted as ffmpeg");
            assert!(save_settings(&file, Config { ffmpeg_path: cmd_exe.to_string_lossy().into_owned(), ..base() }).is_err());
        }
        Ok(())
    }
    #[test]
    #[ignore = "requires ALLEGRO_TEST_FIXTURE with cached voice 7348"]
    fn offline_fixture() -> anyhow::Result<()> {
        let root = PathBuf::from(std::env::var_os("ALLEGRO_TEST_FIXTURE").ok_or_else(|| anyhow::anyhow!("Set ALLEGRO_TEST_FIXTURE"))?);
        let lib = library::Library::load(&root.join("data-cache"), "", "resume")?;
        atomic(&root.join("rust.json"), &serde_json::to_vec(&lib.catalog)?)?;
        let prepared = assets::prepare(&lib, lib.entry(7348)?, "")?;
        assert!(prepared["motionUrl"].is_string() && prepared["expressionUrl"].is_string() && prepared["lipSync"]["rms"].as_array().unwrap().len() > 30);
        Ok(())
    }
}
