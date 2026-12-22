//! Inspect the application cache only. Keep the pinned public catalog even
//! when a local snapshot is selected, and never traverse Windows junctions.
use crate::{read_json, text};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{fs, os::windows::fs::MetadataExt, path::Path};

fn reparse(m: &fs::Metadata) -> bool {
    m.file_attributes() & 0x400 != 0
}

#[derive(Default)]
struct Stats {
    total: u64,
    bundles: u64,
    unpacked: u64,
    old: u64,
    freed: u64,
    locked: usize,
}

pub fn inspect(root: &Path, clean: Option<bool>) -> Result<Value> {
    let mut stats = Stats::default();
    if root.try_exists()? {
        ensure!(!reparse(&root.symlink_metadata()?), "缓存根目录不能是链接");
        let saved = read_json(&root.join("library.json")).unwrap_or_default();
        let legacy = read_json(&root.join("session.json")).unwrap_or_default();
        let version = if saved["public"].is_object() { &saved["public"] } else { &legacy["version_info"] };
        stats.visit(root, root, version, clean)?;
    }
    ensure!(stats.locked == 0, "已释放 {} MiB，另有 {} 个文件正被其他程序占用，请关闭后重试", stats.freed / 1_048_576, stats.locked);
    Ok(json!({"total":stats.total,"bundles":stats.bundles,"unpacked":stats.unpacked,"old":stats.old,"freed":stats.freed}))
}

impl Stats {
    fn visit(&mut self, root: &Path, dir: &Path, version: &Value, clean: Option<bool>) -> Result<()> {
        let (dv, av) = (text(version, "dataVersion"), text(version, "assetVersion"));
        let numeric = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit() || b == b'.');
        let hash = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit());
        let model = |s: &str| s.rsplit_once('_').is_some_and(|(_, h)| hash(h, 12));
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            let meta = path.symlink_metadata()?;
            if reparse(&meta) { continue; }
            if meta.is_dir() {
                self.visit(root, &path, version, clean)?;
                if clean.is_some() && path != root { let _ = fs::remove_dir(&path); }
                continue;
            }
            if !meta.is_file() { continue; }
            let name = path.file_name().unwrap().to_string_lossy();
            let parts: Vec<_> = path.strip_prefix(root)?.iter().map(|s| s.to_str().unwrap_or("")).collect();
            let bundle = matches!(parts.as_slice(), ["bundles", _]) && hash(&name, 64);
            let unpacked = match parts.as_slice() {
                ["unpacked", "entries", f] => f.strip_suffix(".ready").is_some_and(model),
                ["unpacked", "voices", id, f] => hash(id, 12) && (f.ends_with(".wav") || f.ends_with(".lipsync.json")),
                ["unpacked", "motions", id, f] => hash(id, 12) && f.ends_with(".motion3.json"),
                ["unpacked", "backgrounds", f] => f.strip_suffix(".png").and_then(|s| s.rsplit_once('_')).is_some_and(|(_, h)| hash(h, 10)),
                ["unpacked", "models", id, "textures", f] => model(id) && f.ends_with(".png"),
                ["unpacked", "models", id, "clips", f] => model(id) && f.ends_with(".motion3.json"),
                ["unpacked", "models", id, "model.moc3" | "model.model3.json" | "model.physics3.json" | "targets.json"] => model(id),
                _ => false,
            };
            let old = match parts.as_slice() {
                ["master", ver, f] => numeric(dv) && numeric(ver) && *ver != dv && matches!(*f,
                    "gameCharacters.json" | "systemLive2ds.json" | "character2ds.json" | "costume2ds.json" | "costume2dGroups.json" | "characterArchiveVoices.json"),
                ["manifest", f] => numeric(av) && f.strip_suffix(".bin").or_else(|| f.strip_suffix(".moe.json")).is_some_and(|v| numeric(v) && v != av),
                _ => false,
            };
            let bytes = meta.len();
            if clean.is_some() && (bundle || old || (clean == Some(true) && unpacked)) {
                match fs::remove_file(&path) {
                    Ok(()) => self.freed += bytes,
                    Err(_) => { self.locked += 1; self.total += bytes; }
                }
                continue;
            }
            self.total += bytes;
            if bundle { self.bundles += bytes; }
            if unpacked { self.unpacked += bytes; }
            if old { self.old += bytes; }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cleanup_preserves_current_index_and_prunes_empty_dirs() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        for file in ["manifest/1.bin", "manifest/2.bin", "master/1/gameCharacters.json", "master/2/gameCharacters.json",
            "unpacked/voices/0123456789ab/b.wav", "unpacked/voices/export.mp4", "unpacked/voices/0123456789ab/export.json"] {
            crate::atomic(&root.join(file), b"data")?;
        }
        crate::atomic(&root.join("bundles").join("a".repeat(64)), b"data")?;
        assert_eq!(inspect(root, None)?["old"], 0);
        crate::atomic(&root.join("library.json"), br#"{"mode":"local","public":{"dataVersion":"2","assetVersion":"2"}}"#)?;
        assert_eq!(inspect(root, None)?["old"], 8);
        assert_eq!(inspect(root, Some(false))?["freed"], 12);
        assert!(!root.join("master/1").exists());
        assert!(!root.join("bundles").exists());
        assert!(root.join("unpacked/voices/0123456789ab/b.wav").exists());
        assert_eq!(inspect(root, Some(true))?["freed"], 4);
        for file in ["manifest/2.bin", "master/2/gameCharacters.json", "unpacked/voices/export.mp4", "unpacked/voices/0123456789ab/export.json", "library.json"] {
            assert!(root.join(file).exists());
        }
        Ok(())
    }
    #[test]
    fn cleanup_continues_past_locked_files() -> Result<()> {
        use std::os::windows::fs::OpenOptionsExt;
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let locked = root.join("bundles").join("b".repeat(64));
        let other = root.join("bundles").join("c".repeat(64));
        crate::atomic(&locked, b"hold")?;
        crate::atomic(&other, b"drop")?;
        let _guard = fs::OpenOptions::new().read(true).share_mode(0).open(&locked)?;
        assert!(inspect(root, Some(false)).is_err());
        assert!(locked.exists());
        assert!(!other.exists());
        Ok(())
    }
}
