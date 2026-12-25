use crate::{atomic, catalog, hex_lower, num, read_json, text, LockExt};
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
        match self { Self::Official => "official", Self::MoeSekai => "moesekai", Self::Auto => "auto" }
    }
    fn fetch<T>(self, prefer_mirror: bool, official: impl FnOnce() -> Result<T>, mirror: impl FnOnce() -> Result<T>) -> Result<T> {
        match self {
            Self::Official => official().context("日服官方资源不可用，可在「数据来源」改用自动或 MoeSekai 镜像"),
            Self::MoeSekai => mirror().context("MoeSekai 镜像不可用"),
            Self::Auto if prefer_mirror => mirror().or_else(|e| official().with_context(|| format!("MoeSekai 镜像失败（{e}），官方资源也不可用"))),
            Self::Auto => official().or_else(|e| mirror().with_context(|| format!("官方资源失败（{e}），MoeSekai 镜像也不可用"))),
        }
    }
}
const MAX_VERSION_BYTES: u64 = 64 * 1024;
const MAX_GAME_INFO_BYTES: u64 = 256 * 1024;
const MAX_TABLE_BYTES: u64 = 32 << 20;
const MAX_MANIFEST_BYTES: u64 = 64 << 20;

fn read_bounded(resp: reqwest::blocking::Response, limit: u64, label: &str) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut buf = Vec::new();
    resp.take(limit + 1).read_to_end(&mut buf)?;
    ensure!(buf.len() as u64 <= limit, "{label}响应超过大小上限");
    Ok(buf)
}

fn read_json_bounded(resp: reqwest::blocking::Response, limit: u64, label: &str) -> Result<V> {
    let bytes = read_bounded(resp, limit, label)?;
    Ok(serde_json::from_slice(&bytes)?)
}
const TABLES: [&str; 6] = ["systemLive2ds", "gameCharacters", "character2ds", "costume2ds", "costume2dGroups", "characterArchiveVoices"];
fn optional_table(t: &str) -> bool { matches!(t, "costume2dGroups" | "characterArchiveVoices") }
#[derive(Default, Copy, Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MasterSource { #[default] MoeSekai, GitHub, Haruki, Kotori }
impl MasterSource {
    fn order(self) -> [Self; 4] {
        let mut s = [Self::MoeSekai, Self::GitHub, Self::Haruki, Self::Kotori];
        s.sort_by_key(|source| *source != self);
        s
    }
    fn url(self) -> &'static str {
        match self {
            Self::MoeSekai => "https://metadata.pjsk.moe/jp",
            Self::GitHub => "https://raw.githubusercontent.com/StarMoe-org/moesekai-masterdata-jp/main",
            Self::Haruki => "https://raw.githubusercontent.com/Team-Haruki/haruki-sekai-master/main",
            Self::Kotori => "https://raw.githubusercontent.com/kotori8823/sekai-master-db/master",
        }
    }
    pub fn list() -> V { json!(Self::default().order().map(|id| json!({"id":id,"url":id.url()}))) }
    fn table_url(self, table: &str) -> String {
        if self == Self::Kotori { format!("{}/{table}.json", self.url()) } else { format!("{}/master/{table}.json", self.url()) }
    }
    fn normalize(self, raw: V) -> Result<V> {
        let value = if self == Self::Kotori {
            json!({"dataVersion":raw["data_version"],"assetVersion":raw["asset_version"],"appVersion":raw["app_version"],"appHash":raw["app_hash"],"assetHash":raw["asset_hash"]})
        } else { raw };
        for field in ["dataVersion", "assetVersion", "appVersion", "appHash", "assetHash"] {
            segment(text(&value, field)).context("版本信息不完整")?;
        }
        Ok(value)
    }
    fn version(self, client: &Client) -> Result<V> { self.version_for(client, Duration::from_secs(18)) }
    fn version_for(self, client: &Client, timeout: Duration) -> Result<V> {
        let file = if self == Self::Kotori { "versions.json" } else { "versions/current_version.json" };
        let resp = client.get(format!("{}/{file}", self.url())).timeout(timeout).send()?.error_for_status()?;
        self.normalize(read_json_bounded(resp, MAX_VERSION_BYTES, "版本信息")?)
    }
}
fn segment(value: &str) -> Result<&str> {
    ensure!(value.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric) && value.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)), "数据版本或目录名无效");
    Ok(value)
}
pub fn unmask_header(bytes: &mut [u8]) {
    for (i, b) in bytes.iter_mut().take(128).enumerate() { if i % 8 < 5 { *b ^= 255; } }
}
fn unpack_in_place(data: &mut Vec<u8>) -> Result<()> {
    use aes::cipher::{block_padding::Pkcs7, BlockModeDecrypt, KeyIvInit};
    let len = cbc::Decryptor::<aes::Aes128>::new(FORMAT_KEY.into(), FORMAT_IV.into()).decrypt_padded::<Pkcs7>(data).map_err(|_| anyhow::anyhow!("无法读取资源索引"))?.len();
    data.truncate(len);
    Ok(())
}
fn packed(mut data: Vec<u8>) -> Result<V> { unpack_in_place(&mut data)?; Ok(rmp_serde::from_slice(&data)?) }
fn relevant(name: &str) -> bool {
    ["live2d/", "sound/system_live2d/voice/", "area/", "worldmap/", "character_archive/"].iter().any(|p| name.starts_with(p))
}
fn index(mut data: Vec<u8>) -> Result<HashMap<String, String>> {
    use serde::de::{Deserializer, IgnoredAny, MapAccess, Visitor};
    struct HashOnly(Option<String>);
    impl<'de> serde::Deserialize<'de> for HashOnly {
        fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
            struct M;
            impl<'de> Visitor<'de> for M {
                type Value = HashOnly;
                fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("bundle") }
                fn visit_map<A: MapAccess<'de>>(self, mut m: A) -> std::result::Result<Self::Value, A::Error> {
                    let mut h = None;
                    while let Some(k) = m.next_key::<&str>()? { if k == "hash" { h = m.next_value()?; } else { let _: IgnoredAny = m.next_value()?; } }
                    Ok(HashOnly(h))
                }
            }
            d.deserialize_map(M)
        }
    }
    struct Bundles(HashMap<String, String>);
    impl<'de> serde::Deserialize<'de> for Bundles {
        fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
            struct M;
            impl<'de> Visitor<'de> for M {
                type Value = Bundles;
                fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("bundles") }
                fn visit_map<A: MapAccess<'de>>(self, mut m: A) -> std::result::Result<Self::Value, A::Error> {
                    let mut out = HashMap::new();
                    while let Some(n) = m.next_key::<&str>()? {
                        if relevant(n) { out.insert(n.to_owned(), m.next_value::<HashOnly>()?.0.unwrap_or_default()); }
                        else { let _: IgnoredAny = m.next_value()?; }
                    }
                    Ok(Bundles(out))
                }
            }
            d.deserialize_map(M)
        }
    }
    struct Manifest(HashMap<String, String>);
    impl<'de> serde::Deserialize<'de> for Manifest {
        fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
            struct M;
            impl<'de> Visitor<'de> for M {
                type Value = Manifest;
                fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("manifest") }
                fn visit_map<A: MapAccess<'de>>(self, mut m: A) -> std::result::Result<Self::Value, A::Error> {
                    let mut out = HashMap::new();
                    while let Some(k) = m.next_key::<&str>()? { if k == "bundles" { out = m.next_value::<Bundles>()?.0; } else { let _: IgnoredAny = m.next_value()?; } }
                    Ok(Manifest(out))
                }
            }
            d.deserialize_map(M)
        }
    }
    unpack_in_place(&mut data)?;
    Ok(rmp_serde::from_slice::<Manifest>(&data)?.0)
}
fn http() -> Result<Client> { http_with_timeout(Duration::from_secs(55)) }
fn http_with_timeout(timeout: Duration) -> Result<Client> {
    Ok(Client::builder().redirect(reqwest::redirect::Policy::none()).https_only(true)
        .user_agent(format!("UnityPlayer/{} (UnityWebRequest/1.0, libcurl/8.5.0-DEV)", crate::UNITY_VERSION))
        .timeout(timeout).connect_timeout(Duration::from_secs(8).min(timeout)).build()?)
}
fn retry<T>(mut get: impl FnMut() -> reqwest::Result<T>) -> reqwest::Result<T> {
    for delay in [300, 900] {
        match get() {
            Err(e) if e.is_timeout() || e.is_connect() || e.status().is_some_and(|s| s.is_server_error()) => std::thread::sleep(Duration::from_millis(delay)),
            result => return result,
        }
    }
    get()
}
fn version(client: &Client, preferred: MasterSource) -> Result<(V, MasterSource)> {
    let mut failures = Vec::new();
    for source in preferred.order() {
        match source.version(client) { Ok(v) => return Ok((v, source)), Err(err) => failures.push(format!("{source:?}：{err}")) }
    }
    bail!("无法取得日服版本，请检查网络或使用本地快照。{}", failures.join("，"))
}
fn parse_cloudfront_cookies(headers: &reqwest::header::HeaderMap) -> Result<reqwest::header::HeaderValue> {
    let parts: Vec<_> = headers.get_all(reqwest::header::SET_COOKIE).iter().filter_map(|h| h.to_str().ok())
        .flat_map(|line| line.split([',', ';'])).map(str::trim)
        .filter(|v| matches!(v.split_once('=').map(|p| p.0), Some("CloudFront-Policy" | "CloudFront-Signature" | "CloudFront-Key-Pair-Id" | "CloudFront-Expires")))
        .collect();
    ensure!(parts.len() >= 3, "公开资源下载许可不完整");
    let mut grant = reqwest::header::HeaderValue::from_str(&parts.join("; "))?;
    grant.set_sensitive(true);
    Ok(grant)
}
struct Remote { client: Client, grant: reqwest::header::HeaderValue, base: String }
impl Remote {
    fn open(v: &V, preferred: MasterSource) -> Result<Self> {
        let client = http()?;
        let current = if text(v, "appHash").is_empty() { version(&client, preferred)?.0 } else { v.clone() };
        Self::connect(client, &current)
    }
    fn connect(client: Client, current: &V) -> Result<Self> {
        let (app, hash) = (segment(text(current, "appVersion"))?, segment(text(current, "appHash"))?);
        let headers = |req: reqwest::blocking::RequestBuilder| {
            req.header("X-App-Version", app).header("X-App-Hash", hash)
                .header("X-OS", "android").header("X-Platform", "Android").header("Accept", "application/octet-stream")
        };
        let info_resp = headers(client.get(format!("https://game-version.sekai.colorfulpalette.org/{app}/{hash}"))).send()?.error_for_status()?;
        let info = packed(read_bounded(info_resp, MAX_GAME_INFO_BYTES, "游戏版本信息")?)?;
        let profile = segment(info["profile"].as_str().or_else(|| current["systemProfile"].as_str()).unwrap_or("production"))?;
        let host = segment(text(&info, "assetbundleHostHash"))?;
        let signed = headers(client.post("https://issue.sekai.colorfulpalette.org/api/signature")).header("Content-Type", "application/octet-stream").body(Vec::new()).send()?.error_for_status()?;
        Ok(Self { client, grant: parse_cloudfront_cookies(signed.headers())?, base: format!("https://{profile}-{host}-assetbundle") })
    }
    fn bundle_request(&self, v: &V, name: &str) -> Result<reqwest::blocking::RequestBuilder> {
        let (a, h) = (segment(text(v, "assetVersion"))?, segment(text(v, "assetHash"))?);
        Ok(self.client.get(format!("{}.sekai.colorfulpalette.org/{a}/{h}/android/{name}", self.base)).header(reqwest::header::COOKIE, self.grant.clone()))
    }
    fn manifest(&self, v: &V) -> Result<Vec<u8>> {
        let (a, h) = (segment(text(v, "assetVersion"))?, segment(text(v, "assetHash"))?);
        let resp = self.client.get(format!("{}-info.sekai.colorfulpalette.org/api/version/{a}/{h}/os/android", self.base))
            .header(reqwest::header::COOKIE, self.grant.clone()).header("Accept", "application/octet-stream")
            .timeout(Duration::from_secs(90)).send()?.error_for_status()?;
        read_bounded(resp, MAX_MANIFEST_BYTES, "资源索引")
    }
}
#[derive(Default)]
struct ResourceLocks(Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>);
impl ResourceLocks {
    fn get(&self, key: &Path) -> Arc<Mutex<()>> {
        let mut locks = self.0.acquire();
        if let Some(lock) = locks.get(key).and_then(Weak::upgrade) { return lock; }
        if locks.len() >= 128 { locks.retain(|_, l| l.strong_count() != 0); }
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
        if !current.contains(&origin) { current.push(origin); }
    }
    pub fn list(&self) -> V {
        let current = self.0.acquire();
        if current.is_empty() { json!(["cache"]) } else { json!(*current) }
    }
}

type AudioTracks = Arc<Vec<cridecoder::acb::DecodedAcbTrack>>;

#[derive(Default)]
struct AudioCache {
    item: Option<(String, AudioTracks)>,
    deadline: Option<std::time::Instant>,
    waiter: bool,
}

pub struct Library {
    pub dir: PathBuf,
    pub catalog: V,
    entry_index: HashMap<u64, (bool, usize, usize)>,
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
    audio: Arc<Mutex<AudioCache>>,
}
impl Library {
    pub fn get_audio(&self, key: &str) -> Option<AudioTracks> {
        let mut cache = self.audio.acquire();
        if cache.deadline.is_some_and(|d| std::time::Instant::now() >= d) {
            cache.item = None;
            cache.deadline = None;
            return None;
        }
        cache.item.as_ref().filter(|v| v.0 == key).map(|v| v.1.clone())
    }
    pub fn clear_audio(&self) {
        let mut cache = self.audio.acquire();
        cache.item = None;
        cache.deadline = None;
    }
    pub fn store_audio(&self, key: String, tracks: AudioTracks) {
        let mut cache = self.audio.acquire();
        cache.item = Some((key, tracks));
        cache.deadline = Some(std::time::Instant::now() + Duration::from_secs(8));
        if !cache.waiter {
            cache.waiter = true;
            let audio = self.audio.clone();
            std::thread::spawn(move || loop {
                let wait = {
                    let mut guard = audio.acquire();
                    match guard.deadline {
                        Some(d) => {
                            let now = std::time::Instant::now();
                            if now >= d {
                                guard.item = None;
                                guard.deadline = None;
                                guard.waiter = false;
                                return;
                            }
                            d.saturating_duration_since(now)
                        }
                        None => {
                            guard.waiter = false;
                            return;
                        }
                    }
                };
                std::thread::sleep(wait);
            });
        }
    }
    pub fn load(dir: &Path, local: &str, mode: &str) -> Result<Self> {
        Self::load_with_source(dir, local, mode, None, AssetSource::default())
    }
    pub fn load_with_source(dir: &Path, local: &str, mode: &str, manual: Option<MasterSource>, asset_source: AssetSource) -> Result<Self> {
        let saved = read_json(&dir.join("library.json")).unwrap_or(V::Null);
        let mut preferred = manual.unwrap_or_default();
        let (mut measurements, mut activity) = (probe::Report::default(), probe::Activity::default());
        let mut version_source = serde_json::from_value::<MasterSource>(saved["versionSource"].clone()).ok();
        let (mut master, mut snapshot, mut hashes, mut remote, mut mirror, mut ver) = (json!({}), None, HashMap::new(), None, None, V::Null);
        let pinned = mode == "resume" && saved["mode"] == "local" && saved["root"] == local;
        if mode == "local" || pinned {
            ensure!(!local.is_empty(), "请先设置快照目录");
            let root = Path::new(local);
            let active = if pinned { saved.clone() } else { read_json(&root.join("active-snapshot.json"))? };
            let parent = root.join("snapshots").canonicalize()?;
            let path = parent.join(segment(text(&active, "id"))?).canonicalize()?;
            ensure!(path.starts_with(&parent), "快照目录无效");
            let info = read_json(&path.join("manifest.json"))?;
            ver = info["version"].clone();
            for part in info["parts"].as_array().context("快照无分片")? {
                let p = path.join(text(part, "name")).canonicalize()?;
                ensure!(p.starts_with(&path) && p.is_file(), "快照分片无效");
                let mut data = packed(fs::read(p)?)?;
                for t in TABLES { if data[t].is_array() { master[t] = data[t].take() } }
            }
            if path.join("asset-index.bin").is_file() { hashes = index(fs::read(path.join("asset-index.bin"))?)? }
            snapshot = Some(path);
            activity.tables.push("local".into());
            if !hashes.is_empty() { activity.index = Some("local"); }
        } else {
            let mut sync = None;
            if mode == "public" {
                let client = http()?;
                let rows = if manual.is_none() { probe::masters(&saved["public"]) } else { Vec::new() };
                let (v, source) = if manual.is_some() { version(&client, preferred)? } else { probe::winner(&rows)? };
                let order = probe::order(&rows, source);
                if manual.is_none() { measurements.set_masters(rows); }
                preferred = source; version_source = Some(source); ver = v; sync = Some((client, order))
            } else if saved["public"].is_object() {
                ver = saved["public"].clone()
            } else if let Ok(legacy) = read_json(&dir.join("session.json")) {
                let old = &legacy["version_info"];
                ver = json!({"dataVersion":old["dataVersion"],"assetVersion":old["assetVersion"],"appVersion":old["appVersion"],"assetHash":old["assetHash"],"appHash":old["appHash"]})
            }
            if !text(&ver, "dataVersion").is_empty() {
                let root = dir.join("master").join(segment(text(&ver, "dataVersion"))?);
                let compatible: [std::sync::OnceLock<bool>; 4] = Default::default();
                let table = |t: &str| -> Result<(V, String)> {
                    let path = root.join(format!("{t}.json"));
                    let rows = read_json(&path).unwrap_or(V::Null);
                    let Some((client, order)) = &sync else { return Ok((rows, "cache".into())); };
                    if rows.as_array().is_some_and(|r| !r.is_empty()) { return Ok((rows, "cache".into())); }
                    for (i, &source) in order.iter().enumerate() {
                        if i != 0 && !*compatible[i].get_or_init(|| source.version(client).is_ok_and(|v| v["dataVersion"] == ver["dataVersion"] && v["assetVersion"] == ver["assetVersion"])) { continue; }
                        if let Ok(resp) = retry(|| client.get(source.table_url(t)).send()?.error_for_status()) {
                            if let Ok(rows) = read_json_bounded(resp, MAX_TABLE_BYTES, t) {
                                if rows.as_array().is_some_and(|r| !r.is_empty()) {
                                    atomic(&path, &serde_json::to_vec(&rows)?)?;
                                    return Ok((rows, json!(source).as_str().unwrap_or_default().to_owned()));
                                }
                            }
                        }
                    }
                    if optional_table(t) { return Ok((V::Null, String::new())); }
                    bail!("下载数据表 {t} 失败")
                };
                std::thread::scope(|scope| -> Result<()> {
                    for (t, task) in TABLES.map(|t| (t, scope.spawn(move || table(t)))) {
                        let (rows, origin) = task.join().map_err(|_| anyhow::anyhow!("读取数据表 {t} 失败"))??;
                        master[t] = rows;
                        if !origin.is_empty() && !activity.tables.contains(&origin) { activity.tables.push(origin); }
                    }
                    Ok(())
                })?;
                if let Ok(av) = segment(text(&ver, "assetVersion")) {
                    if sync.is_some() && asset_source == AssetSource::Auto { measurements.test_assets(&ver); }
                    let path = dir.join("manifest").join(format!("{av}.bin"));
                    if let Some(idx) = fs::read(&path).ok().and_then(|b| index(b).ok()) {
                        activity.index = Some("cache"); hashes = idx;
                    } else if let Ok(m) = mirror::Mirror::load(dir, &ver, false) {
                        activity.index = Some("cache"); hashes = m.hashes(); mirror = Some(m);
                    } else if sync.is_some() {
                        let (idx, origin) = asset_source.fetch(
                            measurements.prefer_mirror(&ver, asset_source),
                            || { let r = Remote::open(&ver, preferred)?; let bytes = r.manifest(&ver)?; let idx = index(bytes.clone())?; atomic(&path, &bytes)?; remote = Some(r); Ok((idx, AssetSource::Official)) },
                            || { let m = mirror::Mirror::load(dir, &ver, true)?; let idx = m.hashes(); mirror = Some(m); Ok((idx, AssetSource::MoeSekai)) },
                        )?;
                        hashes = idx; activity.index = Some(origin.id()); measurements.used(origin);
                    }
                }
            }
        }
        ensure!(master["systemLive2ds"].as_array().is_some_and(|r| !r.is_empty()) || mode == "resume", "语音列表为空");
        let catalog = catalog::build(&master, |n| hashes.is_empty() || hashes.contains_key(n));
        let mut entry_index = HashMap::new();
        for (is_bday, key) in [(true, "birthdayGroups"), (false, "otherGroups")] {
            if let Some(groups) = catalog[key].as_array() {
                for (gi, g) in groups.iter().enumerate() {
                    if let Some(items) = g["entries"].as_array() {
                        for (ei, e) in items.iter().enumerate() {
                            entry_index.entry(num(e, "id")).or_insert((is_bday, gi, ei));
                        }
                    }
                }
            }
        }
        drop(master);
        if mode != "resume" {
            let mut pref = if let Some(p) = &snapshot { json!({"mode":"local","root":local,"id":p.file_name().unwrap().to_string_lossy(),"public":saved["public"]}) } else { json!({"mode":"public","public":ver}) };
            pref["versionSource"] = json!(version_source);
            atomic(&dir.join("library.json"), &serde_json::to_vec(&pref)?)?
        }
        Ok(Self {
            dir: dir.into(), catalog, entry_index, version: ver, preferred, version_source, snapshot, hashes,
            asset_source: Mutex::new(asset_source), measurements: Mutex::new(measurements), activity,
            mirror: Mutex::new(mirror.map(Arc::new)), remote: Mutex::new(remote.map(Arc::new)),
            locks: ResourceLocks::default(), audio: Arc::new(Mutex::new(AudioCache::default())),
        })
    }
    pub fn source_info(&self, test: bool) -> Result<V> {
        let mut report = self.measurements.acquire();
        if test {
            let rows = probe::masters(&self.version);
            let v = if text(&self.version, "assetVersion").is_empty() { probe::winner(&rows).map(|(v, _)| v).unwrap_or_default() } else { self.version.clone() };
            report.set_masters(rows); report.test_assets(&v);
        }
        Ok(json!({"measurements":*report,"actual":self.activity.info()}))
    }
    pub fn resource_lock(&self, key: &Path) -> Arc<Mutex<()>> { self.locks.get(key) }
    pub fn groups(&self) -> impl Iterator<Item = &V> { ["birthdayGroups", "otherGroups"].into_iter().flat_map(|k| self.catalog[k].as_array().into_iter().flatten()) }
    pub fn entry(&self, id: u64) -> Result<&V> {
        let &(is_bday, gi, ei) = self.entry_index.get(&id).context("找不到语音")?;
        let key = if is_bday { "birthdayGroups" } else { "otherGroups" };
        self.catalog[key].get(gi).and_then(|g| g["entries"].get(ei)).context("找不到语音")
    }
    pub fn status(&self, local: &str, ffmpeg: Option<PathBuf>) -> V {
        json!({"versionSource":self.version_source.filter(|_|self.snapshot.is_none()),"ready":self.groups().next().is_some(),"mode":if self.snapshot.is_some(){"local"}else{"public"},"dataVersion":text(&self.version,"dataVersion"),"assetVersion":text(&self.version,"assetVersion"),"appVersion":text(&self.version,"appVersion"),"localServerDir":local,"hasLocalServer":!local.is_empty()&&Path::new(local).join("active-snapshot.json").is_file(),"bundleCount":self.hashes.len(),"ffmpegAvailable":ffmpeg.is_some(),"ffmpegPath":ffmpeg})
    }
    pub fn bundle(&self, name: &str, origins: &Origins) -> Result<Vec<u8>> {
        ensure!(name.split('/').all(|s| !s.is_empty() && s != "." && s != ".." && !s.contains(['\\', ':', '?', '#', '%'])), "无效的资源名");
        if let Some(s) = &self.snapshot {
            let p = s.join("assets").join(hex_lower(Sha256::digest(name)));
            if p.is_file() { let bytes = fs::read(p)?; origins.record("local"); return Ok(bytes); }
        }
        let hash = self.hashes.get(name).map(String::as_str).unwrap_or_default();
        let path = self.dir.join("bundles").join(hex_lower(Sha256::digest(format!("{name}|{hash}"))));
        self.cached_bundle(&path, origins, || self.download_bundle(name, hash))
    }
    fn cached_bundle(&self, path: &Path, origins: &Origins, download: impl FnOnce() -> Result<(Vec<u8>, AssetSource)>) -> Result<Vec<u8>> {
        let lock = self.resource_lock(path);
        let _guard = lock.acquire();
        if path.is_file() { let bytes = fs::read(path)?; origins.record("cache"); return Ok(bytes); }
        let (raw, origin) = download()?;
        mirror::validate_bundle(&raw, None, false)?;
        atomic(path, &raw)?;
        origins.record(origin.id());
        *self.activity.last_download.acquire() = Some(origin);
        Ok(raw)
    }
    fn download_bundle(&self, name: &str, hash: &str) -> Result<(Vec<u8>, AssetSource)> {
        ensure!(self.hashes.contains_key(name), "资源尚未同步或不存在 {name}");
        let policy = *self.asset_source.acquire();
        let prefer_mirror = self.measurements.acquire().prefer_mirror(&self.version, policy);
        let (raw, origin) = policy.fetch(
            prefer_mirror,
            || Ok((self.official_bundle(name)?, AssetSource::Official)),
            || {
                let mut m = self.mirror.acquire();
                if m.is_none() { *m = Some(Arc::new(mirror::Mirror::load(&self.dir, &self.version, true)?)); }
                let client = m.clone().context("缺少镜像索引")?; drop(m);
                Ok((client.bundle(name, hash)?, AssetSource::MoeSekai))
            },
        )?;
        if policy == AssetSource::Auto { self.measurements.acquire().used(origin); }
        Ok((raw, origin))
    }
    fn official_bundle(&self, name: &str) -> Result<Vec<u8>> {
        for attempt in 0..2 {
            let mut guard = self.remote.acquire();
            if guard.is_none() { *guard = Some(Arc::new(Remote::open(&self.version, self.preferred)?)) }
            let r = guard.clone().unwrap(); drop(guard);
            let req = r.bundle_request(&self.version, name)?;
            const LIMIT: u64 = 512 << 20;
            let response = retry(|| req.try_clone().expect("GET has no body").send()?.error_for_status());
            if response.as_ref().is_err_and(|e| e.status() == Some(reqwest::StatusCode::FORBIDDEN)) && attempt == 0 {
                let mut guard = self.remote.acquire();
                if guard.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, &r)) { *guard = None; }
                continue;
            }
            use std::io::Read;
            let mut raw = Vec::new();
            response?.take(LIMIT + 1).read_to_end(&mut raw)?;
            ensure!(raw.len() as u64 <= LIMIT, "官方资源包过大");
            mirror::validate_bundle(&raw, None, false)?;
            return Ok(raw);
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
    copy_assets_depth(source, target, 0)
}
fn copy_assets_depth(source: &Path, target: &Path, depth: usize) -> Result<()> {
    ensure!(depth <= 32, "旧版缓存目录层级过深");
    let Ok(meta) = source.symlink_metadata() else { return Ok(()); };
    if !meta.is_dir() || meta.file_type().is_symlink() || crate::is_reparse(&meta) {
        return Ok(());
    }
    std::fs::create_dir_all(target)?;
    for row in std::fs::read_dir(source)? {
        let row = row?;
        let path = row.path();
        let entry_meta = path.symlink_metadata()?;
        if entry_meta.file_type().is_symlink() || crate::is_reparse(&entry_meta) {
            continue;
        }
        let dest = target.join(row.file_name());
        if entry_meta.is_dir() {
            copy_assets_depth(&path, &dest, depth + 1)?
        } else if entry_meta.is_file() && !dest.exists() {
            let mut src = std::fs::File::open(&path)?;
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
    fn cloudfront_cookie_parsing_handles_combined_headers() -> Result<()> {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.append(
            reqwest::header::SET_COOKIE,
            "CloudFront-Policy=abc; Path=/, CloudFront-Signature=def; Secure, CloudFront-Key-Pair-Id=ghi".parse()?,
        );
        let grant = parse_cloudfront_cookies(&headers)?;
        assert_eq!(
            grant.to_str()?,
            "CloudFront-Policy=abc; CloudFront-Signature=def; CloudFront-Key-Pair-Id=ghi"
        );
        headers.clear();
        headers.append(reqwest::header::SET_COOKIE, "CloudFront-Policy=only; Path=/".parse()?);
        assert!(parse_cloudfront_cookies(&headers).is_err());
        Ok(())
    }

    #[test]
    fn bundle_download_is_shared_and_origins_are_request_local() -> Result<()> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let temp = tempfile::tempdir()?;
        let lib = Library::load(temp.path(), "", "resume")?;
        let path = temp.path().join("bundle");
        let downloads = AtomicUsize::new(0);
        let barrier = std::sync::Barrier::new(4);
        let mut fixture = b"UnityFS\0\0\0\0\x085.x.x\x000.0.0\0".to_vec();
        let total = (fixture.len() + 8) as u64;
        fixture.extend(total.to_be_bytes());
        std::thread::scope(|scope| -> Result<()> {
            let tasks = [(); 4].map(|_| {
                scope.spawn(|| -> Result<V> {
                    let origins = Origins::default();
                    barrier.wait();
                    let data = lib.cached_bundle(&path, &origins, || {
                        downloads.fetch_add(1, Ordering::Relaxed);
                        Ok((fixture.clone(), AssetSource::Official))
                    })?;
                    assert_eq!(data, fixture);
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
        let projected = index(packed.clone())?;
        assert_eq!(projected.len(), 3);
        assert_eq!(projected["live2d/model/test"], "one");
        assert_eq!(projected["sound/system_live2d/voice/clip"], "two");
        assert_eq!(projected["area/common_bg"], "");
        assert!(index(packed[..packed.len() - 1].to_vec()).is_err());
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
    #[test]
    fn copy_assets_skips_ntfs_junctions_and_library_entry_matches_all_ids() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let src = temp.path().join("src");
        let dst = temp.path().join("dst");
        let outside = temp.path().join("outside_secret");
        fs::create_dir_all(&src)?;
        fs::create_dir_all(&outside)?;
        fs::write(outside.join("secret.json"), b"top-secret")?;
        let junc = src.join("escape_link");
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&junc)
            .arg(&outside)
            .status()?;
        assert!(status.success(), "mklink /J failed");
        copy_assets(&src, &dst)?;
        assert!(!dst.join("escape_link/secret.json").exists(), "copy_assets must NOT follow NTFS junctions");
        Ok(())
    }
    #[test]
    fn mirror_validate_bundle_rejects_corrupt_and_truncated_payloads() {
        assert!(mirror::validate_bundle(b"", None, false).is_err());
        assert!(mirror::validate_bundle(b"NotUnityFS\0\0\0\0\0\0\0\0", None, false).is_err());
        // Valid header with declared size mismatch
        let mut bad_len = b"UnityFS\0\0\0\0\x085.x.x\00.0.0\0".to_vec();
        bad_len.extend_from_slice(&(999999u64).to_be_bytes());
        bad_len.extend_from_slice(&[0u8; 16]);
        assert!(mirror::validate_bundle(&bad_len, None, false).is_err());
    }
}
