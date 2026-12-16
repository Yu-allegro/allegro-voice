use crate::{assets, catalog, export, library::Library, num, text, LockExt, Paths};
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
pub struct Backend {
    catalog: Mutex<Option<Arc<Library>>>,
    load: Mutex<()>,
    cache: std::sync::RwLock<()>,
}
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
    let backend = app.state::<Backend>();
    let dir = paths.data.join("data-cache");
    if op == "clean_cache" {
        let _exclusive = backend
            .cache
            .try_write()
            .map_err(|_| anyhow::anyhow!("资源仍在使用，请稍后再试"))?;
        ensure!(
            !exports.active() && !crate::update::installing(),
            "导出或更新期间无法清理缓存"
        );
        let all = match text(&args, "mode") {
            "all" => true,
            "old" => false,
            _ => bail!("未知清理范围"),
        };
        if let Some(lib) = backend.catalog.acquire().as_ref() {
            *lib.audio.acquire() = None;
        }
        return crate::cache::inspect(&dir, Some(all));
    }
    let _read = backend.cache.read().unwrap_or_else(|e| e.into_inner());
    match op {
        "initialized" => {
            if !paths.smoke {
                crate::update::initialized()?;
            }
            return Ok(Value::Null);
        }
        "cache_stats" => return crate::cache::inspect(&dir, None),
        "shared" => {
            exports.push_shared(
                text(&args, "jobId"),
                args["frame"].as_u64().context("缺少帧编号")? as usize,
            )?;
            return Ok(Value::Null);
        }
        "temporary" | "clean_temporary" => {
            let out = Path::new(text(&args, "outputDir"));
            paths.check_output(out)?;
            return Ok(json!(exports.temporary(out, op == "clean_temporary")?));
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
    let mode = if op == "sync" {
        text(&args, "mode")
    } else {
        "resume"
    };
    let current = backend.catalog.acquire().clone();
    let lib = match current {
        Some(lib) if !matches!(op, "sync" | "reload" | "import") => lib,
        _ => {
            // Only publishers serialize. Readers continue using the previous snapshot.
            let _load = backend.load.acquire();
            let current = backend.catalog.acquire().clone();
            let next = if op == "import" {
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
                Arc::new(crate::library::import_resources(&path, &dir)?)
            } else if let Some(lib) = current.filter(|_| !matches!(op, "sync" | "reload")) {
                lib
            } else {
                Arc::new(Library::load_with_source(
                    &dir,
                    &cfg.local_server_dir,
                    mode,
                    cfg.manual_master.then_some(cfg.master_source),
                    cfg.asset_source,
                )?)
            };
            *backend.catalog.acquire() = Some(next.clone());
            next
        }
    };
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
        "source_info" => lib.source_info(false),
        "test_sources" => lib.source_info(true),
        "prepare" => {
            *lib.asset_source.acquire() = cfg.asset_source;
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
        "save_wav" | "save_png" => {
            let out = Path::new(text(&args, "outputDir"));
            paths.check_output(out)?;
            let e = lib.entry(num(&args, "entryId"))?;
            let png = (op == "save_png").then(|| text(&args, "png"));
            assets::save_entry(&lib, e, out, png)?;
            Ok(Value::Null)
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
struct Asset {
    mime: &'static str,
    tag: String,
    bytes: Option<Vec<u8>>,
}
fn read_asset(root: &Path, raw: &str, previous: Option<&str>) -> Result<Asset> {
    use std::{io::Read, os::windows::fs::MetadataExt};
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
    let mut file = std::fs::File::open(path)?;
    let meta = file.metadata()?;
    let tag = format!(
        "W/\"{:x}-{:x}-{:x}\"",
        meta.creation_time(),
        meta.last_write_time(),
        meta.len()
    );
    let bytes = if previous == Some(&tag) {
        None
    } else {
        let mut buf = Vec::with_capacity(meta.len() as usize);
        file.read_to_end(&mut buf)?;
        Some(buf)
    };
    Ok(Asset {
        mime: kind,
        tag,
        bytes,
    })
}
#[test]
fn revalidate_repaired_asset() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let path = root.join("a.png");
    crate::atomic(&path, b"old")?;
    let old = read_asset(root, "a.png", None)?;
    assert!(read_asset(root, "a.png", Some(&old.tag))?.bytes.is_none());
    crate::atomic(&path, b"repaired")?;
    assert_eq!(
        read_asset(root, "a.png", Some(&old.tag))?.bytes.unwrap(),
        b"repaired"
    );
    assert!(read_asset(root, "%2e%2e/a.png", None).is_err());
    Ok(())
}
pub fn asset(
    ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    req: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let root = ctx
        .app_handle()
        .state::<Paths>()
        .data
        .join("data-cache/unpacked");
    tauri::async_runtime::spawn_blocking(move || {
        let origin = match req.headers().get("Origin").and_then(|v| v.to_str().ok()) {
            Some("https://tauri.localhost") => "https://tauri.localhost",
            _ => "http://tauri.localhost",
        };
        let res = tauri::http::Response::builder()
            .header("Access-Control-Allow-Origin", origin)
            .header("Vary", "Origin")
            // Paths hash names, not contents. Repaired assets can reuse the same URL.
            .header("Cache-Control", "private, no-cache")
            .header("X-Content-Type-Options", "nosniff");
        let previous = req
            .headers()
            .get("If-None-Match")
            .and_then(|v| v.to_str().ok());
        responder.respond(
            match read_asset(&root, req.uri().path().trim_start_matches('/'), previous) {
                Ok(asset) => {
                    let res = res
                        .header("Content-Type", asset.mime)
                        .header("ETag", asset.tag);
                    match asset.bytes {
                        Some(bytes) => res.body(bytes).unwrap(),
                        None => res.status(304).body(Vec::new()).unwrap(),
                    }
                }
                Err(_) => res.status(404).body(Vec::new()).unwrap(),
            },
        );
    });
}
