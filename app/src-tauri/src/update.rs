//! The portable Studio distribution is a single executable. Only consume
//! versioned assets from this repository, never a URL supplied by the WebView.
use crate::hex_lower;
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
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
const MIRROR: Option<&str> = option_env!("STUDIO_CNB_REPO");
const KEY: Option<&str> = option_env!("STUDIO_UPDATE_PUBLIC_KEY");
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
        // blocking::Response::read applies this timeout per read, including
        // when a slow but progressing download exceeds it in total.
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 5
                && attempt.url().scheme() == "https"
                && matches!(
                    attempt.url().host_str(),
                    Some(
                        "github.com"
                            | "cnb.cool"
                            | "asset.cnb.cool"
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
fn check_status(status: reqwest::StatusCode) -> Result<()> {
    if matches!(status.as_u16(), 403 | 429) {
        bail!("更新源限制了当前请求，请稍后重试，或前往发布页手动下载。");
    }
    ensure!(status.is_success(), "更新源返回 {status}");
    Ok(())
}
fn signed_feed(data: &[u8], key: &str) -> Result<Vec<Value>> {
    #[derive(serde::Deserialize)]
    struct Envelope {
        payload: String,
        signature: String,
    }
    let doc: Envelope = serde_json::from_slice(data)?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, STANDARD.decode(key)?)
        .verify(doc.payload.as_bytes(), &STANDARD.decode(doc.signature)?)
        .map_err(|_| anyhow::anyhow!("CNB 更新清单签名无效"))?;
    Ok(serde_json::from_str(&doc.payload)?)
}
fn mirror_url(repo: &str, tag: &str, name: &str) -> String {
    format!("https://cnb.cool/{repo}/-/releases/download/{tag}/{name}")
}
fn mirror_latest(client: &Client, repo: &str, key: &str) -> Result<Option<Update>> {
    let mut data = Vec::new();
    let response = client
        .get(mirror_url(repo, "studio-index", "latest.json"))
        .timeout(Duration::from_secs(6))
        .send()?;
    check_status(response.status())?;
    response.take(8 * 1024 * 1024).read_to_end(&mut data)?;
    select(&signed_feed(&data, key)?, &Version::parse(CURRENT)?)
}
fn latest(client: &Client) -> Result<Option<Update>> {
    if let (Some(repo), Some(key)) = (MIRROR, KEY) {
        match mirror_latest(client, repo, key) {
            Ok(Some(update)) => return Ok(Some(update)),
            // GitHub can be ahead while the mirror is syncing.
            Ok(None) => return Ok(github_latest(client).unwrap_or(None)),
            Err(error) => {
                return github_latest(client)
                    .with_context(|| format!("CNB 检查失败 ({error})，GitHub 也无法检查更新"))
            }
        }
    }
    github_latest(client)
}
fn github_latest(client: &Client) -> Result<Option<Update>> {
    let response = client
        .get(format!(
            "https://api.github.com/repos/{REPO}/releases?per_page=100"
        ))
        .timeout(Duration::from_secs(8))
        .send()
        .context("无法连接 GitHub，请检查网络")?;
    check_status(response.status())?;
    let releases: Vec<Value> = serde_json::from_reader(response.take(8 * 1024 * 1024))?;
    select(&releases, &Version::parse(CURRENT)?)
}
fn verified(
    mut stream: impl Read,
    release: &Update,
    dir: &Path,
    mut report: impl FnMut(u64),
) -> Result<NamedTempFile> {
    let mut last = std::time::Instant::now();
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
        if bytes == release.size || last.elapsed() >= Duration::from_millis(150) {
            report(bytes);
            last = std::time::Instant::now();
        }
    }
    ensure!(
        bytes == release.size && hex_lower(sha.finalize()) == release.digest,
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
    if let Ok(hash) = backup_digest(&backup) {
        let _ = fs::write(backup_dir.join(".studio-backup"), hash);
    }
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
// Keep only backups made by this updater. Never recursively delete a
// directory, or discard a file replaced by the user after installation.
fn backup_digest(exe: &Path) -> Result<String> {
    let mut file = fs::File::open(exe)?;
    ensure!(file.metadata()?.len() <= MAX_BYTES, "备份文件过大");
    let mut sha = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        sha.update(&buf[..n]);
    }
    Ok(hex_lower(sha.finalize()))
}
fn prune(dir: &Path) -> Result<()> {
    use std::os::windows::fs::MetadataExt;
    let mut backups = vec![];
    for entry in fs::read_dir(dir)?.flatten() {
        let path = entry.path();
        if !entry
            .file_name()
            .to_string_lossy()
            .starts_with("Studio-backup-2.")
        {
            continue;
        }
        let marker = path.join(".studio-backup");
        let exe = path.join("AllegroVoice.exe");
        if [&path, &marker, &exe].iter().any(|p| {
            !p.symlink_metadata()
                .is_ok_and(|m| m.file_attributes() & 0x400 == 0)
        }) {
            continue;
        }
        let meta = marker.metadata()?;
        if meta.len() == 64 && exe.is_file() {
            backups.push((meta.modified()?, path));
        }
    }
    backups.sort_unstable_by(|a, b| b.cmp(a));
    for (_, path) in backups.into_iter().skip(2) {
        let marker = path.join(".studio-backup");
        let exe = path.join("AllegroVoice.exe");
        if backup_digest(&exe)? == fs::read_to_string(&marker)? {
            fs::remove_file(exe)?;
            fs::remove_file(marker)?;
            let _ = fs::remove_dir(path);
        }
    }
    Ok(())
}
pub fn initialized() -> Result<()> {
    let exe = std::env::current_exe()?;
    if exe
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("AllegroVoice.exe"))
    {
        prune(exe.parent().context("找不到应用目录")?)?;
    }
    Ok(())
}
fn install(version: &str, digest: &str, progress: tauri::ipc::Channel<u64>) -> Result<()> {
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
    let dir = exe.parent().context("找不到应用目录")?;
    let download = |url: String| -> Result<NamedTempFile> {
        let response = client.get(url).send().context("下载失败，请检查网络")?;
        check_status(response.status())?;
        verified(response, &release, dir, |bytes| {
            let _ = progress.send(bytes);
        })
    };
    let file = if let (Some(repo), Some(_)) = (MIRROR, KEY) {
        download(mirror_url(repo, &format!("v{version}"), &filename(version))).or_else(|_| {
            let _ = progress.send(0);
            download(url).context("CNB 和 GitHub 下载均失败")
        })?
    } else {
        download(url)?
    };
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
pub async fn install_update(
    app: AppHandle,
    version: String,
    digest: String,
    progress: tauri::ipc::Channel<u64>,
) -> Result<(), String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("正在安装更新".into());
    }
    if app.state::<crate::Paths>().smoke || app.state::<crate::export::Exports>().active() {
        INSTALLING.store(false, Ordering::SeqCst);
        return Err("测试或导出期间无法安装更新".into());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        install(&version, &digest, progress).map_err(|e| format!("{e:#}"))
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
        json!({"draft":false,"tag_name":format!("v{v}"),"assets":[{"name":filename(v),"state":"uploaded","size":3,"digest":format!("sha256:{}", hex_lower(Sha256::digest(b"new")))}]})
    }
    #[test]
    fn progress_and_backup_retention() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let update = select(&[release("2.1.0")], &Version::parse("2.0.0")?)?.unwrap();
        let mut received = 0;
        let _tmp = verified(&b"new"[..], &update, root, |n| received = n)?;
        assert_eq!(received, 3);
        for i in 0..4 {
            let path = root.join(format!("Studio-backup-2.0.0-{i}"));
            fs::create_dir(&path)?;
            let exe = path.join("AllegroVoice.exe");
            fs::write(&exe, b"old")?;
            if i != 0 {
                fs::write(path.join(".studio-backup"), backup_digest(&exe)?)?;
            }
        }
        prune(root)?;
        assert_eq!(
            fs::read_dir(root)?
                .flatten()
                .filter(|e| e.path().is_dir())
                .count(),
            3
        );
        assert!(root.join("Studio-backup-2.0.0-0/AllegroVoice.exe").exists());
        assert!(check_status(reqwest::StatusCode::TOO_MANY_REQUESTS)
            .unwrap_err()
            .to_string()
            .contains("手动下载"));
        Ok(())
    }
    #[test]
    fn authenticated_mirror() -> Result<()> {
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let pair = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        let key = STANDARD.encode(pair.public_key().as_ref());
        let payload = json!([release("2.3.0")]).to_string();
        let mut doc = json!({"payload": payload, "signature": STANDARD.encode(pair.sign(payload.as_bytes()).as_ref())});
        let feed = signed_feed(&serde_json::to_vec(&doc)?, &key)?;
        assert_eq!(
            select(&feed, &Version::parse("2.2.1")?)?.unwrap().version,
            "2.3.0"
        );
        doc["payload"] = json!("[]");
        assert!(signed_feed(&serde_json::to_vec(&doc)?, &key).is_err());
        Ok(())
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
            assert!(verified(invalid, &update, dir, |_| {}).is_err());
        }
        assert!(
            replace(&exe, verified(&b"new"[..], &update, dir, |_| {})?, |_| Err(
                std::io::Error::other("test")
            ))
            .is_err()
        );
        assert_eq!(fs::read(&exe)?, b"old");
        replace(&exe, verified(&b"new"[..], &update, dir, |_| {})?, |_| {
            Ok(())
        })?;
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
