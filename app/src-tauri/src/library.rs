use crate::{atomic, catalog, num, read_json, text, LockExt};
use anyhow::{bail, ensure, Context, Result};
use reqwest::blocking::Client;
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
mod mirror;
mod probe;
pub use mirror::BASE as MIRROR_URL;

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AssetSource {
    #[default]
    Auto,
    Official,
    MoeSekai,
}

impl AssetSource {
    fn id(self) -> &'static str {
        match self {
            Self::Official => "official",
            Self::MoeSekai => "moesekai",
            Self::Auto => "auto",
        }
    }
    fn fetch<T>(
        self,
        prefer_mirror: bool,
        official: impl FnOnce() -> Result<T>,
        mirror: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        match self {
            Self::Official => {
                official().context("日服官方资源不可用，可在「数据来源」改用自动或 MoeSekai 镜像")
            }
            Self::MoeSekai => mirror().context("MoeSekai 镜像不可用"),
            Self::Auto if prefer_mirror => mirror().or_else(|e| {
                official().with_context(|| format!("MoeSekai 镜像失败（{e}），官方资源也不可用"))
            }),
            Self::Auto => official().or_else(|e| {
                mirror().with_context(|| format!("官方资源失败（{e}），MoeSekai 镜像也不可用"))
            }),
        }
    }
}

const TABLES: [&str; 6] = [
    "systemLive2ds",
    "gameCharacters",
    "character2ds",
    "costume2ds",
    "costume2dGroups",
    "characterArchiveVoices",
];

fn optional_table(t: &str) -> bool {
    matches!(t, "costume2dGroups" | "characterArchiveVoices")
}
#[derive(Default, Copy, Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MasterSource {
    #[default]
    MoeSekai,
    GitHub,
    Haruki,
    Kotori,
}

impl MasterSource {
    fn order(self) -> [Self; 4] {
        let mut sources = [Self::MoeSekai, Self::GitHub, Self::Haruki, Self::Kotori];
        sources.sort_by_key(|source| *source != self);
        sources
    }

    fn url(self) -> &'static str {
        match self {
            Self::MoeSekai => "https://metadata.pjsk.moe/jp",
            Self::GitHub => {
                "https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main"
            }
            Self::Haruki => {
                "https://raw.githubusercontent.com/Team-Haruki/haruki-sekai-master/main"
            }
            Self::Kotori => "https://raw.githubusercontent.com/kotori8823/sekai-master-db/master",
        }
    }

    pub fn list() -> V {
        json!(Self::default()
            .order()
            .map(|id| json!({"id":id,"url":id.url()})))
    }

    fn table_url(self, table: &str) -> String {
        let base = self.url();
        if self == Self::Kotori {
            format!("{base}/{table}.json")
        } else {
            format!("{base}/master/{table}.json")
        }
    }
    fn normalize(self, raw: V) -> Result<V> {
        let value = if self == Self::Kotori {
            json!({"dataVersion":raw["data_version"], "assetVersion":raw["asset_version"],
                "appVersion":raw["app_version"],"appHash":raw["app_hash"],"assetHash":raw["asset_hash"]})
        } else {
            raw
        };
        for field in [
            "dataVersion",
            "assetVersion",
            "appVersion",
            "appHash",
            "assetHash",
        ] {
            segment(text(&value, field)).context("版本信息不完整")?;
        }
        Ok(value)
    }
    fn version(self, client: &Client) -> Result<V> {
        self.version_for(client, Duration::from_secs(18))
    }
    fn version_for(self, client: &Client, timeout: Duration) -> Result<V> {
        let file = if self == Self::Kotori {
            "versions.json"
        } else {
            "versions/current_version.json"
        };
        let raw = client
            .get(format!("{}/{file}", self.url()))
            .timeout(timeout)
            .send()?
            .error_for_status()?
            .json::<V>()?;
        self.normalize(raw)
    }
}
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
pub fn unmask_header(bytes: &mut [u8]) {
    for (i, b) in bytes.iter_mut().take(128).enumerate() {
        if i % 8 < 5 {
            *b ^= 255;
        }
    }
}

fn unpack(data: &[u8]) -> Result<Vec<u8>> {
    use aes::cipher::{block_padding::Pkcs7, BlockModeDecrypt, KeyIvInit};
    // The same on-disk format as the original backend's pjsk_crypto module.
    let bytes = cbc::Decryptor::<aes::Aes128>::new(FORMAT_KEY.into(), FORMAT_IV.into())
        .decrypt_padded_vec::<Pkcs7>(data)
        .map_err(|_| anyhow::anyhow!("无法读取资源索引"))?;
    Ok(bytes)
}
fn packed(data: &[u8]) -> Result<V> {
    Ok(rmp_serde::from_slice(&unpack(data)?)?)
}
fn relevant(name: &str) -> bool {
    [
        "live2d/",
        "sound/system_live2d/voice/",
        "area/",
        "worldmap/",
        "character_archive/",
    ]
    .iter()
    .any(|p| name.starts_with(p))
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
        .filter(|(name, _)| relevant(name))
        .map(|(k, v)| (k.to_owned(), v.hash.unwrap_or_default().to_owned()))
        .collect())
}
fn http() -> Result<Client> {
    http_with_timeout(Duration::from_secs(55))
}
fn http_with_timeout(timeout: Duration) -> Result<Client> {
    Ok(Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .user_agent(format!(
            "UnityPlayer/{} (UnityWebRequest/1.0, libcurl/8.5.0-DEV)",
            crate::UNITY_VERSION
        ))
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(8).min(timeout))
        .build()?)
}
fn retry<T>(mut get: impl FnMut() -> reqwest::Result<T>) -> reqwest::Result<T> {
    for delay in [300, 900] {
        match get() {
            Err(e)
                if e.is_timeout()
                    || e.is_connect()
                    || e.status().is_some_and(|s| s.is_server_error()) =>
            {
                std::thread::sleep(Duration::from_millis(delay))
            }
            result => return result,
        }
    }
    get()
}
fn version(client: &Client, preferred: MasterSource) -> Result<(V, MasterSource)> {
    let mut failures = Vec::new();
    for source in preferred.order() {
        match source.version(client) {
            Ok(v) => return Ok((v, source)),
            Err(err) => failures.push(format!("{source:?}：{err}")),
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
    fn open(v: &V, preferred: MasterSource) -> Result<Self> {
        let client = http()?;
        let current = if text(v, "appHash").is_empty() {
            version(&client, preferred)?.0
        } else {
            v.clone()
        };
        Self::connect(client, &current)
    }
    fn connect(client: Client, current: &V) -> Result<Self> {
        let app = segment(text(current, "appVersion"))?;
        let hash = segment(text(current, "appHash"))?;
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
    fn bundle_request(&self, v: &V, name: &str) -> Result<reqwest::blocking::RequestBuilder> {
        let a = segment(text(v, "assetVersion"))?;
        let h = segment(text(v, "assetHash"))?;
        Ok(self
            .client
            .get(format!(
                "{}.sekai.colorfulpalette.org/{a}/{h}/android/{name}",
                self.base
            ))
            .header(reqwest::header::COOKIE, self.grant.clone()))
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

#[derive(Default)]
struct ResourceLocks(Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>);

impl ResourceLocks {
    fn get(&self, key: &Path) -> Arc<Mutex<()>> {
        let mut locks = self.0.acquire();
        if let Some(lock) = locks.get(key).and_then(Weak::upgrade) {
            return lock;
        }
        if locks.len() >= 128 {
            locks.retain(|_, lock| lock.strong_count() != 0);
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(key.to_owned(), Arc::downgrade(&lock));
        lock
    }
}

#[derive(Default)]
pub struct Origins(Mutex<Vec<&'static str>>);
impl Origins {
    fn record(&self, origin: &'static str) {
        let mut current = self.0.acquire();
        if !current.contains(&origin) {
            current.push(origin);
        }
    }
    pub fn list(&self) -> V {
        let current = self.0.acquire();
        if current.is_empty() {
            json!(["cache"])
        } else {
            json!(*current)
        }
    }
}

type AudioTracks = Arc<Vec<cridecoder::acb::DecodedAcbTrack>>;

pub struct Library {
    pub dir: PathBuf,
    pub catalog: V,
    version: V,
    preferred: MasterSource,
    version_source: Option<MasterSource>,
    snapshot: Option<PathBuf>,
    hashes: HashMap<String, String>,
    pub asset_source: Mutex<AssetSource>,
    measurements: Mutex<probe::Report>,
    activity: probe::Activity,
    mirror: Mutex<Option<Arc<mirror::Mirror>>>,
    remote: Mutex<Option<Arc<Remote>>>,
    locks: ResourceLocks,
    pub audio: Mutex<Option<(String, AudioTracks)>>,
}
impl Library {
    pub fn load(dir: &Path, local: &str, mode: &str) -> Result<Self> {
        Self::load_with_source(dir, local, mode, None, AssetSource::default())
    }

    pub fn load_with_source(
        dir: &Path,
        local: &str,
        mode: &str,
        manual: Option<MasterSource>,
        asset_source: AssetSource,
    ) -> Result<Self> {
        let saved = read_json(&dir.join("library.json")).unwrap_or(V::Null);
        let mut preferred = manual.unwrap_or_default();
        let mut measurements = probe::Report::default();
        let mut activity = probe::Activity::default();
        let mut version_source =
            serde_json::from_value::<MasterSource>(saved["versionSource"].clone()).ok();
        let mut master = json!({});
        let mut snapshot = None;
        let mut hashes = HashMap::new();
        let mut remote = None;
        let mut mirror = None;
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
            activity.tables.push("local".into());
            if !hashes.is_empty() {
                activity.index = Some("local");
            }
        } else {
            let mut sync = None;
            if mode == "public" {
                let client = http()?;
                let rows = if manual.is_none() {
                    probe::masters(&saved["public"])
                } else {
                    Vec::new()
                };
                let (v, source) = if manual.is_some() {
                    version(&client, preferred)?
                } else {
                    probe::winner(&rows)?
                };
                let order = probe::order(&rows, source);
                if manual.is_none() {
                    measurements.set_masters(rows);
                }
                preferred = source;
                version_source = Some(source);
                ver = v;
                sync = Some((client, order))
            } else if saved["public"].is_object() {
                ver = saved["public"].clone()
            } else if let Ok(legacy) = read_json(&dir.join("session.json")) {
                let old = &legacy["version_info"];
                ver = json!({"dataVersion":old["dataVersion"],"assetVersion":old["assetVersion"],"appVersion":old["appVersion"],"assetHash":old["assetHash"],"appHash":old["appHash"]})
            }
            if !text(&ver, "dataVersion").is_empty() {
                let root = dir.join("master").join(segment(text(&ver, "dataVersion"))?);
                // All parallel downloads share one version check per fallback.
                let compatible: [std::sync::OnceLock<bool>; 4] = Default::default();
                let table = |t: &str| -> Result<(V, String)> {
                    let path = root.join(format!("{t}.json"));
                    let rows = read_json(&path).unwrap_or(V::Null);
                    let Some((client, order)) = &sync else {
                        return Ok((rows, "cache".into()));
                    };
                    if rows.as_array().is_some_and(|rows| !rows.is_empty()) {
                        return Ok((rows, "cache".into()));
                    }
                    for (i, &source) in order.iter().enumerate() {
                        if i != 0
                            && !*compatible[i].get_or_init(|| {
                                source.version(client).is_ok_and(|v| {
                                    v["dataVersion"] == ver["dataVersion"]
                                        && v["assetVersion"] == ver["assetVersion"]
                                })
                            })
                        {
                            continue;
                        }
                        if let Ok(rows) = retry(|| {
                            client
                                .get(source.table_url(t))
                                .send()?
                                .error_for_status()?
                                .json::<V>()
                        }) {
                            if rows.as_array().is_some_and(|rows| !rows.is_empty()) {
                                atomic(&path, &serde_json::to_vec(&rows)?)?;
                                return Ok((
                                    rows,
                                    json!(source).as_str().unwrap_or_default().to_owned(),
                                ));
                            }
                        }
                    }
                    if optional_table(t) {
                        return Ok((V::Null, String::new()));
                    }
                    bail!("下载数据表 {t} 失败")
                };
                std::thread::scope(|scope| -> Result<()> {
                    let tasks = TABLES.map(|t| (t, scope.spawn(move || table(t))));
                    for (t, task) in tasks {
                        let (rows, origin) = task
                            .join()
                            .map_err(|_| anyhow::anyhow!("读取数据表 {t} 失败"))??;
                        master[t] = rows;
                        if !origin.is_empty() && !activity.tables.contains(&origin) {
                            activity.tables.push(origin);
                        }
                    }
                    Ok(())
                })?;
                if let Ok(av) = segment(text(&ver, "assetVersion")) {
                    if sync.is_some() && asset_source == AssetSource::Auto {
                        measurements.test_assets(&ver);
                    }
                    let path = dir.join("manifest").join(format!("{av}.bin"));
                    let cached = fs::read(&path).ok().and_then(|bytes| index(&bytes).ok());
                    if let Some(idx) = cached {
                        activity.index = Some("cache");
                        hashes = idx;
                    } else if let Ok(m) = mirror::Mirror::load(dir, &ver, false) {
                        activity.index = Some("cache");
                        hashes = m.hashes();
                        mirror = Some(m);
                    } else if sync.is_some() {
                        let (idx, origin) = asset_source.fetch(
                            measurements.prefer_mirror(&ver, asset_source),
                            || {
                                let r = Remote::open(&ver, preferred)?;
                                let bytes = r.manifest(&ver)?;
                                let idx = index(&bytes)?;
                                atomic(&path, &bytes)?;
                                remote = Some(r);
                                Ok((idx, AssetSource::Official))
                            },
                            || {
                                let m = mirror::Mirror::load(dir, &ver, true)?;
                                let idx = m.hashes();
                                mirror = Some(m);
                                Ok((idx, AssetSource::MoeSekai))
                            },
                        )?;
                        hashes = idx;
                        activity.index = Some(origin.id());
                        measurements.used(origin);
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
            let mut pref = if let Some(p) = &snapshot {
                json!({"mode":"local","root":local,"id":p.file_name().unwrap().to_string_lossy(),"public":saved["public"]})
            } else {
                json!({"mode":"public","public":ver})
            };
            pref["versionSource"] = json!(version_source);
            atomic(&dir.join("library.json"), &serde_json::to_vec(&pref)?)?
        }
        Ok(Self {
            dir: dir.into(),
            catalog,
            version: ver,
            preferred,
            version_source,
            snapshot,
            hashes,
            asset_source: Mutex::new(asset_source),
            measurements: Mutex::new(measurements),
            activity,
            mirror: Mutex::new(mirror.map(Arc::new)),
            remote: Mutex::new(remote.map(Arc::new)),
            locks: ResourceLocks::default(),
            audio: Mutex::new(None),
        })
    }
    pub fn source_info(&self, test: bool) -> Result<V> {
        let mut report = self.measurements.acquire();
        if test {
            let rows = probe::masters(&self.version);
            let v = if text(&self.version, "assetVersion").is_empty() {
                probe::winner(&rows).map(|(v, _)| v).unwrap_or_default()
            } else {
                self.version.clone()
            };
            report.set_masters(rows);
            report.test_assets(&v);
        }
        Ok(json!({"measurements":*report,"actual":self.activity.info()}))
    }
    pub fn resource_lock(&self, key: &Path) -> Arc<Mutex<()>> {
        self.locks.get(key)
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
        json!({"versionSource":self.version_source.filter(|_|self.snapshot.is_none()),"ready":self.groups().next().is_some(),"mode":if self.snapshot.is_some(){"local"}else{"public"},"dataVersion":text(&self.version,"dataVersion"),"assetVersion":text(&self.version,"assetVersion"),"appVersion":text(&self.version,"appVersion"),"localServerDir":local,"hasLocalServer":!local.is_empty()&&Path::new(local).join("active-snapshot.json").is_file(),"bundleCount":self.hashes.len(),"ffmpegAvailable":ffmpeg.is_some(),"ffmpegPath":ffmpeg})
    }
    pub fn bundle(&self, name: &str, origins: &Origins) -> Result<Vec<u8>> {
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
                let bytes = fs::read(p)?;
                origins.record("local");
                return Ok(bytes);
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
        self.cached_bundle(&path, origins, || self.download_bundle(name, hash))
    }
    fn cached_bundle(
        &self,
        path: &Path,
        origins: &Origins,
        download: impl FnOnce() -> Result<(Vec<u8>, AssetSource)>,
    ) -> Result<Vec<u8>> {
        let lock = self.resource_lock(path);
        let _guard = lock.acquire();
        if path.is_file() {
            let bytes = fs::read(path)?;
            origins.record("cache");
            return Ok(bytes);
        }
        let (raw, origin) = download()?;
        atomic(path, &raw)?;
        origins.record(origin.id());
        *self.activity.last_download.acquire() = Some(origin);
        Ok(raw)
    }
    fn download_bundle(&self, name: &str, hash: &str) -> Result<(Vec<u8>, AssetSource)> {
        ensure!(
            self.hashes.contains_key(name),
            "资源尚未同步或不存在 {name}"
        );
        let policy = *self.asset_source.acquire();
        let prefer_mirror = self
            .measurements
            .acquire()
            .prefer_mirror(&self.version, policy);
        let (raw, origin) = policy.fetch(
            prefer_mirror,
            || Ok((self.official_bundle(name)?, AssetSource::Official)),
            || {
                let mut mirror = self.mirror.acquire();
                if mirror.is_none() {
                    *mirror = Some(Arc::new(mirror::Mirror::load(
                        &self.dir,
                        &self.version,
                        true,
                    )?));
                }
                let client = mirror.clone().context("缺少镜像索引")?;
                drop(mirror);
                Ok((client.bundle(name, hash)?, AssetSource::MoeSekai))
            },
        )?;
        if policy == AssetSource::Auto {
            self.measurements.acquire().used(origin);
        }
        Ok((raw, origin))
    }
    fn official_bundle(&self, name: &str) -> Result<Vec<u8>> {
        for attempt in 0..2 {
            let mut guard = self.remote.acquire();
            if guard.is_none() {
                *guard = Some(Arc::new(Remote::open(&self.version, self.preferred)?))
            }
            let r = guard.clone().unwrap();
            drop(guard);
            let req = r.bundle_request(&self.version, name)?;
            let response = retry(|| {
                req.try_clone()
                    .expect("GET has no body")
                    .send()?
                    .error_for_status()?
                    .bytes()
            });
            if response
                .as_ref()
                .is_err_and(|e| e.status() == Some(reqwest::StatusCode::FORBIDDEN))
                && attempt == 0
            {
                let mut guard = self.remote.acquire();
                if guard
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &r))
                {
                    *guard = None;
                }
                continue;
            }
            let raw = response?;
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
    fn bundle_download_is_shared_and_origins_are_request_local() -> Result<()> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let temp = tempfile::tempdir()?;
        let lib = Library::load(temp.path(), "", "resume")?;
        let path = temp.path().join("bundle");
        let downloads = AtomicUsize::new(0);
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| -> Result<()> {
            let tasks = [(); 4].map(|_| {
                scope.spawn(|| -> Result<V> {
                    let origins = Origins::default();
                    barrier.wait();
                    let data = lib.cached_bundle(&path, &origins, || {
                        downloads.fetch_add(1, Ordering::Relaxed);
                        Ok((vec![42], AssetSource::Official))
                    })?;
                    assert_eq!(data, [42]);
                    Ok(origins.list())
                })
            });
            let mut hits = vec![];
            for task in tasks {
                hits.push(task.join().unwrap()?);
            }
            assert_eq!(
                hits.iter().filter(|v| **v == json!(["official"])).count(),
                1
            );
            assert_eq!(hits.iter().filter(|v| **v == json!(["cache"])).count(), 3);
            Ok(())
        })?;
        assert_eq!(downloads.load(Ordering::Relaxed), 1);
        Ok(())
    }
    #[test]
    fn auto_falls_back_but_explicit_asset_sources_do_not() -> Result<()> {
        let fail = || -> Result<u32> { bail!("unavailable") };
        assert_eq!(AssetSource::Auto.fetch(false, fail, || Ok(1))?, 1);
        assert_eq!(AssetSource::Auto.fetch(true, || Ok(2), fail)?, 2);
        assert!(AssetSource::Official
            .fetch(false, fail, || panic!())
            .is_err());
        assert!(AssetSource::MoeSekai
            .fetch(true, || panic!(), fail)
            .is_err());
        Ok(())
    }
    #[test]
    fn projected_index_preserves_hashes_and_ignores_unrelated_assets() -> Result<()> {
        use aes::cipher::{block_padding::Pkcs7, BlockModeEncrypt, KeyIvInit};
        let manifest = json!({"bundles":{
            "live2d/model/test":{"hash":"one","dependencies":["large","list"]},
            "sound/system_live2d/voice/clip":{"hash":"two"},
            "area/common_bg":{},
            "music/unrelated":{"hash":"ignored"}
        }});
        let data = rmp_serde::to_vec(&manifest)?;
        let packed = cbc::Encryptor::<aes::Aes128>::new(FORMAT_KEY.into(), FORMAT_IV.into())
            .encrypt_padded_vec::<Pkcs7>(&data);
        let projected = index(&packed)?;
        assert_eq!(projected.len(), 3);
        assert_eq!(projected["live2d/model/test"], "one");
        assert_eq!(projected["sound/system_live2d/voice/clip"], "two");
        assert_eq!(projected["area/common_bg"], "");
        assert!(index(&packed[..packed.len() - 1]).is_err());
        Ok(())
    }
    #[test]
    fn master_source_priority_and_legacy_config() -> Result<()> {
        use MasterSource::*;
        let previous: crate::Config = serde_json::from_str(r#"{"outputDir":"old"}"#)?;
        assert_eq!(previous.master_source, MoeSekai);
        assert_eq!(
            previous.master_source.order(),
            [MoeSekai, GitHub, Haruki, Kotori]
        );
        let config: crate::Config = serde_json::from_str(r#"{"masterSource":"github"}"#)?;
        assert_eq!(
            config.master_source.order(),
            [GitHub, MoeSekai, Haruki, Kotori]
        );
        assert_eq!(Kotori.order(), [Kotori, MoeSekai, GitHub, Haruki]);
        assert!(Kotori
            .table_url("gameCharacters")
            .ends_with("/master/gameCharacters.json"));
        let v = Kotori.normalize(json!({"app_version":"7.2.0","data_version":"7.2.0.11","asset_version":"7.2.0.10","app_hash":"a","asset_hash":"b"}))?;
        assert_eq!(v["assetVersion"], "7.2.0.10");
        assert!(Haruki.normalize(json!({"dataVersion":".."})).is_err());
        assert_eq!(MasterSource::list()[1]["url"], GitHub.url());
        assert!(
            serde_json::from_str::<crate::Config>(r#"{"masterSource":"https://example.org"}"#)
                .is_err()
        );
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
        use aes::cipher::{block_padding::Pkcs7, BlockModeEncrypt, KeyIvInit};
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
                .encrypt_padded_vec::<Pkcs7>(&raw);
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
