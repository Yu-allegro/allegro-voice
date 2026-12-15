use crate::{atomic, catalog, num, read_json, text};
use anyhow::{bail, ensure, Context, Result};
use reqwest::blocking::Client;
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
const TABLES: [&str; 4] = [
    "systemLive2ds",
    "gameCharacters",
    "character2ds",
    "costume2ds",
];
const MIRRORS: [&str; 2] = [
    "https://metadata.pjsk.moe/jp",
    "https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main",
];
fn segment(value: &str) -> Result<&str> {
    ensure!(
        value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
            && value
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
        "数据版本或目录名无效"
    );
    Ok(value)
}
fn unpack(data: &[u8]) -> Result<Vec<u8>> {
    use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
    // The same on-disk format as the original backend's pjsk_crypto module.
    let bytes = cbc::Decryptor::<aes::Aes128>::new(FORMAT_KEY.into(), FORMAT_IV.into())
        .decrypt_padded_vec_mut::<Pkcs7>(data)
        .map_err(|_| anyhow::anyhow!("无法读取资源索引"))?;
    Ok(bytes)
}
fn packed(data: &[u8]) -> Result<V> {
    Ok(rmp_serde::from_slice(&unpack(data)?)?)
}
fn index(data: &[u8]) -> Result<HashMap<String, String>> {
    // Borrow names and hashes directly from the decrypted MessagePack.
    // Serde skips the large dependency lists and unrelated metadata.
    #[derive(serde::Deserialize)]
    struct Bundle<'a> {
        #[serde(borrow)]
        hash: Option<&'a str>,
    }
    #[derive(serde::Deserialize)]
    struct Manifest<'a> {
        #[serde(borrow)]
        bundles: HashMap<&'a str, Bundle<'a>>,
    }
    let bytes = unpack(data)?;
    let manifest: Manifest = rmp_serde::from_slice(&bytes)?;
    Ok(manifest
        .bundles
        .into_iter()
        .filter(|(name, _)| {
            [
                "live2d/",
                "sound/system_live2d/voice/",
                "area/",
                "worldmap/",
                "character_archive/",
            ]
            .iter()
            .any(|p| name.starts_with(p))
        })
        .map(|(k, v)| (k.to_owned(), v.hash.unwrap_or_default().to_owned()))
        .collect())
}
fn http() -> Result<Client> {
    Ok(Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .user_agent("UnityPlayer/2022.3.62f2 (UnityWebRequest/1.0, libcurl/8.5.0-DEV)")
        .timeout(Duration::from_secs(55))
        .connect_timeout(Duration::from_secs(8))
        .build()?)
}
fn version(client: &Client) -> Result<(V, &'static str)> {
    let mut failures = Vec::new();
    for base in MIRRORS {
        let response = client
            .get(format!("{base}/versions/current_version.json"))
            .timeout(Duration::from_secs(18))
            .send()
            .and_then(|r| r.error_for_status()?.json::<V>());
        match response {
            Err(err) => failures.push(format!("{base}：{}", err.without_url())),
            Ok(v) => {
                if [
                    "dataVersion",
                    "assetVersion",
                    "appVersion",
                    "appHash",
                    "assetHash",
                ]
                .iter()
                .all(|k| segment(text(&v, k)).is_ok())
                {
                    return Ok((v, base));
                }
                failures.push(format!("{base}：版本信息不完整"));
            }
        }
    }
    bail!(
        "无法取得日服版本，请检查网络或使用本地快照。{}",
        failures.join("，")
    )
}
struct Remote {
    client: Client,
    grant: reqwest::header::HeaderValue,
    base: String,
}
impl Remote {
    fn open(v: &V) -> Result<Self> {
        let client = http()?;
        let current;
        if text(v, "appHash").is_empty() {
            current = version(&client)?.0
        } else {
            current = v.clone()
        }
        let app = segment(text(&current, "appVersion"))?;
        let hash = segment(text(&current, "appHash"))?;
        let headers = |req: reqwest::blocking::RequestBuilder| {
            req.header("X-App-Version", app)
                .header("X-App-Hash", hash)
                .header("X-OS", "android")
                .header("X-Platform", "Android")
                .header("Accept", "application/octet-stream")
        };
        let info = packed(
            &headers(client.get(format!(
                "https://game-version.sekai.colorfulpalette.org/{app}/{hash}"
            )))
            .send()?
            .error_for_status()?
            .bytes()?,
        )?;
        let profile = segment(
            info["profile"]
                .as_str()
                .or_else(|| current["systemProfile"].as_str())
                .unwrap_or("production"),
        )?;
        let host = segment(text(&info, "assetbundleHostHash"))?;
        let signed = headers(client.post("https://issue.sekai.colorfulpalette.org/api/signature"))
            .header("Content-Type", "application/octet-stream")
            .body(Vec::new())
            .send()?
            .error_for_status()?;
        // The public resource service issues a short-lived CloudFront grant for
        // the manifest and bundle hosts. Keep it in memory for this client only.
        // The public API can combine several Set-Cookie fields on one line.
        let parts: Vec<_> = signed
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|header| header.to_str().ok())
            .flat_map(|line| line.split([',', ';']))
            .map(str::trim)
            .filter(|value| {
                matches!(
                    value.split_once('=').map(|p| p.0),
                    Some(
                        "CloudFront-Policy"
                            | "CloudFront-Signature"
                            | "CloudFront-Key-Pair-Id"
                            | "CloudFront-Expires"
                    )
                )
            })
            .collect();
        ensure!(parts.len() >= 3, "公开资源下载许可不完整");
        let mut grant = reqwest::header::HeaderValue::from_str(&parts.join("; "))?;
        grant.set_sensitive(true);
        Ok(Self {
            client,
            grant,
            base: format!("https://{profile}-{host}-assetbundle"),
        })
    }
    fn manifest(&self, v: &V) -> Result<Vec<u8>> {
        let (a, h) = (
            segment(text(v, "assetVersion"))?,
            segment(text(v, "assetHash"))?,
        );
        Ok(self
            .client
            .get(format!(
                "{}-info.sekai.colorfulpalette.org/api/version/{a}/{h}/os/android",
                self.base
            ))
            .header(reqwest::header::COOKIE, self.grant.clone())
            .header("Accept", "application/octet-stream")
            .timeout(Duration::from_secs(90))
            .send()?
            .error_for_status()?
            .bytes()?
            .to_vec())
    }
}

pub struct Library {
    pub dir: PathBuf,
    pub catalog: V,
    version: V,
    snapshot: Option<PathBuf>,
    hashes: HashMap<String, String>,
    remote: Mutex<Option<Remote>>,
    pub work: Mutex<()>,
    pub audio: Mutex<Option<(String, Vec<cridecoder::acb::DecodedAcbTrack>)>>,
}
impl Library {
    pub fn load(dir: &Path, local: &str, mode: &str) -> Result<Self> {
        let saved = read_json(&dir.join("library.json")).unwrap_or(V::Null);
        let mut master = json!({});
        let mut snapshot = None;
        let mut hashes = HashMap::new();
        let mut remote = None;
        let mut ver = V::Null;
        let pinned = mode == "resume" && saved["mode"] == "local" && saved["root"] == local;
        if mode == "local" || pinned {
            ensure!(!local.is_empty(), "请先设置快照目录");
            let root = Path::new(local);
            let active = if pinned {
                saved.clone()
            } else {
                read_json(&root.join("active-snapshot.json"))?
            };
            let id = segment(text(&active, "id"))?;
            let parent = root.join("snapshots").canonicalize()?;
            let path = parent.join(id).canonicalize()?;
            ensure!(path.starts_with(&parent), "快照目录无效");
            let info = read_json(&path.join("manifest.json"))?;
            ver = info["version"].clone();
            for part in info["parts"].as_array().context("快照无分片")? {
                let p = path.join(text(part, "name")).canonicalize()?;
                ensure!(p.starts_with(&path) && p.is_file(), "快照分片无效");
                let mut data = packed(&fs::read(p)?)?;
                for t in TABLES {
                    if data[t].is_array() {
                        master[t] = data[t].take()
                    }
                }
            }
            if path.join("asset-index.bin").is_file() {
                hashes = index(&fs::read(path.join("asset-index.bin"))?)?
            }
            snapshot = Some(path);
        } else {
            let mut sync = None;
            if mode == "public" {
                let client = http()?;
                let (v, base) = version(&client)?;
                ver = v;
                sync = Some((client, base))
            } else if saved["public"].is_object() {
                ver = saved["public"].clone()
            } else if let Ok(legacy) = read_json(&dir.join("session.json")) {
                let old = &legacy["version_info"];
                ver = json!({"dataVersion":old["dataVersion"],"assetVersion":old["assetVersion"],"appVersion":old["appVersion"],"assetHash":old["assetHash"],"appHash":old["appHash"]})
            }
            if !text(&ver, "dataVersion").is_empty() {
                let root = dir.join("master").join(segment(text(&ver, "dataVersion"))?);
                for t in TABLES {
                    let path = root.join(format!("{t}.json"));
                    let mut rows = read_json(&path).unwrap_or(V::Null);
                    if !rows.is_array() {
                        if let Some((client, base)) = &sync {
                            for url in std::iter::once(*base)
                                .chain(MIRRORS.into_iter().filter(|u| u != base))
                            {
                                if let Ok(r) = client
                                    .get(format!("{url}/master/{t}.json"))
                                    .send()
                                    .and_then(|r| r.error_for_status()?.json::<V>())
                                {
                                    if r.is_array() {
                                        rows = r;
                                        break;
                                    }
                                }
                            }
                            ensure!(rows.is_array(), "下载数据表 {t} 失败");
                            atomic(&path, &serde_json::to_vec(&rows)?)?
                        }
                    }
                    master[t] = rows;
                }
                if let Ok(av) = segment(text(&ver, "assetVersion")) {
                    let path = dir.join("manifest").join(format!("{av}.bin"));
                    if let Ok(idx) = fs::read(&path)
                        .ok()
                        .and_then(|b| index(&b).ok())
                        .context("无索引")
                    {
                        hashes = idx
                    } else if sync.is_some() {
                        let r = Remote::open(&ver)?;
                        let bytes = r.manifest(&ver)?;
                        hashes = index(&bytes)?;
                        atomic(&path, &bytes)?;
                        remote = Some(r)
                    }
                }
            }
        }
        let ready = master["systemLive2ds"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty());
        ensure!(ready || mode == "resume", "语音列表为空");
        let catalog = catalog::build(&master, |name| {
            hashes.is_empty() || hashes.contains_key(name)
        });
        if mode != "resume" {
            let pref = if let Some(p) = &snapshot {
                json!({"mode":"local","root":local,"id":p.file_name().unwrap().to_string_lossy(),"public":saved["public"]})
            } else {
                json!({"mode":"public","public":ver})
            };
            atomic(&dir.join("library.json"), &serde_json::to_vec(&pref)?)?
        }
        Ok(Self {
            dir: dir.into(),
            catalog,
            version: ver,
            snapshot,
            hashes,
            remote: Mutex::new(remote),
            work: Mutex::new(()),
            audio: Mutex::new(None),
        })
    }
    pub fn groups(&self) -> impl Iterator<Item = &V> {
        ["birthdayGroups", "otherGroups"]
            .into_iter()
            .flat_map(|k| self.catalog[k].as_array().into_iter().flatten())
    }
    pub fn entry(&self, id: u64) -> Result<&V> {
        self.groups()
            .flat_map(|g| g["entries"].as_array().into_iter().flatten())
            .find(|e| num(e, "id") == id)
            .context("找不到语音")
    }
    pub fn status(&self, local: &str, ffmpeg: Option<PathBuf>) -> V {
        json!({"ready":self.groups().next().is_some(),"mode":if self.snapshot.is_some(){"local"}else{"public"},"dataVersion":text(&self.version,"dataVersion"),"assetVersion":text(&self.version,"assetVersion"),"appVersion":text(&self.version,"appVersion"),"localServerDir":local,"hasLocalServer":!local.is_empty()&&Path::new(local).join("active-snapshot.json").is_file(),"bundleCount":self.hashes.len(),"ffmpegAvailable":ffmpeg.is_some(),"ffmpegPath":ffmpeg})
    }
    pub fn bundle(&self, name: &str) -> Result<Vec<u8>> {
        ensure!(
            name.split('/').all(|s| !s.is_empty()
                && s != "."
                && s != ".."
                && !s.contains(['\\', ':', '?', '#', '%'])),
            "无效的资源名"
        );
        if let Some(s) = &self.snapshot {
            let p = s.join("assets").join(format!("{:x}", Sha256::digest(name)));
            if p.is_file() {
                return Ok(fs::read(p)?);
            }
        }
        let hash = self
            .hashes
            .get(name)
            .map(String::as_str)
            .unwrap_or_default();
        let path = self
            .dir
            .join("bundles")
            .join(format!("{:x}", Sha256::digest(format!("{name}|{hash}"))));
        if path.is_file() {
            return Ok(fs::read(path)?);
        }
        ensure!(
            self.hashes.contains_key(name),
            "资源尚未同步或不存在 {name}"
        );
        let a = segment(text(&self.version, "assetVersion"))?;
        let h = segment(text(&self.version, "assetHash"))?;
        let mut guard = self.remote.lock().unwrap();
        for attempt in 0..2 {
            if guard.is_none() {
                *guard = Some(Remote::open(&self.version)?)
            }
            let r = guard.as_ref().unwrap();
            let response = r
                .client
                .get(format!(
                    "{}.sekai.colorfulpalette.org/{a}/{h}/android/{name}",
                    r.base
                ))
                .header(reqwest::header::COOKIE, r.grant.clone())
                .send()?;
            if response.status() == 403 && attempt == 0 {
                *guard = None;
                continue;
            }
            let raw = response.error_for_status()?.bytes()?;
            atomic(&path, &raw)?;
            return Ok(raw.to_vec());
        }
        bail!("资源下载失败")
    }
}

const FORMAT_KEY: &[u8; 16] = b"g2fcC0ZczN9MTJ61";
const FORMAT_IV: &[u8; 16] = b"msx3IV0i9XE5uYZ1";
#[cfg(test)]
mod network_check {
    #[test]
    #[ignore = "requires network and downloads the public asset index"]
    fn public_sync() -> anyhow::Result<()> {
        let dir = std::env::var_os("ALLEGRO_PUBLIC_FIXTURE")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("allegro-public-test"));
        let lib = super::Library::load(&dir, "", "public")?;
        assert!(lib.groups().next().is_some());
        assert!(!lib.hashes.is_empty());
        let entry = lib.entry(7441)?;
        let p = crate::assets::prepare(&lib, entry, "")?;
        assert!(p["motionUrl"].is_string());
        Ok(())
    }
}

// Import only resource directories. Keep the old profile and active library untouched.
fn copy_assets(source: &Path, target: &Path) -> Result<()> {
    if !source.is_dir() || source.symlink_metadata()?.file_type().is_symlink() {
        return Ok(());
    }
    std::fs::create_dir_all(target)?;
    for row in std::fs::read_dir(source)? {
        let row = row?;
        let ty = row.file_type()?;
        let dest = target.join(row.file_name());
        if ty.is_dir() {
            copy_assets(&row.path(), &dest)?
        } else if ty.is_file() && !dest.exists() {
            let mut src = std::fs::File::open(row.path())?;
            let mut tmp = tempfile::NamedTempFile::new_in(target)?;
            std::io::copy(&mut src, &mut tmp)?;
            tmp.persist_noclobber(&dest)?;
        }
    }
    Ok(())
}
pub fn import_resources(source: &Path, dir: &Path) -> Result<Library> {
    ensure!(
        source.join("master").is_dir() && source.join("unpacked").is_dir(),
        "没有找到旧版语音缓存"
    );
    let legacy = read_json(&source.join("session.json"))?;
    let v = &legacy["version_info"];
    let dv = segment(text(v, "dataVersion"))?;
    let av = segment(text(v, "assetVersion"))?;
    ensure!(
        source
            .join("master")
            .join(dv)
            .join("systemLive2ds.json")
            .is_file()
            && source.join("manifest").join(format!("{av}.bin")).is_file(),
        "旧版语音缓存不完整，请同步公开数据"
    );
    for sub in ["master", "manifest", "bundles", "unpacked"] {
        copy_assets(&source.join(sub), &dir.join(sub))?
    }
    // Never bring over account settings or runtime session data.
    let version = json!({"dataVersion":dv,"assetVersion":av,"appVersion":v["appVersion"],"assetHash":v["assetHash"],"appHash":v["appHash"]});
    let prefs = json!({"mode":"public","public":version});
    if !dir.join("library.json").exists() {
        atomic(&dir.join("library.json"), &serde_json::to_vec(&prefs)?)?
    }
    Library::load(dir, "", "resume")
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn projected_index_preserves_hashes_and_ignores_unrelated_assets() -> Result<()> {
        use aes::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
        let manifest = json!({"bundles":{
            "live2d/model/test":{"hash":"one","dependencies":["large","list"]},
            "sound/system_live2d/voice/clip":{"hash":"two"},
            "area/common_bg":{},
            "music/unrelated":{"hash":"ignored"}
        }});
        let data = rmp_serde::to_vec(&manifest)?;
        let packed = cbc::Encryptor::<aes::Aes128>::new(FORMAT_KEY.into(), FORMAT_IV.into())
            .encrypt_padded_vec_mut::<Pkcs7>(&data);
        let projected = index(&packed)?;
        assert_eq!(projected.len(), 3);
        assert_eq!(projected["live2d/model/test"], "one");
        assert_eq!(projected["sound/system_live2d/voice/clip"], "two");
        assert_eq!(projected["area/common_bg"], "");
        assert!(index(&packed[..packed.len() - 1]).is_err());
        Ok(())
    }
    #[test]
    fn path_segments() {
        for name in ["../secret", ".", "..", "x/y", "c:\\data", ""] {
            assert!(segment(name).is_err())
        }
        assert!(segment("7.2.0.11").is_ok());
    }
    #[test]
    fn import_keeps_private_files_out() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let src = temp.path().join("old");
        let out = temp.path().join("new");
        for p in [
            "master/1/systemLive2ds.json",
            "manifest/2.bin",
            "unpacked/entries/1.ready",
            "config.json",
        ] {
            atomic(&src.join(p), br#"[{"id":1,"characterId":1}]"#)?
        }
        atomic(
            &src.join("session.json"),
            br#"{"version_info":{"dataVersion":"1","assetVersion":"2"},"private":"do-not-copy"}"#,
        )?;
        let lib = import_resources(&src, &out)?;
        assert!(lib.entry(1).is_ok());
        assert!(out.join("unpacked/entries/1.ready").is_file());
        assert!(!out.join("config.json").exists());
        assert!(!out.join("session.json").exists());
        assert!(!fs::read_to_string(out.join("library.json"))?.contains("do-not-copy"));
        Ok(())
    }
    #[test]
    fn local_snapshot_is_pinned_and_failure_is_non_destructive() -> Result<()> {
        use aes::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let local = root.to_str().unwrap();
        let dir = root.join("cache");
        let current = root.join("active-snapshot.json");
        for (id, entry) in [("a", 1), ("b", 2)] {
            let p = root.join("snapshots").join(id);
            atomic(
                &p.join("manifest.json"),
                br#"{"parts":[{"name":"master.bin"}]}"#,
            )?;
            let raw = rmp_serde::to_vec(&json!({"systemLive2ds":[{"id":entry,"characterId":1}]}))?;
            let data = cbc::Encryptor::<aes::Aes128>::new(FORMAT_KEY.into(), FORMAT_IV.into())
                .encrypt_padded_vec_mut::<Pkcs7>(&raw);
            atomic(&p.join("master.bin"), &data)?;
        }
        atomic(&current, br#"{"id":"a"}"#)?;
        assert!(Library::load(&dir, local, "local")?.entry(1).is_ok());
        atomic(&current, br#"{"id":"b"}"#)?;
        assert!(Library::load(&dir, local, "resume")?.entry(1).is_ok());
        assert!(Library::load(&dir, local, "local")?.entry(2).is_ok());
        atomic(&current, br#"{"id":".."}"#)?;
        assert!(Library::load(&dir, local, "local").is_err());
        assert!(Library::load(&dir, local, "resume")?.entry(2).is_ok());
        Ok(())
    }
}
