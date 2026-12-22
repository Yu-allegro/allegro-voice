use crate::{
    atomic, hex_lower,
    library::{Library, Origins},
    num, read_json, text, LockExt,
};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value as V};
use sha1::{Digest, Sha1};
use std::{
    fs,
    io::Cursor,
    path::{Path, PathBuf},
};
use unity_rs_core::{
    image_export::{encode_rgba_image, ImageFormat, ImageRowOrder},
    live2d_motion::CubismMotionTargetNames as Targets,
    loader::AssetLoadOptions,
    source::Region,
    studio::{Studio, StudioObject},
};
fn hash(s: &str) -> String {
    hex_lower(Sha1::digest(s))[..12].into()
}
fn filename(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .to_owned()
}
fn url(rel: &str) -> String {
    format!("http://voice.localhost/{rel}")
}
fn png(o: &StudioObject) -> Result<Vec<u8>> {
    let image = o.decode_texture_mip(0, Default::default())?;
    Ok(encode_rgba_image(
        &image,
        ImageFormat::Png,
        ImageRowOrder::UnityDecoded,
        &Default::default(),
    )?)
}
struct Request<'a> {
    library: &'a Library,
    origins: Origins,
}
impl std::ops::Deref for Request<'_> {
    type Target = Library;
    fn deref(&self) -> &Library {
        self.library
    }
}
fn bundle(lib: &Request, name: &str) -> Result<Studio> {
    let mut bytes = lib.bundle(name, &lib.origins)?;
    if bytes.starts_with(&[16, 0, 0, 0]) {
        bytes.drain(..4);
        crate::library::unmask_header(&mut bytes);
    }
    Ok(Studio::open_region_with_options(
        name,
        Region::from_bytes(bytes),
        AssetLoadOptions {
            unity_version_override: Some(crate::UNITY_VERSION.parse()?),
            ..Default::default()
        },
    )?)
}
fn targets(bytes: &[u8]) -> Result<Targets> {
    ensure!(
        bytes.starts_with(b"MOC3") && bytes.len() >= 704,
        "无效的模型"
    );
    let int = |i: usize| -> Result<usize> {
        let val = bytes.get(i..i + 4).context("无效的模型偏移")?.try_into()?;
        Ok(if bytes[5] == 0 {
            u32::from_le_bytes(val)
        } else {
            u32::from_be_bytes(val)
        } as usize)
    };
    let table = (0..160)
        .map(|i| int(64 + i * 4))
        .collect::<Result<Vec<_>>>()?;
    let ids = |slot: usize, count: usize, prefix: &str| -> Vec<String> {
        if count == 0 {
            return vec![];
        }
        for &off in std::iter::once(&table[slot]).chain(&table) {
            let Some(buf) = bytes.get(off..off + count * 64) else {
                continue;
            };
            let name = |line: &[u8; 64]| {
                String::from_utf8_lossy(line.split(|b| *b == 0).next().unwrap_or_default())
                    .into_owned()
            };
            if !buf.as_chunks::<64>().0.iter().take(8).all(|s| {
                let n = name(s);
                !n.is_empty() && n.bytes().all(|c| (32..127).contains(&c))
            }) {
                continue;
            }
            let names = buf.as_chunks::<64>().0.iter().map(name).collect::<Vec<_>>();
            if off == table[slot] || names.iter().any(|n| n.starts_with(prefix)) {
                return names;
            }
        }
        vec![]
    };
    let parameters = ids(50, int(table[0] + 20)?, "Param");
    ensure!(!parameters.is_empty(), "模型缺少参数");
    Ok(Targets {
        parameters,
        parts: ids(3, int(table[0])?, "Part"),
    })
}
fn motion(o: &StudioObject, t: &Targets, out: &Path) -> Result<()> {
    let clip = o.read_cubism_clip_motion(t, Default::default())?;
    ensure!(!clip.curves.is_empty(), "动作缺少曲线");
    let mut data = vec![];
    clip.write_motion3_json(false, &mut data, 32 << 20)?;
    atomic(out, &data)
}
fn model(lib: &Request, name: &str, dir: &Path) -> Result<Option<Targets>> {
    let lock = lib.resource_lock(dir);
    let _guard = lock.acquire();
    let moc = dir.join("model.moc3");
    let config = dir.join("model.model3.json");
    if moc.is_file() && config.is_file() {
        return Ok(None);
    }
    let studio = bundle(lib, name)?;
    let mut refs = json!({"Moc":"model.moc3"});
    let mut textures = vec![];
    let mut groups = V::Null;
    let mut t = None;
    for o in studio.objects() {
        let label = format!(
            "{} {}",
            o.name().unwrap_or_default(),
            o.container().unwrap_or_default()
        )
        .to_lowercase();
        match o.class_id() {
            49 if label.contains(".moc3") => {
                let data = o.read_text_bytes(64 << 20)?;
                t = Some(targets(&data)?);
                atomic(&moc, &data)?
            }
            49 if label.contains("physics3") => {
                atomic(
                    &dir.join("model.physics3.json"),
                    &o.read_text_bytes(16 << 20)?,
                )?;
                refs["Physics"] = json!("model.physics3.json")
            }
            49 if label.contains("model3") => {
                if let Ok(mut data) = serde_json::from_slice::<V>(&o.read_text_bytes(8 << 20)?) {
                    groups = data["Groups"].take()
                }
            }
            28 => {
                let file = format!("textures/{}.png", filename(o.name().unwrap_or("texture")));
                atomic(&dir.join(&file), &png(&o)?)?;
                textures.push(file)
            }
            _ => {}
        }
    }
    let t = t.context("模型缺少 moc3")?;
    ensure!(!textures.is_empty(), "缺少模型纹理");
    textures.sort_by_key(|s| {
        (
            s.split("texture_")
                .nth(1)
                .and_then(|v| v.split('.').next()?.parse::<u32>().ok())
                .unwrap_or(9999),
            s.clone(),
        )
    });
    refs["Textures"] = json!(textures);
    if groups.as_array().is_none_or(Vec::is_empty) {
        groups = json!([{"Target":"Parameter","Name":"EyeBlink","Ids":["ParamEyeLOpen","ParamEyeROpen"]},{"Target":"Parameter","Name":"LipSync","Ids":["ParamMouthOpenY"]}])
    }
    for o in studio.objects().filter(|o| o.class_id() == 74) {
        if let Some(n) = o.name() {
            let _ = motion(
                &o,
                &t,
                &dir.join(format!(
                    "clips/{}.motion3.json",
                    filename(&n.to_lowercase())
                )),
            );
        }
    }
    atomic(
        &dir.join("targets.json"),
        &serde_json::to_vec(&json!({"parameters":t.parameters,"parts":t.parts}))?,
    )?;
    atomic(
        &config,
        &serde_json::to_vec(&json!({"Version":3,"FileReferences":refs,"Groups":groups}))?,
    )?;
    Ok(Some(t))
}

fn load_targets(folder: &Path) -> Result<Targets> {
    #[derive(serde::Deserialize)]
    struct Cached {
        parameters: Vec<String>,
        parts: Vec<String>,
    }
    if let Ok(Some(t)) =
        fs::read(folder.join("targets.json")).map(|b| serde_json::from_slice::<Cached>(&b).ok())
    {
        if !t.parameters.is_empty()
            && t.parameters
                .iter()
                .chain(&t.parts)
                .all(|s| !s.is_empty() && s.len() <= 64)
        {
            return Ok(Targets {
                parameters: t.parameters,
                parts: t.parts,
            });
        }
    }
    targets(&fs::read(folder.join("model.moc3"))?)
}
const LIPSYNC_VERSION: u64 = 5;

fn lipsync(data: &[u8]) -> Result<V> {
    let mut wav = hound::WavReader::new(Cursor::new(data))?;
    let spec = wav.spec();
    let rate = spec.sample_rate as usize;
    let channels = spec.channels as usize;
    ensure!(rate > 0 && channels > 0, "音频参数无效");
    let scale = 2f64.powi(spec.bits_per_sample as i32 - 1) * channels as f64;
    let samples = wav.samples::<i32>().collect::<Result<Vec<_>, _>>()?;
    let mono = samples
        .chunks_exact(channels)
        .map(|s| s.iter().map(|v| *v as f64).sum::<f64>() / scale)
        .collect::<Vec<_>>();
    let mut smoothed = 0.;
    let mut output = 0.;
    let mut levels = vec![];
    let half_win = (rate / 30).max(1);
    for i in 0..(mono.len() * 60).div_ceil(rate) {
        let center = ((i + 2) * rate / 60).min(mono.len().saturating_sub(1));
        let start = center.saturating_sub(half_win);
        let end = (center + half_win).min(mono.len());
        let part = &mono[start..end];
        let rms = (part.iter().map(|x| x * x).sum::<f64>() / part.len().max(1) as f64).sqrt();
        let goal = ((rms - 0.015) * 1.8).clamp(0., 0.66);
        smoothed += (goal - smoothed) * if goal > smoothed { 0.22 } else { 0.10 };
        output += (smoothed - output) * 0.30;
        levels.push((output * 10000.).round() / 10000.)
    }
    Ok(
        json!({"v":LIPSYNC_VERSION,"fps":60,"durationSec":mono.len() as f64/rate as f64,"rms":levels}),
    )
}
fn cached_lipsync(path: &Path, lip: &Path) -> Option<V> {
    if !path.is_file() {
        return None;
    }
    if let Ok(data) = read_json(lip) {
        if data["v"].as_u64() == Some(LIPSYNC_VERSION) {
            return Some(data);
        }
    }
    let wav = fs::read(path).ok()?;
    let data = lipsync(&wav).ok()?;
    let bytes = serde_json::to_vec(&data).ok()?;
    let _ = atomic(lip, &bytes);
    Some(data)
}
fn audio(lib: &Request, key: &str, cue: &str, path: &Path) -> Result<V> {
    let lock = lib.resource_lock(path);
    let _guard = lock.acquire();
    let lip = path.with_extension("lipsync.json");
    if let Some(data) = cached_lipsync(path, &lip) {
        return Ok(data);
    }
    let decode = lib.resource_lock(&lib.dir.join("audio").join(hash(key)));
    let guard = decode.acquire();
    let cached = lib
        .audio
        .acquire()
        .as_ref()
        .filter(|v| v.0 == key)
        .map(|v| v.1.clone());
    let tracks = if let Some(tracks) = cached {
        tracks
    } else {
        let studio = bundle(lib, key)?;
        let obj = studio
            .objects()
            .find(|o| {
                o.class_id() == 49
                    && [o.name(), o.container()]
                        .into_iter()
                        .flatten()
                        .any(|s| s.to_lowercase().contains(".acb"))
            })
            .context("未找到语音轨道")?;
        let raw = obj.read_text_bytes(256 << 20)?;
        let tracks =
            cridecoder::acb::decode_acb_to_wav_to_memory_parallel(Cursor::new(raw), None, None, 4)?;
        let tracks = std::sync::Arc::new(tracks);
        *lib.audio.acquire() = Some((key.into(), tracks.clone()));
        tracks
    };
    drop(guard);
    let track = tracks
        .iter()
        .find(|t| t.name.eq_ignore_ascii_case(cue))
        .or_else(|| {
            tracks
                .iter()
                .find(|t| t.name.to_lowercase().contains(&cue.to_lowercase()))
        })
        .or_else(|| {
            if tracks.len() == 1 {
                tracks.first()
            } else {
                None
            }
        })
        .context("找不到对应的语音")?;
    let data = lipsync(&track.data)?;
    atomic(path, &track.data)?;
    atomic(&lip, &serde_json::to_vec(&data)?)?;
    Ok(data)
}
struct Files {
    model: String,
    folder: String,
    wav: String,
    cue: String,
    ready: PathBuf,
}
fn files(root: &Path, e: &V, costume: &str) -> Files {
    let model = if costume.is_empty() {
        text(e, "modelBundleName")
    } else {
        costume
    };
    let id = num(e, "id");
    let key = hash(model);
    let folder = format!(
        "models/{}_{key}",
        filename(model.rsplit('/').next().unwrap_or_default())
    );
    let mut cue = text(e, "voice").to_owned();
    if cue.is_empty() {
        cue = format!("cue_{id}")
    };
    let voice = hash(&format!("{}|{cue}", text(e, "voiceBundleName")));
    Files {
        model: model.to_owned(),
        folder,
        wav: format!("voices/{voice}/{}.wav", filename(&cue)),
        cue,
        ready: root.join(format!("entries/{id}_{key}.ready")),
    }
}
fn candidates<'a>(e: &'a V, f: &'a Files) -> Vec<&'a str> {
    std::iter::once(text(e, "motionBundleName"))
        .chain(
            e["motionBundleFallbacks"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(V::as_str),
        )
        .chain(std::iter::once(f.model.as_str()))
        .filter(|key| !key.is_empty())
        .collect()
}

fn clip_path(f: &Files, key: &str, kind: &str, name: &str) -> String {
    let key_hash = hash(&format!("{}|{}", key, hash(&f.model)));
    format!("motions/{key_hash}/{kind}_{name}.motion3.json")
}

fn valid_clip(path: &Path) -> bool {
    let Ok(data) = read_json(path) else {
        return false;
    };
    data["Meta"]["Duration"].as_f64().is_some_and(|n| n > 0.)
        && data["Curves"].as_array().is_some_and(|curves| {
            !curves.is_empty()
                && curves.iter().all(|c| {
                    !text(c, "Id").is_empty()
                        && c["Segments"].as_array().is_some_and(|s| s.len() >= 2)
                })
        })
}

// Reconstruct paths from the current catalog. A legacy .ready file can be just
// "1", and early Studio builds also wrote it when both clips were missing.
fn clip_paths(f: &Files, keys: &[&str], kind: &str, name: &str) -> Vec<String> {
    let name = filename(&name.to_lowercase());
    std::iter::once(format!("{}/clips/{name}.motion3.json", f.folder))
        .chain(keys.iter().map(|key| clip_path(f, key, kind, &name)))
        .collect()
}

fn cached_clip(root: &Path, f: &Files, keys: &[&str], kind: &str, name: &str) -> Option<String> {
    if name.is_empty() {
        return None;
    }
    clip_paths(f, keys, kind, name)
        .into_iter()
        .find(|rel| valid_clip(&root.join(rel)))
}

fn complete(root: &Path, e: &V, f: &Files) -> bool {
    let keys = candidates(e, f);
    if !root.join(&f.wav).is_file()
        || !root.join(&f.wav).with_extension("lipsync.json").is_file()
        || !root.join(&f.folder).join("model.model3.json").is_file()
        || !root.join(&f.folder).join("model.moc3").is_file()
    {
        return false;
    }
    let Ok(marker) = read_json(&f.ready) else {
        return false;
    };
    let motion = text(e, "motion");
    let expression = text(e, "expression");
    if marker["v"] == 2 {
        // Only stat paths reconstructed from the catalog, never arbitrary marker paths.
        let present = |field: &str, kind: &str, name: &str| {
            !name.is_empty()
                && clip_paths(f, &keys, kind, name).iter().any(|rel| {
                    text(&marker, field) == rel
                        && root
                            .join(rel)
                            .metadata()
                            .is_ok_and(|m| m.is_file() && m.len() > 0)
                })
        };
        return marker["motion"] == motion
            && marker["expression"] == expression
            && marker["voiceBundle"] == e["voiceBundleName"]
            && marker["cue"] == f.cue
            && present("motionRel", "body", motion)
            && (expression.is_empty() || present("exprRel", "face", expression));
    }
    cached_clip(root, f, &keys, "body", motion).is_some()
        && (expression.is_empty() || cached_clip(root, f, &keys, "face", expression).is_some())
}

pub fn cached(lib: &Library, e: &V) -> bool {
    let root = lib.dir.join("unpacked");
    complete(&root, e, &files(&root, e, ""))
}

fn clip_rank(o: &StudioObject, name: &str) -> Option<u8> {
    let a = o.name().unwrap_or_default().trim().to_lowercase();
    let b = Path::new(o.container().unwrap_or_default())
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    if a == name {
        Some(0)
    } else if b == name {
        Some(1)
    } else if a.ends_with(&name) || b.ends_with(&name) {
        Some(2)
    } else {
        None
    }
}

fn idle_names(requested: &str) -> impl Iterator<Item = String> + '_ {
    let family = requested.split_once('-').map_or("w", |(prefix, _)| prefix);
    [
        "normal01-pose",
        "normal-pose01",
        "normal01-idle",
        "normal-idle01",
        "normal01-nod",
        "normal-nod01",
    ]
    .into_iter()
    .map(move |suffix| format!("{family}-{suffix}"))
}

fn background(lib: &Request, root: &Path) -> Option<String> {
    for n in [
        "area/common_bg",
        "worldmap/background/area1",
        "character_archive/bg_area_small",
    ] {
        let rel = format!(
            "backgrounds/{}_{}.png",
            n.rsplit('/').next()?,
            &hash(n)[..10]
        );
        let path = root.join(&rel);
        let lock = lib.resource_lock(&path);
        let _guard = lock.acquire();
        if path.is_file() {
            return Some(rel);
        }
        if let Ok(studio) = bundle(lib, n) {
            let mut candidates = vec![];
            for o in studio.objects().filter(|o| o.class_id() == 28) {
                if let Ok(image) = o.decode_texture_mip(0, Default::default()) {
                    let priority =
                        matches!(o.name(), Some("bg_area_1" | "bg_area_small_1" | "area1"));
                    candidates.push(((priority, image.width * image.height), image))
                }
            }
            if let Some((_, image)) = candidates.into_iter().max_by_key(|p| p.0) {
                let data = encode_rgba_image(
                    &image,
                    ImageFormat::Png,
                    ImageRowOrder::UnityDecoded,
                    &Default::default(),
                )
                .ok()?;
                atomic(&path, &data).ok()?;
                return Some(rel);
            }
        }
    }
    None
}
pub fn save_entry(lib: &Library, e: &V, out: &Path, png: Option<&str>) -> Result<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let name = format!("{}_{}", num(e, "id"), filename(text(e, "characterName")));
    if let Some(data) = png {
        ensure!(data.len() <= 96 * 1024 * 1024, "图片过大");
        let bytes = STANDARD.decode(data)?;
        ensure!(
            bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.get(12..16) == Some(b"IHDR"),
            "无效的 PNG 图片"
        );
        atomic(&out.join(format!("{name}.png")), &bytes)
    } else {
        let root = lib.dir.join("unpacked");
        let wav = root.join(files(&root, e, "").wav).canonicalize()?;
        ensure!(
            wav.starts_with(root.join("voices").canonicalize()?)
                && wav.extension().is_some_and(|s| s == "wav"),
            "无效的语音路径"
        );
        atomic(&out.join(format!("{name}.wav")), &fs::read(wav)?)
    }
}

pub fn prepare(lib: &Library, e: &V, costume: &str) -> Result<V> {
    let request = Request {
        library: lib,
        origins: Origins::default(),
    };
    let lib = &request;
    let root = lib.dir.join("unpacked");
    let f = files(&root, e, costume);
    let folder = root.join(&f.folder);
    let wav = root.join(&f.wav);
    let ((lip, audio_ms), bg, body, face, warning) = std::thread::scope(|scope| -> Result<_> {
        let voice = scope.spawn(|| {
            let started = std::time::Instant::now();
            let result = audio(lib, text(e, "voiceBundleName"), &f.cue, &wav);
            (result, started.elapsed().as_secs_f64() * 1000.0)
        });
        let bg = scope.spawn(|| background(lib, &root));
        let t = model(lib, &f.model, &folder)?;
        let (body, face, warning) = clips(lib, e, &root, &folder, &f, t)?;
        let (lip, audio_ms) = voice
            .join()
            .map_err(|_| anyhow::anyhow!("语音处理失败"))?;
        Ok(((lip?, audio_ms), bg.join().unwrap_or_default(), body, face, warning))
    })?;
    if warning.is_none() {
        let lock = lib.resource_lock(&f.ready);
        let _guard = lock.acquire();
        let marker = serde_json::to_vec(&json!({
            "v":2, "motion":text(e,"motion"), "expression":text(e,"expression"), "voiceBundle":e["voiceBundleName"],
            "cue":f.cue, "motionRel":body, "exprRel":face, "bgRel":bg
        }))?;
        if fs::read(&f.ready).ok().as_ref() != Some(&marker) {
            atomic(&f.ready, &marker)?;
        }
    }
    Ok(json!({
        "assetOrigins":lib.origins.list(), "entry":e, "modelBundle":f.model, "modelUrl":url(&format!("{}/model.model3.json",f.folder)),
        "motionUrl":url(&body), "expressionUrl":face.as_deref().map(url), "motionWarning":warning,
        "voiceUrl":url(&f.wav), "voicePath":wav, "lipSync":lip, "audioMs":audio_ms, "bgUrl":bg.as_deref().map(url)
    }))
}

fn clips(
    lib: &Request,
    e: &V,
    root: &Path,
    folder: &Path,
    f: &Files,
    mut t: Option<Targets>,
) -> Result<(String, Option<String>, Option<String>)> {
    let keys = candidates(e, f);
    let mut loaded = std::collections::HashMap::new();
    let mut errors = vec![];
    let mut clip = |kind: &str, name: &str| -> Option<String> {
        if name.is_empty() {
            return None;
        }
        if let Some(rel) = cached_clip(root, f, &keys, kind, name) {
            return Some(rel);
        }
        let name = filename(&name.to_lowercase());
        for &key in &keys {
            let Some(s) = loaded.entry(key).or_insert_with(|| match bundle(lib, key) {
                Ok(s) => Some(s),
                Err(err) => {
                    let reason = match err.downcast_ref::<reqwest::Error>() {
                        Some(http) if http.is_timeout() => "获取资源超时".into(),
                        Some(http) if http.status().is_some() => {
                            format!("资源服务返回 HTTP {}", http.status().unwrap().as_u16())
                        }
                        Some(_) => "资源服务连接失败".into(),
                        None => err.to_string(),
                    };
                    errors.push(format!("{key}：{reason}"));
                    None
                }
            }) else {
                continue;
            };
            let obj = s
                .objects()
                .filter(|o| o.class_id() == 74)
                .filter_map(|o| clip_rank(&o, &name).map(|rank| (rank, o)))
                .min_by_key(|v| v.0);
            if let Some((_, o)) = obj {
                let rel = clip_path(f, key, kind, &name);
                let path = root.join(&rel);
                let lock = lib.resource_lock(&path);
                let _guard = lock.acquire();
                if valid_clip(&path) {
                    return Some(rel);
                }
                if t.is_none() {
                    match load_targets(folder) {
                        Ok(names) => t = Some(names),
                        Err(err) => {
                            errors.push(err.to_string());
                            return None;
                        }
                    }
                }
                match motion(&o, t.as_ref()?, &path) {
                    Ok(()) if valid_clip(&path) => return Some(rel),
                    Ok(()) => errors.push(format!("{name} 的动作曲线无效")),
                    Err(err) => errors.push(format!("{name}：{err}")),
                }
            }
        }
        None
    };
    let requested = text(e, "motion");
    let exact = clip("body", requested);
    let fallback = exact.is_none();
    let body = exact.or_else(|| idle_names(requested).find_map(|name| clip("body", &name)));
    let expression = text(e, "expression");
    let face = clip("face", expression);
    let detail = || {
        errors
            .first()
            .map(String::as_str)
            .unwrap_or("资源包中未找到对应片段")
    };
    let problem = |kind: &str, name: &str| {
        format!(
            "{} · {} 缺少{kind} {name}，请联网重试或同步语音库。{}",
            num(e, "id"),
            text(e, "characterName"),
            detail()
        )
    };
    let body = body.with_context(|| problem("动作", requested))?;
    ensure!(
        expression.is_empty() || face.is_some(),
        "{}",
        problem("表情", expression)
    );
    let warning = fallback.then(|| problem("原动作", requested));
    Ok((body, face, warning))
}

#[cfg(test)]
mod motion_tests {
    use super::*;
    #[test]
    #[ignore = "requires a disposable Studio cache containing voices 7441-7461"]
    fn cached_batch() -> Result<()> {
        let dir = PathBuf::from(
            std::env::var_os("ALLEGRO_TEST_FIXTURE").context("missing test directory")?,
        );
        let start = std::time::Instant::now();
        let lib = Library::load(&dir.join("data-cache"), "", "resume")?;
        println!("Library: {:?}", start.elapsed());
        for id in 7441..=7461 {
            assert!(cached(&lib, lib.entry(id)?), "missing cached voice {id}");
        }
        let start = std::time::Instant::now();
        for i in 0..1000 {
            let e = lib.entry(7441 + i % 21)?;
            let p = prepare(&lib, e, "")?;
            assert!(p["motionWarning"].is_null());
            assert!(p["motionUrl"].is_string() && p["expressionUrl"].is_string());
            assert_eq!(p["entry"]["id"], e["id"]);
        }
        println!("1,000 cached preparations: {:?}", start.elapsed());
        Ok(())
    }

    #[test]
    fn model_offsets_and_target_cache() -> Result<()> {
        let mut bytes = vec![0; 896];
        bytes[..4].copy_from_slice(b"MOC3");
        for (offset, value) in [(64, 704u32), (264, 768), (724, 1), (76, 832), (704, 1)] {
            bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
        }
        bytes[768..774].copy_from_slice(b"ParamX");
        bytes[832..837].copy_from_slice(b"PartY");
        assert!(targets(&bytes[..703]).is_err());
        let dir = tempfile::tempdir()?;
        atomic(&dir.path().join("model.moc3"), &bytes)?;
        atomic(&dir.path().join("targets.json"), b"broken")?;
        let parsed = load_targets(dir.path())?;
        assert_eq!(parsed.parameters, ["ParamX"]);
        assert_eq!(parsed.parts, ["PartY"]);
        bytes[64..68].fill(255);
        assert!(targets(&bytes).is_err());
        Ok(())
    }

    #[test]
    fn lip_envelope_uses_stereo_average_and_partial_frame() -> Result<()> {
        let mut data = Cursor::new(Vec::new());
        let mut wav = hound::WavWriter::new(
            &mut data,
            hound::WavSpec {
                channels: 2,
                sample_rate: 44100,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )?;
        for _ in 0..1470 {
            wav.write_sample(16384i16)?;
        }
        wav.write_sample(-16384i16)?;
        wav.write_sample(16384i16)?;
        wav.finalize()?;
        let lip = lipsync(data.get_ref())?;
        assert_eq!(lip["v"], LIPSYNC_VERSION);
        assert_eq!(lip["rms"], json!([0.0436, 0.108]));
        assert_eq!(lip["durationSec"], 736.0 / 44100.0);
        Ok(())
    }

    #[test]
    fn cached_lipsync_recomputes_stale_cache_from_wav() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let wav = dir.path().join("voice.wav");
        let lip = wav.with_extension("lipsync.json");
        let mut data = Cursor::new(Vec::new());
        let mut writer = hound::WavWriter::new(
            &mut data,
            hound::WavSpec {
                channels: 1,
                sample_rate: 44100,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )?;
        for _ in 0..735 {
            writer.write_sample(8192i16)?;
        }
        writer.finalize()?;
        atomic(&wav, data.get_ref())?;
        atomic(&lip, br#"{"v":4,"fps":60,"durationSec":0.01,"rms":[1.0]}"#)?;

        let upgraded = cached_lipsync(&wav, &lip).context("recomputed lipsync")?;
        assert_eq!(upgraded["v"], LIPSYNC_VERSION);
        assert_eq!(upgraded["rms"], json!([0.0279]));
        assert_eq!(read_json(&lip)?["v"], LIPSYNC_VERSION);

        atomic(&wav, b"not a wav")?;
        let fast = cached_lipsync(&wav, &lip).context("v5 cache hit")?;
        assert_eq!(fast["rms"], json!([0.0279]));

        fs::remove_file(&lip)?;
        assert!(cached_lipsync(&wav, &lip).is_none());
        Ok(())
    }

    #[test]
    fn lip_envelope_bridges_short_gaps_and_releases_gradually() -> Result<()> {
        let mut data = Cursor::new(Vec::new());
        let mut writer = hound::WavWriter::new(
            &mut data,
            hound::WavSpec {
                channels: 1,
                sample_rate: 44100,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )?;
        for _ in 0..10 * 735 {
            writer.write_sample(8192i16)?;
        }
        for _ in 0..3 * 735 {
            writer.write_sample(0i16)?;
        }
        for _ in 0..10 * 735 {
            writer.write_sample(8192i16)?;
        }
        for _ in 0..30 * 735 {
            writer.write_sample(0i16)?;
        }
        writer.finalize()?;

        let lip = lipsync(data.get_ref())?;
        let rms: Vec<f64> = lip["rms"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap())
            .collect();
        let peak = rms[..23].iter().copied().fold(0.0, f64::max);
        assert!(peak > 0.25 && peak < 0.50, "unexpected speech peak: {peak}");
        assert!(
            rms[10..13].iter().all(|&v| v > 0.20),
            "short gap closed prematurely: {:?}",
            &rms[10..13]
        );
        for pair in rms[25..].windows(2) {
            assert!(
                pair[1] <= pair[0],
                "release did not decay monotonically: {:?}",
                &rms[25..]
            );
        }
        assert!(
            *rms.last().unwrap() < 0.05,
            "pause did not settle: {:?}",
            rms.last()
        );
        Ok(())
    }

    #[test]
    fn concurrent_prepare_and_light_exports() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let lib = Library::load(dir.path(), "", "resume")?;
        let root = dir.path().join("unpacked");
        let e = json!({"id":42,"characterName":"Test","modelBundleName":"model","motionBundleName":"primary","motion":"idle"});
        let f = files(&root, &e, "");
        for path in [
            root.join(&f.wav),
            root.join(&f.folder).join("model.model3.json"),
            root.join(&f.folder).join("model.moc3"),
        ] {
            atomic(&path, b"fixture")?;
        }
        atomic(
            &root.join(&f.wav).with_extension("lipsync.json"),
            &serde_json::to_vec(&json!({"v":LIPSYNC_VERSION}))?,
        )?;
        atomic(
            &root.join(clip_path(&f, "primary", "body", "idle")),
            br#"{"Meta":{"Duration":1},"Curves":[{"Id":"ParamAngleX","Segments":[0,1]}]}"#,
        )?;
        std::thread::scope(|scope| -> Result<()> {
            let jobs = [(); 4].map(|_| scope.spawn(|| prepare(&lib, &e, "")));
            for job in jobs {
                assert_eq!(job.join().unwrap()?["assetOrigins"], json!(["cache"]));
            }
            Ok(())
        })?;
        assert!(cached(&lib, &e));
        let out = dir.path().join("out");
        save_entry(&lib, &e, &out, None)?;
        assert_eq!(fs::read(out.join("42_Test.wav"))?, b"fixture");
        assert!(save_entry(&lib, &e, &out, Some("bad")).is_err());
        save_entry(&lib,&e,&out,Some("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="))?;
        assert!(out.join("42_Test.png").is_file());
        Ok(())
    }

    #[test]
    fn legacy_marker_or_idle_is_not_proof_of_complete_motion() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let e = json!({"id":7451,"modelBundleName":"model","motionBundleName":"primary","motionBundleFallbacks":["older"],"motion":"m-normal14-tilthead","expression":"face_smile_01"});
        let f = files(root, &e, "");
        for path in [
            f.ready.clone(),
            root.join(&f.wav),
            root.join(&f.wav).with_extension("lipsync.json"),
            root.join(&f.folder).join("model.model3.json"),
            root.join(&f.folder).join("model.moc3"),
        ] {
            atomic(&path, b"1")?;
        }
        assert!(!complete(root, &e, &f));
        let data = br#"{"Meta":{"Duration":1},"Curves":[{"Id":"ParamAngleX","Segments":[0,1]}]}"#;
        let idle = idle_names(text(&e, "motion")).next().unwrap();
        assert_eq!(idle, "m-normal01-pose");
        atomic(&root.join(clip_path(&f, "primary", "body", &idle)), data)?;
        let face = root.join(clip_path(&f, "older", "face", text(&e, "expression")));
        atomic(&face, data)?;
        assert!(!complete(root, &e, &f));
        let body = root.join(clip_path(&f, "primary", "body", text(&e, "motion")));
        atomic(&body, b"{}")?;
        assert!(!complete(root, &e, &f));
        atomic(&body, data)?;
        assert!(complete(root, &e, &f));
        let mut marker = json!({"v":2,"cue":f.cue,"motion":e["motion"],"expression":e["expression"],
            "motionRel":clip_path(&f,"primary","body",text(&e,"motion")),
            "exprRel":clip_path(&f,"older","face",text(&e,"expression"))});
        atomic(&f.ready, &serde_json::to_vec(&marker)?)?;
        assert!(complete(root, &e, &f));
        marker["motionRel"] = json!("../elsewhere");
        atomic(&f.ready, &serde_json::to_vec(&marker)?)?;
        assert!(!complete(root, &e, &f));
        atomic(&f.ready, b"1")?;
        atomic(&face, b"broken")?;
        assert!(!complete(root, &e, &f));
        Ok(())
    }

    #[test]
    #[ignore = "repairs a disposable public cache with group 7441-7461, may download missing bundles"]
    fn repair_motion_fixture() -> Result<()> {
        let dir = PathBuf::from(
            std::env::var_os("ALLEGRO_REPAIR_FIXTURE").context("missing test directory")?,
        );
        let lib = Library::load(&dir.join("data-cache"), "", "resume")?;
        let missing = || {
            (7441..=7461)
                .filter(|id| !cached(&lib, lib.entry(*id).unwrap()))
                .collect::<Vec<_>>()
        };
        let before = missing();
        println!("missing before: {before:?}");
        let mut failures = vec![];
        for id in 7441..=7461 {
            let e = lib.entry(id)?;
            match prepare(&lib, e, "") {
                Ok(p) => {
                    if !p["motionWarning"].is_null()
                        || !p["motionUrl"].is_string()
                        || !p["expressionUrl"].is_string()
                    {
                        failures.push(format!("{id}: {:?}", p["motionWarning"]));
                    }
                }
                Err(err) => failures.push(format!("{id}: {err:#}")),
            }
        }
        println!("missing after: {:?}", missing());
        ensure!(failures.is_empty(), "{failures:?}");
        assert!(missing().is_empty());
        Ok(())
    }
}
