//! The portable Studio distribution is a single executable. Only consume
//! versioned assets from this repository, never a URL supplied by the WebView.
use anyhow::{bail, ensure, Context, Result};
use reqwest::blocking::Client;
use semver::Version;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tempfile::NamedTempFile;

const REPO: &str = "Yu-allegro/allegro-voice";
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const MAX_BYTES: u64 = 100 * 1024 * 1024;
static INSTALLING: AtomicBool = AtomicBool::new(false);

pub fn installing() -> bool {
    INSTALLING.load(Ordering::SeqCst)
}

#[derive(Serialize, Debug)]
pub struct Update {
    version: String,
    notes: String,
    size: u64,
    digest: String,
}
fn filename(version: &str) -> String {
    format!("AllegroVoice-Studio-{version}-win-x64.exe")
}
fn select(releases: &[Value], current: &Version) -> Result<Option<Update>> {
    let mut best = None;
    for release in releases {
        if release["draft"] != false {
            continue;
        }
        let Some(tag) = release["tag_name"]
            .as_str()
            .and_then(|t| t.strip_prefix('v'))
        else {
            continue;
        };
        let Ok(v) = Version::parse(tag) else {
            continue;
        };
        if v.major != 2
            || !v.build.is_empty()
            || v <= *current
            || (current.pre.is_empty() && (!v.pre.is_empty() || release["prerelease"] == true))
        {
            continue;
        }
        let name = filename(tag);
        if let Some(asset) = release["assets"].as_array().and_then(|list| {
            list.iter()
                .find(|a| a["name"] == name && a["state"] == "uploaded")
        }) {
            if best.as_ref().is_none_or(|(last, _, _)| &v > last) {
                best = Some((v, asset, release))
            }
        }
    }
    let Some((version, asset, release)) = best else {
        return Ok(None);
    };
    let digest = asset["digest"]
        .as_str()
        .and_then(|s| s.strip_prefix("sha256:"))
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .context("新版缺少 SHA-256 校验信息")?;
    let size = asset["size"]
        .as_u64()
        .filter(|n| (1..=MAX_BYTES).contains(n))
        .context("更新包大小异常")?;
    Ok(Some(Update {
        version: version.to_string(),
        size,
        digest: digest.to_ascii_lowercase(),
        notes: crate::text(release, "body").chars().take(3000).collect(),
    }))
}
fn client() -> Result<Client> {
    Ok(Client::builder()
        .user_agent(concat!("AllegroVoice-Studio/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 5
                && matches!(
                    attempt.url().host_str(),
                    Some(
                        "github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                    )
                )
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()?)
}
fn latest(client: &Client) -> Result<Option<Update>> {
    let response = client
        .get(format!(
            "https://api.github.com/repos/{REPO}/releases?per_page=100"
        ))
        .timeout(Duration::from_secs(20))
        .send()
        .context("无法连接 GitHub，请检查网络")?;
    ensure!(
        response.status().is_success(),
        "检查更新失败，GitHub 返回 {}",
        response.status()
    );
    let releases: Vec<Value> = serde_json::from_reader(response.take(8 * 1024 * 1024))?;
    select(&releases, &Version::parse(CURRENT)?)
}
fn verified(mut stream: impl Read, release: &Update, dir: &Path) -> Result<NamedTempFile> {
    let mut tmp =
        NamedTempFile::new_in(dir).context("程序目录不可写，请将 Studio 放在可写目录后重试")?;
    let mut sha = Sha256::new();
    let mut bytes = 0;
    let mut buf = [0u8; 65536];
    loop {
        let n = stream.read(&mut buf)?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        ensure!(bytes <= release.size, "更新包超过预期大小");
        sha.update(&buf[..n]);
        tmp.write_all(&buf[..n])?;
    }
    ensure!(
        bytes == release.size && format!("{:x}", sha.finalize()) == release.digest,
        "更新包校验失败，已保留当前版本"
    );
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

// Windows allows renaming a running executable. Keep the original in a
// separate directory and restore it if either the move or launch fails.
fn replace(
    exe: &Path,
    tmp: NamedTempFile,
    launch: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<()> {
    let dir = exe.parent().context("无法确定安装位置")?;
    let backup_dir = tempfile::Builder::new()
        .prefix(&format!("Studio-backup-{CURRENT}-"))
        .tempdir_in(dir)?
        .keep();
    let backup = backup_dir.join("AllegroVoice.exe");
    fs::rename(exe, &backup).context("无法移动旧版本，请检查文件权限")?;
    let installed = tmp.into_temp_path().persist_noclobber(exe);
    if let Err(err) = installed {
        if !exe.exists() {
            fs::rename(&backup, exe)
                .with_context(|| format!("请从 {} 启动旧版本", backup.display()))?;
        }
        bail!("安装失败，旧版本已保留。{err}");
    }
    if let Err(err) = launch(exe) {
        fs::rename(exe, backup_dir.join("failed.bin"))
            .and_then(|_| fs::rename(&backup, exe))
            .with_context(|| format!("请从 {} 启动旧版本", backup.display()))?;
        bail!("启动失败，已恢复旧版本。{err}")
    }
    Ok(())
}
fn install(version: &str, digest: &str) -> Result<()> {
    let client = client()?;
    let release = latest(&client)?.context("没有可用的新版")?;
    ensure!(
        release.version == version && release.digest == digest,
        "发布内容已变化，请重新检查更新"
    );
    let exe = std::env::current_exe()?;
    let url = format!(
        "https://github.com/{REPO}/releases/download/v{version}/{}",
        filename(version)
    );
    let response = client.get(url).send().context("下载失败，请检查网络")?;
    ensure!(
        response.status().is_success(),
        "下载更新失败，GitHub 返回 {}",
        response.status()
    );
    let file = verified(response, &release, exe.parent().context("找不到应用目录")?)?;
    replace(&exe, file, |path| Command::new(path).spawn().map(|_| ()))
}
#[tauri::command]
pub async fn check_update() -> Result<Option<Update>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        client()
            .and_then(|c| latest(&c))
            .map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn install_update(app: AppHandle, version: String, digest: String) -> Result<(), String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("正在安装更新".into());
    }
    if app.state::<crate::Paths>().smoke || app.state::<crate::export::Exports>().active() {
        INSTALLING.store(false, Ordering::SeqCst);
        return Err("测试或导出期间无法安装更新".into());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        install(&version, &digest).map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    if result.is_ok() {
        app.exit(0)
    } else {
        INSTALLING.store(false, Ordering::SeqCst)
    }
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn release(v: &str) -> Value {
        json!({"draft":false,"tag_name":format!("v{v}"),"assets":[{"name":filename(v),"state":"uploaded","size":3,"digest":format!("sha256:{:x}",Sha256::digest(b"new"))}]})
    }
    #[test]
    fn versions_and_channels() -> Result<()> {
        let current = Version::parse("2.0.0-alpha.4")?;
        let mut draft = release("2.2.0");
        draft["draft"] = json!(true);
        let releases = [
            release("1.1.2"),
            release("2.0.0-alpha.3"),
            release("2.0.0-alpha.10"),
            release("2.0.0-alpha.5"),
            draft,
        ];
        assert_eq!(
            select(&releases, &current)?.unwrap().version,
            "2.0.0-alpha.10"
        );
        assert!(select(&[release("2.1.0-alpha.1")], &Version::parse("2.0.0")?)?.is_none());
        assert!(select(&[release("2.0.0-alpha.4"), release("1.1.2")], &current)?.is_none());
        let mut bad = release("2.0.0");
        bad["assets"][0]["digest"] = Value::Null;
        assert!(select(&[bad], &current).is_err());
        Ok(())
    }
    #[test]
    fn verify_install_and_rollback() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        let exe = dir.join("Studio.exe");
        fs::write(&exe, b"old")?;
        let update = select(&[release("2.0.0")], &Version::parse("2.0.0-alpha.1")?)?.unwrap();
        for invalid in [b"no".as_slice(), b"bad", b"more"] {
            assert!(verified(invalid, &update, dir).is_err());
        }
        assert!(replace(&exe, verified(&b"new"[..], &update, dir)?, |_| Err(
            std::io::Error::other("test")
        ))
        .is_err());
        assert_eq!(fs::read(&exe)?, b"old");
        replace(&exe, verified(&b"new"[..], &update, dir)?, |_| Ok(()))?;
        assert_eq!(fs::read(&exe)?, b"new");
        Ok(())
    }
    #[test]
    fn replace_running_copy() -> Result<()> {
        // Execute this test in a temporary copy, never move the real test runner.
        let this = std::env::current_exe()?;
        if this.file_name().unwrap() == "studio-replace-fixture.exe"
            && this.parent().unwrap().join("fixture").is_file()
        {
            let dir = this.parent().unwrap();
            let mut tmp = NamedTempFile::new_in(dir)?;
            std::io::copy(&mut fs::File::open(&this)?, &mut tmp)?;
            replace(&this, tmp, |new| {
                let status = Command::new(new)
                    .args(["--exact", "update::tests::versions_and_channels"])
                    .status()?;
                if !status.success() {
                    return Err(std::io::Error::other("restart failed"));
                }
                Ok(())
            })?;
            return Ok(());
        }
        let temp = tempfile::tempdir()?;
        let copy = temp.path().join("studio-replace-fixture.exe");
        fs::write(temp.path().join("fixture"), b"fixture")?;
        fs::copy(&this, &copy)?;
        let status = Command::new(&copy)
            .args(["--exact", "update::tests::replace_running_copy"])
            .status()?;
        assert!(status.success());
        assert!(fs::read_dir(temp.path())?
            .flatten()
            .any(|e| e.path().join("AllegroVoice.exe").is_file()));
        Ok(())
    }
    #[test]
    #[ignore = "queries public GitHub release metadata"]
    fn check_public_release_feed() -> Result<()> {
        let _ = latest(&client()?)?;
        Ok(())
    }
}
