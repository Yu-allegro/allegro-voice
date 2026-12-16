//! Public Android mirror. Never send official-service cookies to this host.
use super::{atomic, http, relevant, retry, segment, text};
use anyhow::{ensure, Context, Result};
use reqwest::blocking::Client;
use serde_json::Value;
use std::{collections::HashMap, fs, io::Read, path::Path};

pub const BASE: &str = "https://storage-2.pjsk.moe/sekai-jp-assetbundle";
type Entries = HashMap<String, (String, u64)>;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index<'a> {
    format: &'a str,
    version: u32,
    asset_version: &'a str,
    os: &'a str,
    #[serde(borrow)]
    names: Vec<&'a str>,
    #[serde(borrow)]
    hashes: Vec<&'a str>,
    sizes: Vec<u64>,
}

fn project(bytes: &[u8], version: &str) -> Result<Entries> {
    let data: Index = serde_json::from_slice(bytes)?;
    ensure!(
        data.format == "sekai-bundle-index" && data.version == 1 && data.os == "android",
        "无法识别镜像索引"
    );
    ensure!(
        data.asset_version == version,
        "镜像版本为 {}，当前需要 {version}，请稍后同步",
        data.asset_version
    );
    ensure!(
        data.names.len() == data.hashes.len() && data.names.len() == data.sizes.len(),
        "镜像索引不完整"
    );
    let mut entries = HashMap::new();
    for ((name, hash), size) in data.names.into_iter().zip(data.hashes).zip(data.sizes) {
        if relevant(name) {
            ensure!(
                size > 0 && hash.len() == 32 && hash.bytes().all(|c| c.is_ascii_hexdigit()),
                "镜像资源记录无效"
            );
            entries.insert(name.to_owned(), (hash.to_owned(), size));
        }
    }
    ensure!(
        entries
            .keys()
            .any(|n| n.starts_with("sound/system_live2d/voice/"))
            && entries.keys().any(|n| n.starts_with("live2d/model/")),
        "镜像缺少语音或模型"
    );
    Ok(entries)
}

// A mirrored texture bundle may be repacked. Check the container's own
// length, excluding the optional four-byte wrapper, before caching anything.
fn validate(bytes: &[u8], indexed: u64, background: bool) -> Result<()> {
    let wrapped = bytes.starts_with(&[16, 0, 0, 0]);
    let body = if wrapped { &bytes[4..] } else { bytes };
    let mut header = body[..body.len().min(128)].to_vec();
    if wrapped {
        super::unmask_header(&mut header)
    }
    ensure!(header.starts_with(b"UnityFS\0"), "无法识别镜像资源包");
    let mut fields = header.get(12..).context("资源头不完整")?;
    for _ in 0..2 {
        let end = fields
            .iter()
            .position(|b| *b == 0)
            .context("缺少资源版本")?;
        fields = &fields[end + 1..];
    }
    let declared = u64::from_be_bytes(fields.get(..8).context("缺少资源长度")?.try_into()?);
    ensure!(
        declared == body.len() as u64
            && (declared == indexed || (background && indexed.abs_diff(declared) <= 65536)),
        "镜像资源包长度不匹配"
    );
    Ok(())
}

pub struct Mirror {
    client: Client,
    entries: Entries,
}
impl Mirror {
    pub fn load(dir: &Path, ver: &Value, online: bool) -> Result<Self> {
        let av = segment(text(ver, "assetVersion"))?;
        let file = dir.join("manifest").join(format!("{av}.moe.json"));
        if let Some(entries) = fs::read(&file).ok().and_then(|b| project(&b, av).ok()) {
            return Ok(Self {
                client: http()?,
                entries,
            });
        }
        ensure!(online, "本地没有匹配的镜像索引");
        let client = http()?;
        let response = retry(|| {
            client
                .get(format!("{BASE}/index/android.json"))
                .send()?
                .error_for_status()
        })?;
        let mut bytes = Vec::new();
        response.take(48 << 20).read_to_end(&mut bytes)?;
        let entries = project(&bytes, av)?;
        atomic(&file, &bytes)?;
        Ok(Self { client, entries })
    }
    pub fn hashes(&self) -> HashMap<String, String> {
        self.entries
            .iter()
            .map(|(name, (hash, _))| (name.clone(), hash.clone()))
            .collect()
    }
    pub fn bundle(&self, name: &str, expected: &str) -> Result<Vec<u8>> {
        let (hash, size) = self.entries.get(name).context("镜像中未找到资源")?;
        ensure!(
            hash.eq_ignore_ascii_case(expected),
            "镜像资源与当前索引不一致"
        );
        ensure!(*size <= 512 << 20, "资源包过大");
        let response = retry(|| {
            self.client
                .get(format!("{BASE}/android/{name}"))
                .send()?
                .error_for_status()
        })?;
        let mut bytes = Vec::new();
        let background = matches!(
            name,
            "area/common_bg" | "worldmap/background/area1" | "character_archive/bg_area_small"
        );
        let limit = size + 5 + if background { 65536 } else { 0 };
        response.take(limit).read_to_end(&mut bytes)?;
        validate(&bytes, *size, background)?;
        Ok(bytes)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repacked_background_still_requires_complete_container() -> Result<()> {
        let mut body = b"UnityFS\0\0\0\0\x085.x.x\x000.0.0\0".to_vec();
        let length = body.len() as u64 + 8;
        body.extend(length.to_be_bytes());
        assert!(validate(&body, length + 12, false).is_err());
        super::super::unmask_header(&mut body);
        let mut wrapped = vec![16, 0, 0, 0];
        wrapped.extend(body);
        validate(&wrapped, length + 12, true)?;
        wrapped.pop();
        assert!(validate(&wrapped, length + 12, true).is_err());
        Ok(())
    }

    #[test]
    fn rejects_stale_or_misaligned_index() -> Result<()> {
        let mut data = serde_json::json!({"format":"sekai-bundle-index","os":"android","version":1,
            "assetVersion":"1","names":["live2d/model/test","sound/system_live2d/voice/test","music/ignored"],
            "hashes":["a".repeat(32),"b".repeat(32),"c".repeat(32)],"sizes":[120,10,20]});
        let raw = serde_json::to_vec(&data)?;
        assert_eq!(project(&raw, "1")?.len(), 2);
        assert!(project(&raw, "2").is_err());
        data["sizes"] = serde_json::json!([123]);
        assert!(project(&serde_json::to_vec(&data)?, "1").is_err());
        Ok(())
    }
}
