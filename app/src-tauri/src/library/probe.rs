//! Measure real, bounded reads. Never send official service headers to another host.
use super::{http_with_timeout, mirror, segment, text, AssetSource, MasterSource, Remote};
use crate::LockExt;
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    io::Read,
    sync::Mutex,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const TIMEOUT: Duration = Duration::from_secs(6);
const REUSE: Duration = Duration::from_secs(600);
const SAMPLE: &str = "character_archive/bg_area_small";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Measurement<S> {
    source: S,
    ms: Option<u64>,
    error: Option<String>,
    #[serde(skip)]
    version: Value,
    #[serde(skip)]
    elapsed: Duration,
}

fn measure<S>(source: S, test: impl FnOnce() -> Result<Value>) -> Measurement<S> {
    let start = Instant::now();
    let result = test();
    let elapsed = start.elapsed();
    let error = result.as_ref().err().map(|e| {
        if let Some(http) = e.downcast_ref::<reqwest::Error>() {
            if http.is_timeout() {
                return "超时".to_string();
            }
            if let Some(code) = http.status() {
                return format!("HTTP {}", code.as_u16());
            }
            if http.is_connect() {
                return "连接失败".into();
            }
        }
        if matches!(e.to_string().as_str(), "镜像版本不匹配" | "缺少版本信息") {
            e.to_string()
        } else {
            "响应无效".into()
        }
    });
    Measurement {
        source,
        ms: result.is_ok().then_some(elapsed.as_millis().max(1) as u64),
        version: result.unwrap_or_default(),
        elapsed,
        error,
    }
}

fn number(v: &Value, key: &str) -> Vec<u64> {
    text(v, key)
        .split('.')
        .filter_map(|part| part.parse().ok())
        .collect()
}

fn rank(rows: &mut [Measurement<MasterSource>], previous: &Value) {
    let release = |v: &Value| (number(v, "dataVersion"), number(v, "assetVersion"));
    let newest = rows
        .iter()
        .map(|row| release(&row.version))
        .chain([release(previous)])
        .max()
        .unwrap();
    for row in rows.iter_mut() {
        if row.error.is_none() && release(&row.version) < newest {
            row.error = Some("版本落后".into());
        }
    }
    rows.sort_by_key(|row| (row.error.is_some(), row.elapsed));
}

pub(super) fn masters(previous: &Value) -> Vec<Measurement<MasterSource>> {
    let mut rows = thread::scope(|scope| {
        let tasks = MasterSource::default().order().map(|source| {
            scope.spawn(move || measure(source, || {
                let client = http_with_timeout(TIMEOUT)?;
                let version = source.version_for(&client, TIMEOUT)?;
                for key in ["dataVersion", "assetVersion"] {
                    ensure!(text(&version, key).split('.').all(|s| s.parse::<u64>().is_ok()), "无效版本");
                }
                let data: Vec<Value> = serde_json::from_reader(client.get(source.table_url("gameCharacters")).send()?.error_for_status()?.take(256 * 1024))?;
                ensure!(data.iter().any(|row| row["id"] == 1 && row["givenName"].is_string()), "角色表无效");
                Ok(version)
            }))
        });
        tasks.into_iter().filter_map(|t| t.join().ok()).collect::<Vec<_>>()
    });
    rank(&mut rows, previous);
    rows
}
pub(super) fn winner(rows: &[Measurement<MasterSource>]) -> Result<(Value, MasterSource)> {
    let row = rows.iter().find(|r| r.error.is_none()).context("主数据源均不可用或版本落后，请在「数据来源」重新测速，或使用本地快照")?;
    Ok((row.version.clone(), row.source))
}
pub(super) fn order(rows: &[Measurement<MasterSource>], first: MasterSource) -> Vec<MasterSource> {
    if rows.is_empty() { first.order().to_vec() } else { rows.iter().filter(|r| r.error.is_none()).map(|r| r.source).collect() }
}
fn check_bundle(request: reqwest::blocking::RequestBuilder) -> Result<()> {
    let mut data = vec![0; 16 * 1024];
    request.header("Range", "bytes=0-16383").send()?.error_for_status()?.read_exact(&mut data)?;
    let body = if data.starts_with(&[16, 0, 0, 0]) { super::unmask_header(&mut data[4..]); &data[4..] } else { &data[..] };
    ensure!(body.starts_with(b"UnityFS\0"), "无效资源包");
    Ok(())
}
fn parse_mirror_header(prefix: &[u8], av: &str) -> Result<()> {
    let needle = b",\"names\"";
    let pos = prefix
        .windows(needle.len())
        .position(|w| w == needle)
        .context("资源索引无效")?;
    let head = std::str::from_utf8(&prefix[..pos])?;
    let header: Value = serde_json::from_str(&format!("{head}}}"))?;
    ensure!(header["format"] == "sekai-bundle-index" && header["version"] == 1 && header["os"] == "android", "无效镜像");
    ensure!(header["assetVersion"] == av, "镜像版本不匹配");
    Ok(())
}
fn test_asset(source: AssetSource, ver: &Value) -> Result<Value> {
    let av = segment(text(ver, "assetVersion")).context("缺少版本信息")?;
    let client = http_with_timeout(TIMEOUT)?;
    let request = match source {
        AssetSource::Official => { ensure!(!text(ver, "appHash").is_empty(), "缺少版本信息"); Remote::connect(client, ver)?.bundle_request(ver, SAMPLE)? }
        AssetSource::MoeSekai => {
            let mut prefix = Vec::new();
            client.get(format!("{}/index/android.json", mirror::BASE)).header("Range", "bytes=0-2047").send()?.error_for_status()?.take(2048).read_to_end(&mut prefix)?;
            parse_mirror_header(&prefix, av)?;
            client.get(format!("{}/android/{SAMPLE}", mirror::BASE))
        }
        AssetSource::Auto => unreachable!(),
    };
    check_bundle(request)?;
    Ok(Value::Null)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    masters: Vec<Measurement<MasterSource>>,
    master_time: Option<u64>,
    assets: Vec<Measurement<AssetSource>>,
    asset_time: Option<u64>,
    #[serde(skip)]
    checked: Option<Instant>,
    #[serde(skip)]
    preferred: Option<AssetSource>,
}

impl Report {
    pub fn set_masters(&mut self, rows: Vec<Measurement<MasterSource>>) {
        self.masters = rows;
        self.master_time = Some(now_ms());
    }
    pub fn test_assets(&mut self, ver: &Value) {
        self.assets = thread::scope(|scope| {
            let tasks = [AssetSource::Official, AssetSource::MoeSekai]
                .map(|source| scope.spawn(move || measure(source, || test_asset(source, ver))));
            tasks.into_iter().filter_map(|t| t.join().ok()).collect()
        });
        self.assets.sort_by_key(|r| (r.error.is_some(), r.elapsed));
        self.preferred = self
            .assets
            .iter()
            .find(|r| r.error.is_none())
            .map(|r| r.source);
        self.checked = Some(Instant::now());
        self.asset_time = Some(now_ms());
    }
    pub fn prefer_mirror(&mut self, ver: &Value, policy: AssetSource) -> bool {
        if policy == AssetSource::Auto && self.checked.is_none_or(|t| t.elapsed() > REUSE) {
            self.test_assets(ver);
        }
        self.preferred == Some(AssetSource::MoeSekai)
    }
    pub fn used(&mut self, source: AssetSource) {
        self.preferred = Some(source);
    }
}

#[derive(Default)]
pub(super) struct Activity {
    pub tables: Vec<String>,
    pub index: Option<&'static str>,
    pub last_download: Mutex<Option<AssetSource>>,
}
impl Activity {
    pub fn info(&self) -> Value {
        json!({"tables":self.tables,"index":self.index,"lastDownload":*self.last_download.acquire()})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rank_prefers_newest_then_fastest() {
        let m = |source, dv: &str, av: &str, ms: u64, err: Option<&str>| Measurement {
            source,
            ms: err.is_none().then_some(ms),
            error: err.map(str::to_owned),
            version: json!({"dataVersion": dv, "assetVersion": av}),
            elapsed: Duration::from_millis(ms),
        };
        let mut rows = vec![
            m(MasterSource::MoeSekai, "7.2.0.10", "7.2.0.10", 50, None),
            m(MasterSource::Haruki, "7.2.0.11", "7.2.0.10", 300, None),
            m(MasterSource::GitHub, "7.2.0.11", "7.2.0.10", 120, None),
            m(MasterSource::Kotori, "7.2.0.11", "7.2.0.10", 20, Some("超时")),
        ];
        rank(&mut rows, &json!({"dataVersion": "7.2.0.9", "assetVersion": "7.2.0.9"}));
        assert_eq!(rows[0].source, MasterSource::GitHub);
        assert_eq!(rows[1].source, MasterSource::Haruki);
        assert_eq!(rows[2].error.as_deref(), Some("超时"));
        assert_eq!(rows[3].error.as_deref(), Some("版本落后"));
    }
    #[test]
    fn mirror_header_validation() {
        let ok = br#"{"format":"sekai-bundle-index","version":1,"assetVersion":"7.2.0","os":"android","names":["a"]}"#;
        assert!(parse_mirror_header(ok, "7.2.0").is_ok());
        assert!(parse_mirror_header(ok, "7.1.0").is_err());
        assert!(parse_mirror_header(b"{broken", "7.2.0").is_err());
        // Range slice splitting a multi-byte UTF-8 character AFTER ,"names" must still succeed
        let mut split_utf8 = br#"{"format":"sekai-bundle-index","version":1,"assetVersion":"7.2.0","os":"android","names":["#.to_vec();
        split_utf8.extend_from_slice(&[0xE6, 0x97]); // truncated 3-byte UTF-8 sequence inside names
        assert!(parse_mirror_header(&split_utf8, "7.2.0").is_ok(), "truncated UTF-8 after ,\"names\" must not fail header parsing");
    }
}
