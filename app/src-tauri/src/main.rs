#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod assets;
mod catalog;
mod export;
mod library;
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
    tmp.persist(p)?;
    Ok(())
}
mod backend;
use backend::Backend;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{env, fs, path::PathBuf, process::Command, time::Duration};
use tauri::{Manager, State};

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Config {
    local_server_dir: String,
    ffmpeg_path: String,
    output_dir: String,
}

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
                serde_json::from_slice(&bytes).map_err(|e| format!("无法解析预览版设置：{e}"))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[tauri::command]
fn app_info(paths: State<Paths>) -> Value {
    json!({"platform":"tauri", "shellVersion":env!("CARGO_PKG_VERSION"),
        "webVersion":env!("CARGO_PKG_VERSION"), "otaActive":false,
        "defaultOutputDir":paths.output,"cacheDir":paths.data.join("data-cache"),"smoke":paths.smoke, "smokeGroup":paths.smoke_group,
        "smokeColor":paths.smoke && env::var("ALLEGRO_TEST_COLOR").as_deref()==Ok("1"), "smokeImport":paths.smoke && env::var("ALLEGRO_TEST_IMPORT").as_deref()==Ok("1")})
}
#[tauri::command]
fn load_config(paths: State<Paths>) -> Result<Config, String> {
    paths.load()
}
#[tauri::command]
fn save_config(paths: State<Paths>, cfg: Config) -> Result<(), String> {
    atomic(
        &paths.data.join("settings.json"),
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
            let data = fs::read(path).map_err(|e| e.to_string())?;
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

#[tauri::command]
fn open_dir(path: PathBuf) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("请使用完整目录路径".into());
    }
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    let win = env::var_os("SystemRoot").ok_or("找不到系统目录")?;
    Command::new(PathBuf::from(win).join("explorer.exe"))
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn smoke_result(app: tauri::AppHandle, paths: State<Paths>, report: Value) -> Result<(), String> {
    if !paths.smoke {
        return Err("非测试模式".into());
    }
    fs::write(paths.data.join("report.json"), report.to_string()).map_err(|e| e.to_string())?;
    app.exit(if report["ok"] == true { 0 } else { 1 });
    Ok(())
}

fn main() {
    let mut context = tauri::generate_context!();
    let smoke = env::var_os("ALLEGRO_PREVIEW_SMOKE_DIR").map(PathBuf::from);
    if smoke.is_some() {
        context.config_mut().app.windows[0].visible = false;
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
        .register_uri_scheme_protocol("voice", backend::asset)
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
            if smoke.is_some() {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(if smoke_group { 360 } else { 90 }));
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
            backend::native,
            export::frames,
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
    #[ignore = "requires ALLEGRO_TEST_FIXTURE with cached voice 7348"]
    fn offline_fixture() -> anyhow::Result<()> {
        let Some(path) = std::env::var_os("ALLEGRO_TEST_FIXTURE") else {
            anyhow::bail!("Set ALLEGRO_TEST_FIXTURE");
        };
        let root = PathBuf::from(path);
        let lib = library::Library::load(&root.join("data-cache"), "", "resume")?;
        atomic(&root.join("rust.json"), &serde_json::to_vec(&lib.catalog)?)?;
        let entry = lib.entry(7348)?;
        let prepared = assets::prepare(&lib, entry, "")?;
        assert!(prepared["motionUrl"].is_string());
        assert!(prepared["expressionUrl"].is_string());
        assert!(prepared["lipSync"]["rms"].as_array().unwrap().len() > 30);
        Ok(())
    }
}
