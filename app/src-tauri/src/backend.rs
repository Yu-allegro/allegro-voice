use crate::{assets, catalog, export, library::Library, num, text, Paths};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::Path,
    process::Child,
    sync::{Arc, Mutex},
};
use tauri::Manager;
use windows_sys::Win32::System::JobObjects::*;
// The last job handle closing also stops FFmpeg if the preview exits unexpectedly.
pub fn supervise(child: &Child) -> std::io::Result<OwnedHandle> {
    // SAFETY: CreateJobObjectW returns a new handle. Both handles outlive the calls,
    // and the length passed to Windows matches the initialized limit structure.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(raw, child.as_raw_handle()) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }
}

#[derive(Default)]
pub struct Backend(Mutex<Option<Arc<Library>>>);
impl Paths {
    pub fn check_output(&self, dir: &Path) -> Result<()> {
        let cfg = self.load().map_err(anyhow::Error::msg)?;
        let base = if cfg.output_dir.is_empty() {
            self.output.clone()
        } else {
            cfg.output_dir.into()
        };
        ensure!(
            base.is_absolute()
                && dir.starts_with(&base)
                && !dir
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir)),
            "请在设置中选择导出目录"
        );
        std::fs::create_dir_all(dir)?;
        ensure!(
            dir.canonicalize()?.starts_with(base.canonicalize()?),
            "导出路径无效"
        );
        Ok(())
    }
}
fn dispatch(app: &tauri::AppHandle, op: &str, args: Value) -> Result<Value> {
    let paths = app.state::<Paths>();
    let exports = app.state::<export::Exports>();
    match op {
        "shared" => {
            exports.push_shared(
                text(&args, "jobId"),
                args["frame"].as_u64().context("缺少帧编号")? as usize,
            )?;
            return Ok(Value::Null);
        }
        "checkpoint" => {
            crate::atomic(
                &paths.data.join("batch.json"),
                &serde_json::to_vec(&args["checkpoint"])?,
            )
            .context("无法保存批量导出进度，请检查应用数据目录的可用空间和权限")?;
            return Ok(Value::Null);
        }
        "start" => return exports.start(&paths, serde_json::from_value(args)?),
        "finish" => return exports.finish(text(&args, "jobId")),
        "cancel" => {
            exports.cancel(Some(text(&args, "jobId")));
            return Ok(json!({"ok":true}));
        }
        _ => {}
    }
    let cfg = paths.load().map_err(anyhow::Error::msg)?;
    let backend = app.state::<Backend>();
    let mode = if op == "sync" {
        text(&args, "mode")
    } else {
        "resume"
    };
    let dir = paths.data.join("data-cache");
    // Serialize loads so a concurrent cache miss cannot publish a stale catalog.
    let mut slot = backend.0.lock().unwrap();
    let current = slot.clone();
    let lib = if op == "import" {
        ensure!(
            current.as_ref().is_none_or(|l| l.groups().next().is_none()),
            "仅空语音库支持导入旧版资源"
        );
        let parent = app.path().data_dir()?;
        let path = ["allegro-voice-app", "Allegro Voice"]
            .iter()
            .map(|v| parent.join(v).join("data-cache"))
            .find(|p| p.join("master").is_dir())
            .context("找不到旧版资源目录")?;
        let new = Arc::new(crate::library::import_resources(&path, &dir)?);
        *slot = Some(new.clone());
        new
    } else {
        match current {
            Some(l) if op != "sync" && op != "reload" => l,
            _ => {
                let new = Arc::new(Library::load(&dir, &cfg.local_server_dir, mode)?);
                *slot = Some(new.clone());
                new
            }
        }
    };
    drop(slot);
    match op {
        "catalog" | "import" | "sync" | "reload" => {
            let mut cat = lib.catalog.clone();
            cat["status"] = lib.status(&cfg.local_server_dir, export::ffmpeg(&cfg.ffmpeg_path));
            if op == "import" {
                let first = lib
                    .groups()
                    .flat_map(|g| g["entries"].as_array().into_iter().flatten())
                    .find(|entry| assets::cached(&lib, entry));
                cat["firstCachedId"] = first
                    .map(|entry| entry["id"].clone())
                    .unwrap_or(Value::Null);
            }
            Ok(cat)
        }
        "prepare" => {
            let e = lib.entry(num(&args, "entryId"))?;
            let costume = text(&args, "costumeBundle");
            if !costume.is_empty() && costume != text(e, "modelBundleName") {
                ensure!(
                    lib.catalog["costumesByChar"][num(e, "characterId").to_string()]
                        .as_array()
                        .is_some_and(|v| v.iter().any(|c| c["bundleName"] == costume)),
                    "所选服装不可用"
                )
            };
            assets::prepare(&lib, e, costume)
        }
        "text" | "cache" => {
            let g = lib
                .groups()
                .find(|g| g["key"] == args["groupKey"])
                .context("语音分组不存在")?;
            if op == "text" {
                let out = Path::new(text(&args, "outputDir"));
                paths.check_output(out)?;
                return catalog::export_text(g, out);
            }
            let cached = g["entries"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| assets::cached(&lib, e))
                .map(|e| num(e, "id"))
                .collect::<Vec<_>>();
            Ok(json!(cached))
        }
        _ => bail!("未知请求"),
    }
}
#[tauri::command]
pub async fn native(app: tauri::AppHandle, op: String, args: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        dispatch(&app, &op, args).map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|e| e.to_string())?
}
fn read_asset(root: &Path, raw: &str) -> Result<(&'static str, Vec<u8>)> {
    let name = percent_encoding::percent_decode_str(raw).decode_utf8()?;
    ensure!(
        !name.contains(['\\', ':'])
            && name
                .split('/')
                .all(|v| !v.is_empty() && v != ".." && v != "."),
        "非法文件路径"
    );
    let path = root.join(&*name).canonicalize()?;
    ensure!(path.starts_with(root.canonicalize()?), "非法路径");
    let kind = match path.extension().and_then(|s| s.to_str()) {
        Some("json") => "application/json",
        Some("png") => "image/png",
        Some("wav") => "audio/wav",
        Some("moc3") => "application/octet-stream",
        _ => bail!("无效资源"),
    };
    Ok((kind, std::fs::read(path)?))
}
pub fn asset(
    ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    req: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let root = ctx
        .app_handle()
        .state::<Paths>()
        .data
        .join("data-cache/unpacked");
    let res = tauri::http::Response::builder()
        .header("Access-Control-Allow-Origin", "http://tauri.localhost")
        .header("X-Content-Type-Options", "nosniff");
    match read_asset(&root, req.uri().path().trim_start_matches('/')) {
        Ok((mime, bytes)) => res.header("Content-Type", mime).body(bytes).unwrap(),
        Err(_) => res.status(404).body(Vec::new()).unwrap(),
    }
}
