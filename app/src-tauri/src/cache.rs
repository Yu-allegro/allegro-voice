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
}

pub fn inspect(root: &Path, clean: Option<bool>) -> Result<Value> {
    let mut stats = Stats::default();
    if root.try_exists()? {
        ensure!(!reparse(&root.symlink_metadata()?), "缓存根目录不能是链接");
        let saved = read_json(&root.join("library.json")).unwrap_or_default();
        let legacy = read_json(&root.join("session.json")).unwrap_or_default();
        let version = if saved["public"].is_object() {
            &saved["public"]
        } else {
            &legacy["version_info"]
        };
        stats.visit(root, root, version, clean)?;
    }
    Ok(
        json!({"total":stats.total,"bundles":stats.bundles,"unpacked":stats.unpacked,
        "old":stats.old,"freed":stats.freed}),
    )
}

impl Stats {
    fn visit(
        &mut self,
        root: &Path,
        dir: &Path,
        version: &Value,
        clean: Option<bool>,
    ) -> Result<()> {
        let dv = text(version, "dataVersion");
        let av = text(version, "assetVersion");
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            let meta = path.symlink_metadata()?;
            if reparse(&meta) {
                continue;
            }
            let rel = path.strip_prefix(root)?;
            if meta.is_dir() {
                self.visit(root, &path, version, clean)?;
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy();
            let parts: Vec<_> = rel.iter().map(|s| s.to_str().unwrap_or("")).collect();
            let numeric =
                |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit() || b == b'.');
            let bundle = matches!(parts.as_slice(), ["bundles", _])
                && name.len() == 64
                && name.bytes().all(|b| b.is_ascii_hexdigit());
            let hash = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit());
            let model = |s: &str| s.rsplit_once('_').is_some_and(|(_, h)| hash(h, 12));
            let unpacked = match parts.as_slice() {
                ["unpacked", "entries", file] => file.strip_suffix(".ready").is_some_and(model),
                ["unpacked", "voices", id, file] => {
                    hash(id, 12) && (file.ends_with(".wav") || file.ends_with(".lipsync.json"))
                }
                ["unpacked", "motions", id, file] => {
                    hash(id, 12) && file.ends_with(".motion3.json")
                }
                ["unpacked", "backgrounds", file] => file
                    .strip_suffix(".png")
                    .and_then(|s| s.rsplit_once('_'))
                    .is_some_and(|(_, h)| hash(h, 10)),
                ["unpacked", "models", id, "textures", file] => model(id) && file.ends_with(".png"),
                ["unpacked", "models", id, "clips", file] => {
                    model(id) && file.ends_with(".motion3.json")
                }
                ["unpacked", "models", id, "model.moc3" | "model.model3.json" | "model.physics3.json" | "targets.json"] => {
                    model(id)
                }
                _ => false,
            };
            let old = match parts.as_slice() {
                ["master", ver, file] => {
                    numeric(dv)
                        && numeric(ver)
                        && *ver != dv
                        && matches!(
                            *file,
                            "gameCharacters.json"
                                | "systemLive2ds.json"
                                | "character2ds.json"
                                | "costume2ds.json"
                                | "costume2dGroups.json"
                                | "characterArchiveVoices.json"
                        )
                }
                ["manifest", file] => {
                    numeric(av)
                        && file
                            .strip_suffix(".bin")
                            .or_else(|| file.strip_suffix(".moe.json"))
                            .is_some_and(|v| numeric(v) && v != av)
                }
                _ => false,
            };
            let bytes = meta.len();
            if clean.is_some() && (bundle || old || (clean == Some(true) && unpacked)) {
                fs::remove_file(&path)?;
                self.freed += bytes;
                continue;
            }
            self.total += bytes;
            if bundle {
                self.bundles += bytes;
            }
            if unpacked {
                self.unpacked += bytes;
            }
            if old {
                self.old += bytes;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cleanup_preserves_current_index_and_unrelated_files() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        for file in [
            "manifest/1.bin",
            "manifest/2.bin",
            "master/1/gameCharacters.json",
            "master/2/gameCharacters.json",
            "unpacked/voices/0123456789ab/b.wav",
            "unpacked/voices/export.mp4",
            "unpacked/voices/0123456789ab/export.json",
        ] {
            crate::atomic(&root.join(file), b"data")?;
        }
        crate::atomic(&root.join("bundles").join("a".repeat(64)), b"data")?;
        assert_eq!(inspect(root, None)?["old"], 0);
        crate::atomic(
            &root.join("library.json"),
            br#"{"mode":"local","public":{"dataVersion":"2","assetVersion":"2"}}"#,
        )?;
        assert_eq!(inspect(root, None)?["old"], 8);
        assert_eq!(inspect(root, Some(false))?["freed"], 12);
        assert!(root.join("unpacked/voices/0123456789ab/b.wav").exists());
        assert_eq!(inspect(root, Some(true))?["freed"], 4);
        for file in [
            "manifest/2.bin",
            "master/2/gameCharacters.json",
            "unpacked/voices/export.mp4",
            "unpacked/voices/0123456789ab/export.json",
            "library.json",
        ] {
            assert!(root.join(file).exists());
        }
        Ok(())
    }
}
