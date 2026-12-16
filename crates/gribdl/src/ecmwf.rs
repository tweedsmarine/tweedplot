//! ECMWF open data (CC BY 4.0): IFS HRES and its wave model at 0.1° and 0.25°,
//! plus AIFS at 0.25°, from data.ecmwf.int (or its AWS mirror when that fails).
//!
//! Each forecast step is one global file with a JSON-lines `.index` beside it
//! giving every field's byte offset and length:
//!
//! ```text
//! https://data.ecmwf.int/forecasts/20261017/00z/ifs/0p25/oper/20261017000000-24h-oper-fc.grib2
//! https://data.ecmwf.int/forecasts/20261017/00z/ifs/0p25/oper/20261017000000-24h-oper-fc.index
//!   {"param": "10u", "levtype": "sfc", "step": "24", "_offset": 123, "_length": 609069, ...}
//! ```
//!
//! Only the wanted fields are fetched (HTTP range requests); they are global
//! and CCSDS-packed, so each is decoded, cut to the area and written again
//! with simple packing. Several steps download at once (`RACENAV_ECMWF_WORKERS`, default 4),
//! and within a step the fields not already cached are fetched in parallel.
//!
//! The 0.1° global fields are cached one field per file (keyed by the field's byte range,
//! not the request), so any request for a run that has been fetched before, whatever its
//! area and parameters, is cut from the cache. The TweedsMarine data server fills the cache
//! as soon as each run is published ([`warm`]).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use std::time::SystemTime;

use crate::{client, Error, Model, Progress, Request, Result, Run};

const DEFAULT_SOURCES: [&str; 2] = ["https://data.ecmwf.int/forecasts", "https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com"];

/// Where to download from: ECMWF, then its AWS mirror (`RACENAV_ECMWF_URL` replaces both, for
/// testing; `RACENAV_ECMWF_PREFER=aws` tries the AWS mirror first, as the data server does).
fn sources() -> Vec<String> {
    match std::env::var("RACENAV_ECMWF_URL") {
        Ok(u) if !u.is_empty() => vec![u.trim_end_matches('/').to_string()],
        _ => {
            let mut v: Vec<String> = DEFAULT_SOURCES.iter().map(|s| s.to_string()).collect();
            if std::env::var("RACENAV_ECMWF_PREFER").is_ok_and(|p| p.eq_ignore_ascii_case("aws")) {
                v.reverse();
            }
            v
        }
    }
}
const WORKERS_DEFAULT: usize = 4;
/// Fields fetched at once within one step.
const FIELD_FETCHES: usize = 4;

/// Steps downloaded at once: `RACENAV_ECMWF_WORKERS` (1–16), else 4.
fn workers() -> usize {
    std::env::var("RACENAV_ECMWF_WORKERS").ok().and_then(|v| v.trim().parse::<usize>().ok()).map_or(WORKERS_DEFAULT, |n| n.clamp(1, 16))
}
const GLOBAL_CACHE_LIMIT_DEFAULT: u64 = 5 * 1024 * 1024 * 1024;

/// The 0.1° global-field cache's size limit: `RACENAV_ECMWF_CACHE_GB` (the TweedsMarine data
/// server sets a larger one), else 5 GB.
fn global_cache_limit() -> u64 {
    std::env::var("RACENAV_ECMWF_CACHE_GB")
        .ok()
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|g| *g > 0.0)
        .map_or(GLOBAL_CACHE_LIMIT_DEFAULT, |g| (g * 1024.0 * 1024.0 * 1024.0) as u64)
}

/// Where the 0.1° global fields are kept for re-use: `RACENAV_ECMWF_CACHE` (the TweedsMarine
/// data server shares one folder between all its downloads, so each run's global fields are
/// fetched once however many areas are asked for), else beside the downloads.
fn global_cache_dir(dir: &Path) -> PathBuf {
    std::env::var_os("RACENAV_ECMWF_CACHE").map(PathBuf::from).unwrap_or_else(|| dir.join(".ecmwf-cache"))
}
/// The cache a download uses: the 0.1° models always (beside the downloads unless
/// `RACENAV_ECMWF_CACHE` is set); the 0.25° models (IFS, AIFS, waves) only when
/// `RACENAV_ECMWF_CACHE` is set, as on the TweedsMarine data server, which serves them to
/// everyone cut to their area.
fn cache_for(model: Model, dir: &Path) -> Option<PathBuf> {
    if matches!(model, Model::EcmwfIfs0p1 | Model::EcmwfWave0p1) {
        return Some(global_cache_dir(dir));
    }
    std::env::var_os("RACENAV_ECMWF_CACHE").filter(|v| !v.is_empty()).map(PathBuf::from)
}

static CACHE_LOCK: Mutex<()> = Mutex::new(());
static CACHE_TEMP_ID: AtomicU64 = AtomicU64::new(0);

/// ECMWF short names for a racenav parameter id, in order of preference
/// (the first that the step's index lists is taken; e.g. gust names vary).
fn short_names(model: Model, param: &str) -> Vec<Vec<&'static str>> {
    match (model, param) {
        (Model::EcmwfWave0p25 | Model::EcmwfWave0p1, "waves") => vec![vec!["swh"]],
        (Model::EcmwfWave0p25 | Model::EcmwfWave0p1, "period") => vec![vec!["pp1d"], vec!["mwd"]],
        (Model::EcmwfWave0p25 | Model::EcmwfWave0p1, _) => vec![],
        (_, "wind") => vec![vec!["10u"], vec!["10v"]],
        (_, "mslp") => vec![vec!["msl"]],
        (_, "temp") => vec![vec!["2t"]],
        (Model::EcmwfIfs0p1, "current") => vec![vec!["sve"], vec!["svn"]],
        // total precipitation, accumulated from the start of the run: turned into a rate on loading (grib crate)
        (Model::EcmwfIfs0p25 | Model::EcmwfIfs0p1 | Model::EcmwfAifs0p25, "rain") => vec![vec!["tp"]],
        (Model::EcmwfIfs0p25 | Model::EcmwfIfs0p1, "gust") => vec![vec!["10fg", "i10fg", "fg10"]],
        _ => vec![],
    }
}

fn dir(model: Model, run: &Run) -> String {
    let (m, resolution, stream) = match model {
        Model::EcmwfAifs0p25 => ("aifs-single", "0p25", "oper"),
        Model::EcmwfWave0p25 => ("ifs", "0p25", "wave"),
        Model::EcmwfWave0p1 => ("ifs", "0p1", "wave"),
        Model::EcmwfIfs0p1 => ("ifs", "0p1", "oper"),
        _ => ("ifs", "0p25", "oper"),
    };
    format!("{}/{}z/{m}/{resolution}/{stream}", run.date, run.hh)
}

fn file_stem(model: Model, run: &Run, step: u32) -> String {
    let stream = dir(model, run).rsplit('/').next().unwrap_or("oper").to_string();
    let level = if matches!(model, Model::EcmwfIfs0p1 | Model::EcmwfWave0p1) { "-sfc" } else { "" };
    format!("{}{}0000-{step}h-{stream}-fc{level}", run.date, run.hh)
}

/// Longest forecast of a cycle: the 06Z and 18Z IFS runs are short.
pub fn cycle_hours(model: Model, hh: &str) -> u32 {
    match model {
        Model::EcmwfAifs0p25 => 360,
        _ if hh == "06" || hh == "18" => 144,
        _ => 360,
    }
}

/// URL of a step's index (`ext` "index") or data ("grib2") at source `k`.
pub fn url(model: Model, run: &Run, step: u32, ext: &str, k: usize) -> String {
    let src = sources();
    format!("{}/{}/{}.{ext}", src[k % src.len()], dir(model, run), file_stem(model, run, step))
}

/// The newest run whose last wanted step is published.
pub fn latest_run(model: Model, last_hour: u32, now: i64) -> Result<Run> {
    let c = client()?;
    let newest = now - now.rem_euclid(6 * 3600);
    let mut last_err = None;
    for k in 0..8 {
        let run = Run::at(newest - k * 6 * 3600);
        if last_hour > cycle_hours(model, &run.hh) {
            continue;
        }
        for s in 0..sources().len() {
            match c.head(url(model, &run, last_hour, "index", s)).send() {
                Ok(r) if r.status().is_success() => return Ok(run),
                // not there (yet): the other source may have it (the mirror can lag, or lack a resolution)
                Ok(_) => continue,
                Err(e) => last_err = Some(e.to_string()),
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err(match last_err {
        Some(e) => Error::Http(format!("ECMWF open data: {e}")),
        None => Error::NoRun(format!("no complete {} run found in the last two days", model.info().name)),
    })
}

/// Byte ranges (offset, length) of the wanted fields in one step, one per field, in file order.
fn field_ranges(index: &str, wanted: &[Vec<&str>]) -> Vec<(u64, u64)> {
    let lines: Vec<serde_json::Value> = index.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let mut picks: Vec<(u64, u64)> = Vec::new();
    for alts in wanted {
        let hit = alts.iter().find_map(|name| lines.iter().find(|v| v["param"].as_str() == Some(name) && v["levtype"].as_str().is_none_or(|l| l == "sfc")));
        if let Some(v) = hit {
            let (Some(o), Some(n)) = (v["_offset"].as_u64(), v["_length"].as_u64()) else { continue };
            picks.push((o, n));
        }
    }
    picks.sort_unstable();
    picks.dedup();
    picks
}

/// Neighbouring ranges joined, so they come down in one request.
fn merge(picks: &[(u64, u64)]) -> Vec<(u64, u64)> {
    let mut merged: Vec<(u64, u64)> = Vec::new();
    for &(o, n) in picks {
        match merged.last_mut() {
            Some(m) if m.0 + m.1 == o => m.1 += n,
            _ => merged.push((o, n)),
        }
    }
    merged
}

/// Byte ranges (offset, length) of the wanted fields in one step, merged where adjacent.
#[cfg(test)]
fn ranges(index: &str, wanted: &[Vec<&str>]) -> Result<Vec<(u64, u64)>> {
    Ok(merge(&field_ranges(index, wanted)))
}

/// Fetch byte ranges of one file, a few at once; results in the same order.
fn get_ranges(c: &reqwest::blocking::Client, url: &str, rs: &[(u64, u64)], cancel: &AtomicBool) -> Result<Vec<Vec<u8>>> {
    if rs.len() <= 1 {
        return rs.iter().map(|&r| get_exact(c, url, r, cancel)).collect();
    }
    let next = AtomicUsize::new(0);
    let out: Mutex<Vec<Option<Result<Vec<u8>>>>> = Mutex::new((0..rs.len()).map(|_| None).collect());
    let failed = AtomicBool::new(false);
    std::thread::scope(|sc| {
        for _ in 0..FIELD_FETCHES.min(rs.len()) {
            sc.spawn(|| loop {
                if failed.load(Ordering::Relaxed) {
                    return;
                }
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= rs.len() {
                    return;
                }
                let r = get_exact(c, url, rs[i], cancel);
                if r.is_err() {
                    failed.store(true, Ordering::Relaxed);
                }
                out.lock().unwrap_or_else(|e| e.into_inner())[i] = Some(r);
            });
        }
    });
    let out = out.into_inner().unwrap_or_else(|e| e.into_inner());
    let mut v = Vec::with_capacity(rs.len());
    let mut first_err = None;
    for r in out {
        match r {
            Some(Ok(b)) => v.push(b),
            Some(Err(e)) => {
                first_err.get_or_insert(e);
            }
            None => {}
        }
    }
    match first_err {
        Some(e) => Err(e),
        None if v.len() == rs.len() => Ok(v),
        None => Err(Error::Http("a field was not fetched".into())),
    }
}

/// One byte range, trimmed if the server ignored the range and sent the whole file.
fn get_exact(c: &reqwest::blocking::Client, url: &str, r: (u64, u64), cancel: &AtomicBool) -> Result<Vec<u8>> {
    let data = get(c, url, Some(r), cancel)?;
    if data.len() as u64 > r.1 && data.len() as u64 >= r.0 + r.1 {
        return Ok(data[r.0 as usize..(r.0 + r.1) as usize].to_vec());
    }
    if (data.len() as u64) < r.1 {
        return Err(Error::Http(format!("short read: {} of {} bytes", data.len(), r.1)));
    }
    Ok(data)
}

/// The wanted fields of one step, each as its own GRIB message: from the cache where there,
/// the rest fetched (neighbours joined, a few at once) and cached field by field.
/// Returns the fields, the bytes fetched, and which came from the cache.
fn step_fields(
    c: &reqwest::blocking::Client,
    data_url: &str,
    picks: &[(u64, u64)],
    cache_dir: Option<&Path>,
    cancel: &AtomicBool,
) -> Result<(Vec<Vec<u8>>, u64, Vec<bool>)> {
    let mut have: Vec<Option<Vec<u8>>> = Vec::with_capacity(picks.len());
    for &r in picks {
        have.push(match cache_dir {
            Some(dir) => read_cached_range(&cache_path(dir, data_url, r), r.1)?,
            None => None,
        });
    }
    let from_cache: Vec<bool> = have.iter().map(Option::is_some).collect();
    let missing: Vec<(u64, u64)> = picks.iter().zip(&have).filter(|(_, h)| h.is_none()).map(|(r, _)| *r).collect();
    let mut got = 0u64;
    if !missing.is_empty() {
        let groups = merge(&missing);
        let blobs = get_ranges(c, data_url, &groups, cancel)?;
        for (g, blob) in groups.iter().zip(blobs) {
            got += blob.len() as u64;
            // split the group back into its fields
            for (k, &r) in picks.iter().enumerate() {
                if have[k].is_none() && r.0 >= g.0 && r.0 + r.1 <= g.0 + g.1 {
                    let a = (r.0 - g.0) as usize;
                    let piece = blob[a..a + r.1 as usize].to_vec();
                    if let Some(dir) = cache_dir {
                        cache_range(dir, &cache_path(dir, data_url, r), &piece)?;
                    }
                    have[k] = Some(piece);
                }
            }
        }
    }
    let fields = have.into_iter().map(|h| h.unwrap_or_default()).collect();
    Ok((fields, got, from_cache))
}

fn get(c: &reqwest::blocking::Client, url: &str, range: Option<(u64, u64)>, cancel: &AtomicBool) -> Result<Vec<u8>> {
    let mut wait = 2;
    for attempt in 0..4 {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let mut rq = c.get(url);
        if let Some((o, n)) = range {
            rq = rq.header("Range", format!("bytes={}-{}", o, o + n - 1));
        }
        match rq.send() {
            Ok(r) if r.status().is_success() => return r.bytes().map(|b| b.to_vec()).map_err(|e| Error::Http(crate::chain(&e))),
            Ok(r) if r.status().as_u16() == 404 => return Err(Error::Http(format!("not published yet ({url})"))),
            Ok(r) if attempt == 3 => return Err(Error::Http(format!("ECMWF answered HTTP {}", r.status().as_u16()))),
            Err(e) if attempt == 3 => return Err(Error::Http(crate::chain(&e))),
            _ => {}
        }
        std::thread::sleep(Duration::from_secs(wait));
        wait *= 3;
    }
    unreachable!()
}

/// The cache file for a byte range of a data file: keyed by the file's path from the date on
/// (so ECMWF and its AWS mirror share entries) and the range.
fn cache_path(cache_dir: &Path, url: &str, range: (u64, u64)) -> PathBuf {
    let path = url.split_once("://").map(|(_, rest)| rest.split_once('/').map_or(rest, |(_, path)| path)).unwrap_or(url);
    let path = path.strip_prefix("forecasts/").unwrap_or(path);
    let mut hash = 0xcbf29ce484222325u64;
    for byte in path.bytes().chain(range.0.to_le_bytes()).chain(range.1.to_le_bytes()) {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    cache_dir.join(format!("{hash:016x}.grb2"))
}

fn read_cached_range(path: &Path, expected_len: u64) -> Result<Option<Vec<u8>>> {
    let _guard = CACHE_LOCK.lock().map_err(|_| Error::Bad("ECMWF cache lock poisoned".into()))?;
    match std::fs::read(path) {
        Ok(data) if data.len() as u64 == expected_len => Ok(Some(data)),
        Ok(_) => {
            std::fs::remove_file(path)?;
            Ok(None)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Bytes in the cache folder, counted once and then kept up to date (re-counted when it fills).
static CACHE_USED: Mutex<Option<(PathBuf, u64)>> = Mutex::new(None);

fn cache_scan(cache_dir: &Path) -> Result<Vec<(SystemTime, u64, PathBuf)>> {
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(cache_dir)? {
        let entry = entry?;
        if entry.path().extension().is_some_and(|ext| ext == "grb2") {
            let metadata = entry.metadata()?;
            entries.push((metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH), metadata.len(), entry.path()));
        }
    }
    Ok(entries)
}

fn cache_range(cache_dir: &Path, path: &Path, data: &[u8]) -> Result<()> {
    let limit = global_cache_limit();
    let len = data.len() as u64;
    if len > limit {
        return Ok(());
    }
    let _guard = CACHE_LOCK.lock().map_err(|_| Error::Bad("ECMWF cache lock poisoned".into()))?;
    std::fs::create_dir_all(cache_dir)?;
    if path.exists() {
        return Ok(());
    }
    let mut used_slot = CACHE_USED.lock().unwrap_or_else(|e| e.into_inner());
    let mut used = match used_slot.as_ref() {
        Some((d, u)) if d == cache_dir => *u,
        _ => cache_scan(cache_dir)?.iter().map(|e| e.1).sum(),
    };
    if used.saturating_add(len) > limit {
        // full: count again and drop the oldest files until this one fits
        let mut entries = cache_scan(cache_dir)?;
        used = entries.iter().map(|e| e.1).sum();
        entries.sort_by_key(|entry| entry.0);
        for (_, old_len, old) in entries {
            if used.saturating_add(len) <= limit {
                break;
            }
            std::fs::remove_file(old)?;
            used = used.saturating_sub(old_len);
        }
    }

    let temp = cache_dir.join(format!(".{}.{}.part", std::process::id(), CACHE_TEMP_ID.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&temp, data)?;
    std::fs::rename(temp, path)?;
    *used_slot = Some((cache_dir.to_path_buf(), used.saturating_add(len)));
    Ok(())
}

fn remove_cached_range(path: &Path) -> Result<()> {
    let _guard = CACHE_LOCK.lock().map_err(|_| Error::Bad("ECMWF cache lock poisoned".into()))?;
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// One step: fetch the wanted fields, cut them to the area, re-encode.
fn step(
    c: &reqwest::blocking::Client,
    req: &Request,
    run: &Run,
    f: u32,
    source: &AtomicUsize,
    process: u8,
    cancel: &AtomicBool,
    cache_dir: Option<&Path>,
) -> Result<(Vec<u8>, u64, bool)> {
    let wanted: Vec<Vec<&str>> = req.params.iter().flat_map(|p| short_names(req.model, p)).collect();
    let mut last = None;
    let n_src = sources().len();
    for _ in 0..n_src {
        let s = source.load(Ordering::Relaxed);
        let attempt = (|| -> Result<(Vec<u8>, u64, bool)> {
            let index = String::from_utf8_lossy(&get(c, &url(req.model, run, f, "index", s), None, cancel)?).to_string();
            let picks = field_ranges(&index, &wanted);
            if picks.is_empty() {
                return Err(Error::Bad(format!("step {f} h has none of the fields asked for")));
            }
            let mut out = Vec::new();
            let currents_requested = req.model == Model::EcmwfIfs0p1 && req.params.iter().any(|p| p == "current");
            let mut decoded_current_u = false;
            let mut decoded_current_v = false;
            let data_url = url(req.model, run, f, "grib2", s);
            let (blobs, mut got, from_cache) = step_fields(c, &data_url, &picks, cache_dir, cancel)?;
            for ((r, mut data), cached) in picks.iter().zip(blobs).zip(from_cache) {
                let (mut fields, mut skipped) = grib::GribFile::decode_fields(&data);
                if fields.is_empty() && cached {
                    // a damaged cache file: fetch the field again
                    if let Some(dir) = cache_dir {
                        let path = cache_path(dir, &data_url, *r);
                        remove_cached_range(&path)?;
                        data = get_exact(c, &data_url, *r, cancel)?;
                        (fields, skipped) = grib::GribFile::decode_fields(&data);
                        if !fields.is_empty() {
                            cache_range(dir, &path, &data)?;
                        }
                        got += data.len() as u64;
                    }
                }
                if fields.is_empty() {
                    return Err(Error::Bad(format!("step {f} h: nothing decoded ({})", skipped.first().cloned().unwrap_or_default())));
                }
                decoded_current_u |= fields.iter().any(|field| field.param == grib::Param::CurrentU);
                decoded_current_v |= fields.iter().any(|field| field.param == grib::Param::CurrentV);
                for fld in &fields {
                    // IFS total precipitation (tp, 0/1/52 or the ECMWF local 0/1/193, metres): written as 0/1/8 in kg m-2 = mm, as AIFS has
                    // it, since the file keeps only template 4.0 (the grib crate turns it into a rain rate)
                    let tp;
                    let fld = if fld.centre == 98 && matches!(fld.param, grib::Param::Other(0, 1, 52) | grib::Param::Other(0, 1, 193)) {
                        tp = grib::Field {
                            number: 8,
                            param: grib::Param::Other(0, 1, 8),
                            values: fld.values.iter().map(|v| v * 1000.0).collect(),
                            ..fld.clone()
                        };
                        &tp
                    } else {
                        fld
                    };
                    if let Some(cut) = grib::write::crop(fld, req.area) {
                        out.extend(grib::write::encode(&cut, process));
                    }
                }
            }
            Ok((out, got, currents_requested && !(decoded_current_u && decoded_current_v)))
        })();
        match attempt {
            Ok((bytes, total, missing_currents)) => return Ok((bytes, total, missing_currents)),
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            Err(e @ Error::Http(_)) => {
                // try the other source for this and later steps (it answers when one is busy,
                // and a mirror may lag behind or lack a resolution)
                let _ = source.compare_exchange(s, (s + 1) % n_src, Ordering::Relaxed, Ordering::Relaxed);
                last = Some(e);
            }
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| Error::Http("no source answered".into())))
}

/// The process code written into each field so the file reads back as this model.
pub fn process(model: Model) -> u8 {
    match model {
        Model::EcmwfAifs0p25 => grib::write::PROCESS_ECMWF_AIFS,
        Model::EcmwfWave0p25 => grib::write::PROCESS_ECMWF_WAM,
        _ => grib::write::PROCESS_ECMWF_IFS,
    }
}

fn current_warning(missing_steps: usize, first_missing_hour: Option<u32>) -> Option<String> {
    if missing_steps == 0 {
        return None;
    }
    let first = first_missing_hour.map_or(String::new(), |hour| format!(", starting at step {hour} h"));
    Some(format!(
        "Warning: could not decode both requested surface current fields (sve/svn) at {missing_steps} forecast step(s){first}. Other selected fields were downloaded; Current may not plot at those times."
    ))
}

/// What [`warm`] did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Warmed {
    /// Forecast steps whose fields are now all in the cache.
    pub steps: usize,
    /// Fields already in the cache.
    pub had: usize,
    /// Fields fetched now.
    pub fetched: usize,
    /// Bytes fetched now.
    pub bytes: u64,
}

/// Fill the global-field cache (`RACENAV_ECMWF_CACHE`) with a run's fields, so later
/// requests for any area are cut from it in seconds. Fetches only what isn't cached yet;
/// nothing is decoded. `params` are TweedPlot parameter ids (`wind`, `gust`, `mslp`, `rain`,
/// `temp`, `current`; `waves`, `period` for the wave model). Steps past the run's length or not
/// published are skipped; it stops at the first step that fails otherwise.
pub fn warm(model: Model, run: &Run, params: &[&str], hours: &[u32], progress: Progress, cancel: &AtomicBool) -> Result<Warmed> {
    if !model.is_ecmwf() {
        return Err(Error::Bad("only the ECMWF models are cached".into()));
    }
    let Some(cache_dir) = std::env::var_os("RACENAV_ECMWF_CACHE").map(PathBuf::from) else {
        return Err(Error::Bad("RACENAV_ECMWF_CACHE is not set".into()));
    };
    let wanted: Vec<Vec<&str>> = params.iter().flat_map(|p| short_names(model, p)).collect();
    if wanted.is_empty() {
        return Err(Error::Bad("none of the parameters belongs to this model".into()));
    }
    let max = cycle_hours(model, &run.hh);
    let hours: Vec<u32> = hours.iter().copied().filter(|&h| h <= max).collect();
    let c = client()?;
    let n_src = sources().len();
    let source = AtomicUsize::new(0);
    let next = AtomicUsize::new(0);
    let done = AtomicUsize::new(0);
    let had = AtomicUsize::new(0);
    let fetched = AtomicUsize::new(0);
    let bytes = AtomicU64::new(0);
    let first_err: Mutex<Option<Error>> = Mutex::new(None);
    let stop = AtomicBool::new(false);
    progress(0, hours.len(), 0);
    std::thread::scope(|sc| {
        for _ in 0..workers().min(hours.len()) {
            sc.spawn(|| loop {
                if cancel.load(Ordering::Relaxed) || stop.load(Ordering::Relaxed) {
                    return;
                }
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= hours.len() {
                    return;
                }
                let f = hours[i];
                let mut result = Err(Error::Http("no source answered".into()));
                for _ in 0..n_src {
                    let s = source.load(Ordering::Relaxed);
                    let attempt = (|| -> Result<(usize, usize, u64)> {
                        let index = String::from_utf8_lossy(&get(&c, &url(model, run, f, "index", s), None, cancel)?).to_string();
                        let picks = field_ranges(&index, &wanted);
                        let (_, got, from_cache) = step_fields(&c, &url(model, run, f, "grib2", s), &picks, Some(&cache_dir), cancel)?;
                        let hit = from_cache.iter().filter(|&&x| x).count();
                        Ok((hit, picks.len() - hit, got))
                    })();
                    match attempt {
                        Err(e @ Error::Http(_)) => {
                            let _ = source.compare_exchange(s, (s + 1) % n_src, Ordering::Relaxed, Ordering::Relaxed);
                            result = Err(e);
                        }
                        other => {
                            result = other;
                            break;
                        }
                    }
                }
                match result {
                    Ok((h, n, b)) => {
                        had.fetch_add(h, Ordering::Relaxed);
                        fetched.fetch_add(n, Ordering::Relaxed);
                        let total = bytes.fetch_add(b, Ordering::Relaxed) + b;
                        let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                        progress(d, hours.len(), total);
                    }
                    Err(e) => {
                        stop.store(true, Ordering::Relaxed);
                        first_err.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert(e);
                    }
                }
            });
        }
    });
    if cancel.load(Ordering::Relaxed) {
        return Err(Error::Cancelled);
    }
    let w = Warmed { steps: done.into_inner(), had: had.into_inner(), fetched: fetched.into_inner(), bytes: bytes.into_inner() };
    match first_err.into_inner().unwrap_or_else(|p| p.into_inner()) {
        Some(e) if w.steps == 0 => Err(e),
        _ => Ok(w),
    }
}

pub fn download(req: &Request, run: &Run, dir: &Path, progress: Progress, cancel: &AtomicBool) -> Result<(PathBuf, Option<String>)> {
    let max = cycle_hours(req.model, &run.hh);
    let hours: Vec<u32> = req.model.hours(req.hours, req.every).into_iter().filter(|&h| h <= max).collect();
    if hours.is_empty() {
        return Err(Error::Bad("no forecast times".into()));
    }
    std::fs::create_dir_all(dir)?;
    let path = dir.join(crate::file_name(req, run, *hours.last().unwrap()));
    let c = client()?;
    let process = process(req.model);
    let cache_dir = cache_for(req.model, dir);
    let source = AtomicUsize::new(0);
    let next = AtomicUsize::new(0);
    let done = AtomicUsize::new(0);
    let bytes = AtomicU64::new(0);
    let results: Mutex<Vec<Option<Result<(Vec<u8>, bool)>>>> = Mutex::new((0..hours.len()).map(|_| None).collect());
    let stop = AtomicBool::new(false);
    progress(0, hours.len(), 0);
    std::thread::scope(|sc| {
        for _ in 0..workers().min(hours.len()) {
            sc.spawn(|| loop {
                if cancel.load(Ordering::Relaxed) || stop.load(Ordering::Relaxed) {
                    return;
                }
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= hours.len() {
                    return;
                }
                let r = step(&c, req, run, hours[i], &source, process, cancel, cache_dir.as_deref());
                match &r {
                    Ok((_, got, _)) => {
                        let b = bytes.fetch_add(*got, Ordering::Relaxed) + got;
                        let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                        progress(d, hours.len(), b);
                    }
                    Err(_) => stop.store(true, Ordering::Relaxed),
                }
                results.lock().unwrap_or_else(|e| e.into_inner())[i] = Some(r.map(|x| (x.0, x.2)));
            });
        }
    });
    if cancel.load(Ordering::Relaxed) {
        return Err(Error::Cancelled);
    }
    let results = results.into_inner().unwrap();
    // keep the steps up to the first failure (a run can be cut short on the server)
    let mut out = Vec::new();
    let mut kept = 0;
    let mut missing_current_steps = 0;
    let mut first_missing_current_hour = None;
    for r in results {
        match r {
            Some(Ok((b, incomplete_currents))) => {
                out.extend(b);
                if incomplete_currents {
                    missing_current_steps += 1;
                    first_missing_current_hour.get_or_insert(hours[kept]);
                }
                kept += 1;
            }
            Some(Err(e)) if kept == 0 => return Err(e),
            _ => break,
        }
    }
    let path = if kept < hours.len() { dir.join(crate::file_name(req, run, hours[kept - 1])) } else { path };
    let part = path.with_extension("grb2.part");
    std::fs::write(&part, &out)?;
    std::fs::rename(&part, &path)?;
    Ok((path, current_warning(missing_current_steps, first_missing_current_hour)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tests that read or set the RACENAV_ECMWF_* variables take turns.
    static ENV: Mutex<()> = Mutex::new(());

    #[test]
    fn urls_and_streams() {
        let _env = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let run = Run { date: "20261017".into(), hh: "00".into(), t: 0 };
        assert_eq!(
            url(Model::EcmwfIfs0p25, &run, 24, "index", 0),
            "https://data.ecmwf.int/forecasts/20261017/00z/ifs/0p25/oper/20261017000000-24h-oper-fc.index"
        );
        assert_eq!(
            url(Model::EcmwfWave0p25, &run, 0, "grib2", 1),
            "https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com/20261017/00z/ifs/0p25/wave/20261017000000-0h-wave-fc.grib2"
        );
        let r18 = Run { date: "20261017".into(), hh: "18".into(), t: 0 };
        assert_eq!(
            url(Model::EcmwfIfs0p25, &r18, 6, "grib2", 0),
            "https://data.ecmwf.int/forecasts/20261017/18z/ifs/0p25/oper/20261017180000-6h-oper-fc.grib2"
        );
        assert_eq!(
            url(Model::EcmwfWave0p25, &r18, 6, "grib2", 0),
            "https://data.ecmwf.int/forecasts/20261017/18z/ifs/0p25/wave/20261017180000-6h-wave-fc.grib2"
        );
        assert_eq!(
            url(Model::EcmwfAifs0p25, &r18, 6, "grib2", 0),
            "https://data.ecmwf.int/forecasts/20261017/18z/aifs-single/0p25/oper/20261017180000-6h-oper-fc.grib2"
        );
        assert_eq!(
            url(Model::EcmwfIfs0p1, &run, 24, "index", 0),
            "https://data.ecmwf.int/forecasts/20261017/00z/ifs/0p1/oper/20261017000000-24h-oper-fc-sfc.index"
        );
        assert_eq!(
            url(Model::EcmwfWave0p1, &run, 24, "grib2", 0),
            "https://data.ecmwf.int/forecasts/20261017/00z/ifs/0p1/wave/20261017000000-24h-wave-fc-sfc.grib2"
        );
        assert_eq!(
            url(Model::EcmwfIfs0p1, &r18, 6, "grib2", 0),
            "https://data.ecmwf.int/forecasts/20261017/18z/ifs/0p1/oper/20261017180000-6h-oper-fc-sfc.grib2"
        );
        assert_eq!(cycle_hours(Model::EcmwfIfs0p25, "18"), 144);
    }

    #[test]
    fn index_ranges_pick_and_merge() {
        let idx = r#"{"domain": "g", "date": "20261017", "time": "0000", "type": "fc", "stream": "oper", "step": "24", "levtype": "sfc", "param": "msl", "_offset": 0, "_length": 500}
{"domain": "g", "type": "fc", "step": "24", "levtype": "pl", "levelist": "1000", "param": "u", "_offset": 500, "_length": 700}
{"domain": "g", "type": "fc", "step": "24", "levtype": "sfc", "param": "10u", "_offset": 1200, "_length": 600}
{"domain": "g", "type": "fc", "step": "24", "levtype": "sfc", "param": "10v", "_offset": 1800, "_length": 600}
{"domain": "g", "type": "fc", "step": "24", "levtype": "sfc", "param": "10fg", "_offset": 9000, "_length": 300}
{"domain": "g", "type": "fc", "step": "24", "levtype": "sfc", "param": "sve", "_offset": 10000, "_length": 200}
{"domain": "g", "type": "fc", "step": "24", "levtype": "sfc", "param": "svn", "_offset": 10200, "_length": 200}"#;
        let r = ranges(idx, &short_names(Model::EcmwfIfs0p25, "wind")).unwrap();
        assert_eq!(r, vec![(1200, 1200)]);
        let mut w = short_names(Model::EcmwfIfs0p25, "wind");
        w.extend(short_names(Model::EcmwfIfs0p25, "mslp"));
        w.extend(short_names(Model::EcmwfIfs0p25, "gust"));
        assert_eq!(ranges(idx, &w).unwrap(), vec![(0, 500), (1200, 1200), (9000, 300)]);
        // AIFS has no gust option; a missing field is simply left out
        assert!(short_names(Model::EcmwfAifs0p25, "gust").is_empty());
        assert_eq!(short_names(Model::EcmwfIfs0p1, "gust"), vec![vec!["10fg", "i10fg", "fg10"]]);
        assert_eq!(short_names(Model::EcmwfIfs0p1, "current"), vec![vec!["sve"], vec!["svn"]]);
        assert!(short_names(Model::EcmwfIfs0p25, "current").is_empty());
        let mut available_params = short_names(Model::EcmwfIfs0p1, "wind");
        available_params.extend(short_names(Model::EcmwfIfs0p1, "current"));
        let missing_north_current = idx.replace(", \"param\": \"svn\"", ", \"param\": \"unknown\"");
        assert_eq!(ranges(&missing_north_current, &available_params).unwrap(), vec![(1200, 1200), (10000, 200)]);
        assert_eq!(grib::Param::from_codes(10, 1, 2, 1), grib::Param::CurrentU);
        assert_eq!(grib::Param::from_codes(10, 1, 3, 1), grib::Param::CurrentV);
        assert_eq!(short_names(Model::EcmwfWave0p1, "waves"), vec![vec!["swh"]]);
        assert_eq!(ranges(idx, &short_names(Model::EcmwfIfs0p1, "current")).unwrap(), vec![(10000, 400)]);
    }

    #[test]
    fn incomplete_currents_warn_without_blocking_download() {
        assert!(current_warning(0, None).is_none());
        let note = current_warning(1, Some(0)).unwrap();
        assert!(note.contains("could not decode both requested surface current fields (sve/svn)"));
        assert!(note.contains("Other selected fields were downloaded"));
    }

    #[test]
    fn cache_keys_are_shared_between_ecmwf_and_its_mirror() {
        let root = Path::new("/tmp/x");
        let a = cache_path(root, "https://data.ecmwf.int/forecasts/20261023/00z/ifs/0p1/oper/20261023000000-24h-oper-fc-sfc.grib2", (5, 9));
        let b =
            cache_path(root, "https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com/20261023/00z/ifs/0p1/oper/20261023000000-24h-oper-fc-sfc.grib2", (5, 9));
        assert_eq!(a, b);
    }

    /// A mock ECMWF: each step's index lists six fields (10u, 10v, msl, 2t, tp, 10fg) packed one
    /// after another in its data file; ranges are honoured and every data request is counted.
    fn mock_ecmwf(steps: &[u32]) -> (String, std::sync::Arc<AtomicUsize>, std::sync::Arc<AtomicU64>) {
        use std::io::{BufRead, BufReader, Write};
        let params = [(2u8, 2u8, "10u"), (2, 3, "10v"), (3, 1, "msl"), (0, 0, "2t"), (1, 52, "tp"), (2, 22, "10fg")];
        let mut files: Vec<(String, Vec<u8>)> = Vec::new();
        for &f in steps {
            let mut data = Vec::new();
            let mut index = String::new();
            for (k, (cat, num, name)) in params.iter().enumerate() {
                let field = grib::Field {
                    param: grib::Param::Other(0, *cat, *num),
                    discipline: 0,
                    category: *cat,
                    number: *num,
                    surface_type: 1,
                    surface_value: 0.0,
                    centre: 98,
                    ref_time: 1_797_000_000,
                    valid_time: 1_797_000_000 + i64::from(f) * 3600,
                    member: None,
                    grid: grib::Grid::regular(13, 13, -45.0, 170.0, 0.5, 0.5),
                    values: vec![k as f32 + f as f32 / 100.0; 169],
                    local: None,
                };
                let bytes = grib::write::encode(&field, 0);
                index.push_str(&format!(
                    "{{\"param\": \"{name}\", \"levtype\": \"sfc\", \"step\": \"{f}\", \"_offset\": {}, \"_length\": {}}}\n",
                    data.len(),
                    bytes.len()
                ));
                data.extend(bytes);
            }
            files.push((format!("-{f}h-oper-fc-sfc.index"), index.into_bytes()));
            files.push((format!("-{f}h-oper-fc-sfc.grib2"), data));
        }
        let requests = std::sync::Arc::new(AtomicUsize::new(0));
        let sent = std::sync::Arc::new(AtomicU64::new(0));
        let (rq, sn) = (requests.clone(), sent.clone());
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let files = files.clone();
                let (rq, sn) = (rq.clone(), sn.clone());
                std::thread::spawn(move || {
                    let mut r = BufReader::new(s.try_clone().unwrap());
                    let mut line = String::new();
                    r.read_line(&mut line).unwrap();
                    let mut range = None;
                    loop {
                        let mut h = String::new();
                        if r.read_line(&mut h).unwrap() <= 2 {
                            break;
                        }
                        if let Some(v) = h.to_ascii_lowercase().strip_prefix("range: bytes=") {
                            let (a, b) = v.trim().split_once('-').unwrap();
                            range = Some((a.parse::<usize>().unwrap(), b.parse::<usize>().unwrap()));
                        }
                    }
                    let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
                    let mut s = s;
                    match files.iter().find(|(k, _)| path.ends_with(k.as_str())) {
                        Some((k, body)) => {
                            let body = match range {
                                Some((a, b)) => &body[a..=b],
                                None => &body[..],
                            };
                            if k.ends_with(".grib2") {
                                rq.fetch_add(1, Ordering::Relaxed);
                                sn.fetch_add(body.len() as u64, Ordering::Relaxed);
                            }
                            let status = if range.is_some() { "206 Partial Content" } else { "200 OK" };
                            let _ = write!(s, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                            let _ = s.write_all(body);
                        }
                        None => {
                            let _ = write!(s, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        }
                    }
                });
            }
        });
        (format!("http://{addr}"), requests, sent)
    }

    #[test]
    fn fields_are_cached_one_by_one_and_warm_fills_the_cache() {
        let _env = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let steps = [0u32, 3, 6];
        let (base, requests, sent) = mock_ecmwf(&steps);
        let root = std::env::temp_dir().join(format!("racenav-ecmwf-warm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::env::set_var("RACENAV_ECMWF_URL", &base);
        std::env::set_var("RACENAV_ECMWF_CACHE", root.join("cache"));
        let run = Run::at(1_797_000_000);
        let cancel = AtomicBool::new(false);
        let req = |params: &[&str]| Request {
            model: Model::EcmwfIfs0p1,
            area: [171.0, -44.0, 174.0, -41.0],
            params: params.iter().map(|p| p.to_string()).collect(),
            hours: 6,
            every: 3,
            depth: 0.0,
        };

        // wind only: two fields a step, fetched together (they're neighbours)
        let (p1, _) = download(&req(&["wind"]), &run, &root.join("a"), &|_, _, _| {}, &cancel).unwrap();
        assert!(std::fs::metadata(&p1).unwrap().len() > 0);
        assert_eq!(requests.load(Ordering::Relaxed), 3, "one request a step");
        // wind and pressure: wind comes from the cache now; only msl is fetched
        let before = sent.load(Ordering::Relaxed);
        download(&req(&["wind", "mslp"]), &run, &root.join("b"), &|_, _, _| {}, &cancel).unwrap();
        assert_eq!(requests.load(Ordering::Relaxed), 6, "only the new field, once a step");
        let one_field = (sent.load(Ordering::Relaxed) - before) / 3;
        assert!(one_field > 0);

        // warm the rest; then a download of everything fetches nothing
        let got = std::sync::Mutex::new(Vec::new());
        let w =
            warm(Model::EcmwfIfs0p1, &run, &["wind", "gust", "mslp", "rain", "temp"], &steps, &|d, n, _| got.lock().unwrap().push((d, n)), &cancel).unwrap();
        assert_eq!(w.steps, 3);
        assert_eq!(w.had, 9, "wind and msl were cached already");
        assert_eq!(w.fetched, 9, "2t, tp and 10fg in three steps");
        assert_eq!(got.lock().unwrap().last(), Some(&(3, 3)));
        let n = requests.load(Ordering::Relaxed);
        let total = std::sync::Mutex::new(0u64);
        let (all, _) =
            download(&req(&["wind", "gust", "mslp", "rain", "temp"]), &run, &root.join("c"), &|_, _, b| *total.lock().unwrap() = b, &cancel).unwrap();
        assert_eq!(requests.load(Ordering::Relaxed), n, "everything came from the cache");
        assert_eq!(*total.lock().unwrap(), 0);
        let f = grib::GribFile::open(&all).unwrap();
        assert!(!f.fields.is_empty());
        // warming again fetches nothing
        let again = warm(Model::EcmwfIfs0p1, &run, &["wind", "gust", "mslp", "rain", "temp"], &steps, &|_, _, _| {}, &cancel).unwrap();
        assert_eq!((again.fetched, again.had), (0, 18));

        std::env::remove_var("RACENAV_ECMWF_URL");
        std::env::remove_var("RACENAV_ECMWF_CACHE");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn global_range_cache_round_trips() {
        let root = std::env::temp_dir().join(format!("racenav-ecmwf-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let path = cache_path(&root, "https://data.ecmwf.int/forecasts/20261023/00z/ifs/0p1/oper/20261023000000-24h-oper-fc-sfc.grib2", (123, 4));
        assert_ne!(path, cache_path(&root, "https://data.ecmwf.int/forecasts/20261023/00z/ifs/0p1/oper/20261023000000-24h-oper-fc-sfc.grib2", (124, 4),));
        assert_eq!(read_cached_range(&path, 4).unwrap(), None);
        cache_range(&root, &path, b"data").unwrap();
        assert_eq!(read_cached_range(&path, 4).unwrap(), Some(b"data".to_vec()));
        assert_eq!(read_cached_range(&path, 5).unwrap(), None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
