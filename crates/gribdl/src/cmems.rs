//! Copernicus Marine Service data, read straight from its cloud store.
//!
//! Copernicus Marine publishes every dataset as "ARCO" Zarr stores (Analysis
//! Ready, Cloud Optimised) on CloudFerro's object storage, open to anonymous
//! reading over HTTPS. The official Python toolbox reads exactly these; here
//! they are read in Rust, so no Python and no toolbox:
//!
//! 1. The STAC catalogue gives each product's datasets and, for each dataset
//!    version, where its stores are:
//!    `https://s3.waw3-1.cloudferro.com/mdl-metadata/metadata/{PRODUCT}/product.stac.json`,
//!    then `{dataset}_{version}/dataset.stac.json` (assets `timeChunked`, `geoChunked`).
//!    The newest released version is used (two versions are published side by
//!    side for a few weeks when a product is updated).
//! 2. A store's consolidated metadata (`.zmetadata`, JSON) gives each array's
//!    shape, chunking, type, compression and fill value.
//! 3. Chunks are fetched by index (`thetao/2633.49.0.2`) and decompressed
//!    (Blosc with LZ4, see `blosc`). A chunk that is all land or empty is not
//!    stored, and the server answers 403 for it.
//!
//! Two stores hold the same data chunked two ways: `timeChunked` (one time,
//! a big area per chunk: good for many places at a few times) and `geoChunked`
//! (many times, a small area per chunk). Each request takes whichever needs
//! fewer bytes.
//!
//! Datasets are global and regular, so an area across 180° is read as one
//! window whose columns wrap round: the grid runs on past 180° with no seam.
//!
//! Data: E.U. Copernicus Marine Service Information; free and open
//! (Copernicus Marine Service licence), with that credit.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use grib::netcdf::cf_time;
use grib::{Field, Grid, Param};
use serde_json::Value;

use crate::ocean::{name, stride_for, width, write};
use crate::{client, Error, Model, Progress, Request, Result};

pub const STAC_ROOT: &str = "https://s3.waw3-1.cloudferro.com/mdl-metadata/metadata";

/// Copernicus Marine's global physics model (Mercator 1/12°) and biogeochemistry
/// model (1/4°), and its gap-free ocean colour (4 km).
pub const PHY: &str = "GLOBAL_ANALYSISFORECAST_PHY_001_024";
pub const BGC: &str = "GLOBAL_ANALYSISFORECAST_BGC_001_028";
pub const OC: &str = "OCEANCOLOUR_GLO_BGC_L4_NRT_009_102";
/// Copernicus-GlobColour L3 (daily, not gap-filled), which has Sentinel-3 OLCI at 300 m.
pub const OC_L3: &str = "OCEANCOLOUR_GLO_BGC_L3_NRT_009_101";

fn bad(why: impl Into<String>) -> Error {
    Error::Bad(why.into())
}

// ---------------------------------------------------------------- catalogue

/// Where a dataset's stores are.
#[derive(Debug, Clone, PartialEq)]
pub struct Stores {
    /// The dataset id with its version, e.g. "cmems_mod_glo_phy-cur_anfc_0.083deg_PT6H-i_202406".
    pub id: String,
    pub time: String,
    pub geo: Option<String>,
}

/// The versions of `dataset` listed in a product's STAC collection, newest first:
/// links "{dataset}_{version}/dataset.stac.json".
pub fn versions(product_json: &Value, dataset: &str) -> Vec<String> {
    let mut v: Vec<String> = product_json["links"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|l| l["rel"] == "item")
        .filter_map(|l| l["href"].as_str())
        .filter_map(|h| h.strip_suffix("/dataset.stac.json"))
        .filter(|h| h.strip_prefix(dataset).and_then(|r| r.strip_prefix('_')).is_some_and(|ver| !ver.is_empty() && ver.bytes().all(|b| b.is_ascii_digit())))
        .map(str::to_string)
        .collect();
    v.sort();
    v.reverse();
    v
}

fn iso_time(v: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(v.as_str()?).ok().map(|d| d.timestamp())
}

/// A dataset version is in service: released, not in preparation, not retired.
pub fn in_service(item: &Value, now: i64) -> bool {
    let p = &item["properties"];
    if p["admp_in_preparation"].as_bool() == Some(true) {
        return false;
    }
    if iso_time(&p["admp_released_date"]).is_some_and(|t| t > now) {
        return false;
    }
    !iso_time(&p["admp_retired_date"]).is_some_and(|t| t <= now)
}

pub fn stores_of(item: &Value, id: &str) -> Result<Stores> {
    let href = |k: &str| item["assets"][k]["href"].as_str().map(str::to_string);
    Ok(Stores { id: id.to_string(), time: href("timeChunked").ok_or_else(|| bad(format!("{id}: no time-chunked store")))?, geo: href("geoChunked") })
}

fn get_json(c: &reqwest::blocking::Client, url: &str, cancel: &AtomicBool) -> Result<Value> {
    let b = get(c, url, cancel)?.ok_or_else(|| Error::Http(format!("Copernicus Marine: not found ({url})")))?;
    serde_json::from_slice(&b).map_err(|e| bad(format!("Copernicus Marine: {e} ({url})")))
}

/// The stores of the newest version of a dataset that is in service.
pub fn resolve(c: &reqwest::blocking::Client, product: &str, dataset: &str, now: i64, cancel: &AtomicBool) -> Result<Stores> {
    let prod = get_json(c, &format!("{STAC_ROOT}/{product}/product.stac.json"), cancel)?;
    let vs = versions(&prod, dataset);
    for id in &vs {
        let item = get_json(c, &format!("{STAC_ROOT}/{product}/{id}/dataset.stac.json"), cancel)?;
        if in_service(&item, now) {
            return stores_of(&item, id);
        }
    }
    Err(bad(format!("Copernicus Marine: no dataset {dataset} in service in {product}")))
}

// ---------------------------------------------------------------- HTTP

/// The shared chunk cache (`RACENAV_CMEMS_CACHE`, the TweedsMarine data server only): chunks
/// fetched for one request serve every later one that touches them. The stores are rewritten
/// as each day's analysis and forecast come in, so chunks count as fresh for 3 hours and the
/// catalogue and metadata for 1; older ones are used only when Copernicus can't be reached.
fn chunk_cache() -> Option<crate::diskcache::Cache> {
    crate::diskcache::Cache::from_env("RACENAV_CMEMS_CACHE", 20.0)
}

/// GET with retries: `None` when the object isn't there (403 or 404: the
/// store keeps no chunk where all is land or empty, and lists nothing). Through the shared
/// chunk cache when there is one (an absent chunk is kept as a single `N` byte).
fn get(c: &reqwest::blocking::Client, url: &str, cancel: &AtomicBool) -> Result<Option<Vec<u8>>> {
    let Some(cache) = chunk_cache() else {
        return get_direct(c, url, cancel);
    };
    let meta = url.ends_with(".json") || url.ends_with(".zmetadata");
    let fresh = Duration::from_secs(if meta { 3600 } else { 3 * 3600 });
    let b = cache.through(url, Some(fresh), Duration::from_secs(3 * 86_400), || {
        get_direct(c, url, cancel).map(|v| match v {
            Some(mut b) => {
                b.insert(0, b'D');
                b
            }
            None => vec![b'N'],
        })
    })?;
    Ok(match b.split_first() {
        Some((b'D', rest)) => Some(rest.to_vec()),
        _ => None,
    })
}

fn get_direct(c: &reqwest::blocking::Client, url: &str, cancel: &AtomicBool) -> Result<Option<Vec<u8>>> {
    let mut wait = 1;
    for attempt in 0..5 {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        match c.get(url).send() {
            Ok(r) if r.status().is_success() => return r.bytes().map(|b| Some(b.to_vec())).map_err(|e| Error::Http(crate::chain(&e))),
            Ok(r) if matches!(r.status().as_u16(), 403 | 404) => return Ok(None),
            Ok(r) if attempt == 4 => return Err(Error::Http(format!("Copernicus Marine answered HTTP {}", r.status().as_u16()))),
            Err(e) if attempt == 4 => return Err(Error::Http(format!("Copernicus Marine: {e}"))),
            _ => {}
        }
        std::thread::sleep(Duration::from_secs(wait));
        wait *= 2;
    }
    unreachable!()
}

// ---------------------------------------------------------------- Zarr

#[derive(Debug, Clone, PartialEq)]
pub struct Array {
    pub shape: Vec<usize>,
    pub chunks: Vec<usize>,
    /// "f4", "f8", "i1", "i2", "i4", "u1", "u2" (little-endian, or one byte)
    pub dtype: String,
    pub compressor: Option<String>,
    pub fill: Option<f64>,
    pub scale: f64,
    pub offset: f64,
    pub dims: Vec<String>,
    pub sep: String,
    pub units: String,
}

impl Array {
    fn item(&self) -> usize {
        self.dtype[1..].parse().unwrap_or(4)
    }
    fn chunk_len(&self) -> usize {
        self.chunks.iter().product()
    }
    pub fn chunk_bytes(&self) -> usize {
        self.chunk_len() * self.item()
    }
}

/// A store's arrays, from its consolidated metadata.
#[derive(Debug, Clone)]
pub struct Zarr {
    pub base: String,
    pub arrays: HashMap<String, Array>,
}

fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if s == "NaN" => Some(f64::NAN),
        _ => None,
    }
}

impl Zarr {
    pub fn from_metadata(base: &str, zmetadata: &Value) -> Result<Zarr> {
        let m = zmetadata["metadata"].as_object().ok_or_else(|| bad("Zarr: no consolidated metadata"))?;
        let mut arrays = HashMap::new();
        for (k, a) in m {
            let Some(name) = k.strip_suffix("/.zarray") else { continue };
            let at = m.get(&format!("{name}/.zattrs")).cloned().unwrap_or(Value::Null);
            let list = |v: &Value| v.as_array().map(|a| a.iter().filter_map(|x| x.as_u64().map(|x| x as usize)).collect::<Vec<_>>()).unwrap_or_default();
            let dtype = a["dtype"].as_str().unwrap_or("").to_string();
            if dtype.starts_with('>') {
                return Err(bad(format!("Zarr: big-endian array {name}")));
            }
            let dtype = dtype.trim_start_matches(['<', '|']).to_string();
            // _FillValue (CF) wins over the Zarr fill value: both mean "no data"
            let fill = num(&at["_FillValue"]).or_else(|| num(&a["fill_value"])).filter(|f| !f.is_nan());
            arrays.insert(
                name.to_string(),
                Array {
                    shape: list(&a["shape"]),
                    chunks: list(&a["chunks"]),
                    dtype,
                    compressor: a["compressor"]["id"].as_str().map(str::to_string),
                    fill,
                    scale: num(&at["scale_factor"]).unwrap_or(1.0),
                    offset: num(&at["add_offset"]).unwrap_or(0.0),
                    dims: at["_ARRAY_DIMENSIONS"].as_array().map(|d| d.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default(),
                    sep: a["dimension_separator"].as_str().unwrap_or(".").to_string(),
                    units: at["units"].as_str().unwrap_or("").to_string(),
                },
            );
        }
        Ok(Zarr { base: base.trim_end_matches('/').to_string(), arrays })
    }

    pub fn open(c: &reqwest::blocking::Client, base: &str, cancel: &AtomicBool) -> Result<Zarr> {
        Zarr::from_metadata(base, &get_json(c, &format!("{}/.zmetadata", base.trim_end_matches('/')), cancel)?)
    }

    pub fn array(&self, name: &str) -> Result<&Array> {
        self.arrays.get(name).ok_or_else(|| bad(format!("Copernicus Marine: no variable {name}")))
    }

    pub fn chunk_url(&self, name: &str, idx: &[usize]) -> String {
        let sep = self.arrays.get(name).map(|a| a.sep.as_str()).unwrap_or(".");
        let key: Vec<String> = idx.iter().map(|i| i.to_string()).collect();
        format!("{}/{name}/{}", self.base, key.join(sep))
    }

    /// A whole one-dimensional array (a coordinate).
    pub fn read_1d(&self, c: &reqwest::blocking::Client, name: &str, cancel: &AtomicBool) -> Result<Vec<f64>> {
        let a = self.array(name)?;
        let n = *a.shape.first().ok_or_else(|| bad(format!("Zarr: {name} has no shape")))?;
        let per = a.chunks.first().copied().unwrap_or(n).max(1);
        let mut out = Vec::with_capacity(n);
        for k in 0..n.div_ceil(per) {
            let vals = match get(c, &self.chunk_url(name, &[k]), cancel)? {
                Some(b) => decode(a, &b)?,
                None => vec![f32::NAN; per],
            };
            out.extend(vals.iter().take(n - k * per).map(|&v| v as f64));
        }
        Ok(out)
    }
}

/// Decode one chunk into values (no data = NaN, scale and offset applied).
pub fn decode(a: &Array, bytes: &[u8]) -> Result<Vec<f32>> {
    let raw = match a.compressor.as_deref() {
        None => bytes.to_vec(),
        Some("blosc") => crate::blosc::decompress(bytes)?,
        Some("zlib") | Some("gzip") => {
            use std::io::Read;
            let mut out = Vec::new();
            if a.compressor.as_deref() == Some("zlib") {
                flate2::read::ZlibDecoder::new(bytes).read_to_end(&mut out)?;
            } else {
                flate2::read::GzDecoder::new(bytes).read_to_end(&mut out)?;
            }
            out
        }
        Some(other) => return Err(bad(format!("Zarr: compressor {other} is not supported"))),
    };
    let n = a.chunk_len();
    let item = a.item();
    if raw.len() < n * item {
        return Err(bad("Zarr: a chunk is shorter than it should be"));
    }
    let b = |i: usize| &raw[i * item..(i + 1) * item];
    let get_f = |i: usize| -> f64 {
        let s = b(i);
        match a.dtype.as_str() {
            "f4" => f32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f64,
            "f8" => f64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]),
            "i1" => s[0] as i8 as f64,
            "u1" => s[0] as f64,
            "i2" => i16::from_le_bytes([s[0], s[1]]) as f64,
            "u2" => u16::from_le_bytes([s[0], s[1]]) as f64,
            "i4" => i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f64,
            "u4" => u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f64,
            _ => f64::NAN,
        }
    };
    if !matches!(a.dtype.as_str(), "f4" | "f8" | "i1" | "u1" | "i2" | "u2" | "i4" | "u4") {
        return Err(bad(format!("Zarr: type {} is not supported", a.dtype)));
    }
    Ok((0..n)
        .map(|i| {
            let v = get_f(i);
            let empty = !v.is_finite() || a.fill.is_some_and(|f| v == f || (f.abs() > 1e30 && (v - f).abs() <= f.abs() * 1e-6));
            if empty {
                f32::NAN
            } else {
                (v * a.scale + a.offset) as f32
            }
        })
        .collect())
}

// ---------------------------------------------------------------- windows

/// The columns of an area on a global, regular longitude axis: the first
/// column's index and how many, every `k`th (wrapping round past 180°).
pub fn lon_window(lons: &[f64], area: [f64; 4], k: usize) -> Result<(usize, usize, f64, f64)> {
    let n = lons.len();
    if n < 2 {
        return Err(bad("no longitudes"));
    }
    let d = (lons[n - 1] - lons[0]) / (n - 1) as f64;
    if (n as f64 * d - 360.0).abs() > 2.0 * d {
        return Err(bad("the dataset is not global in longitude"));
    }
    let wid = width(area).min(360.0 - d);
    let w = area[0];
    // the first column at or east of the west edge
    let off = ((w - lons[0]).rem_euclid(360.0) / d - 1e-6).ceil() as usize % n;
    let count = ((wid - ((lons[0] + off as f64 * d - w).rem_euclid(360.0))) / d + 1e-6).floor() as usize + 1;
    let k = k.max(1);
    let cols = count.div_ceil(k).max(1);
    let lon0 = lons[0] + off as f64 * d;
    // the west edge as asked (e.g. 175 for an area 175°E to 170°W), not wrapped differently
    let lon0 = lon0 + ((w - lon0) / 360.0).round() * 360.0;
    Ok((off, cols, lon0, d * k as f64))
}

/// The rows of an area, south to north, every `k`th: the source indices.
pub fn lat_rows(lats: &[f64], s: f64, n: f64, k: usize) -> Vec<usize> {
    let mut rows: Vec<usize> = (0..lats.len()).filter(|&j| lats[j] >= s - 1e-9 && lats[j] <= n + 1e-9).collect();
    rows.sort_by(|&a, &b| lats[a].partial_cmp(&lats[b]).unwrap_or(std::cmp::Ordering::Equal));
    rows.into_iter().step_by(k.max(1)).collect()
}

/// What to read from one variable: times (indices), a level (index, when
/// the variable has one), the rows and columns.
pub struct Window<'a> {
    pub times: &'a [usize],
    pub level: Option<usize>,
    pub rows: &'a [usize],
    /// first column, number of columns, step (columns wrap round)
    pub col0: usize,
    pub ncols: usize,
    pub k: usize,
    pub nlon: usize,
}

impl Window<'_> {
    fn col(&self, m: usize) -> usize {
        (self.col0 + m * self.k) % self.nlon
    }
}

/// The chunks a window needs: (time chunk, lat chunk, lon chunk), with
/// the level chunk fixed.
fn chunks_for(a: &Array, w: &Window) -> Vec<Vec<usize>> {
    let nd = a.shape.len();
    let (ct, cy, cx) = (a.chunks[0], a.chunks[nd - 2], a.chunks[nd - 1]);
    let mut ts: Vec<usize> = w.times.iter().map(|t| t / ct).collect();
    ts.dedup();
    let mut ys: Vec<usize> = w.rows.iter().map(|j| j / cy).collect();
    ys.sort();
    ys.dedup();
    let mut xs: Vec<usize> = (0..w.ncols).map(|m| w.col(m) / cx).collect();
    xs.sort();
    xs.dedup();
    let mut out = Vec::new();
    for &t in &ts {
        for &y in &ys {
            for &x in &xs {
                let mut idx = vec![t];
                if nd == 4 {
                    idx.push(w.level.unwrap_or(0) / a.chunks[1]);
                }
                idx.extend([y, x]);
                out.push(idx);
            }
        }
    }
    out
}

/// Bytes a window would fetch from this store (before compression).
pub fn window_cost(a: &Array, w: &Window) -> usize {
    chunks_for(a, w).len() * a.chunk_bytes()
}

/// Read a window of one variable: one grid of values (rows south to north)
/// per time asked. `got` is told the bytes of each chunk as it comes.
pub fn read_window(c: &reqwest::blocking::Client, z: &Zarr, var: &str, w: &Window, cancel: &AtomicBool, got: &mut dyn FnMut(usize)) -> Result<Vec<Vec<f32>>> {
    let a = z.array(var)?;
    let nd = a.shape.len();
    if !(nd == 3 || nd == 4) {
        return Err(bad(format!("Copernicus Marine: {var} is not a map over time")));
    }
    let (ct, cy, cx) = (a.chunks[0], a.chunks[nd - 2], a.chunks[nd - 1]);
    let cl = if nd == 4 { a.chunks[1] } else { 1 };
    let nj = w.rows.len();
    let mut out = vec![vec![f32::NAN; nj * w.ncols]; w.times.len()];
    let jobs = chunks_for(a, w);
    // a few at a time, in parallel
    for batch in jobs.chunks(6) {
        let fetched: Vec<Result<(Vec<usize>, Option<Vec<f32>>, usize)>> = std::thread::scope(|s| {
            let hs: Vec<_> = batch
                .iter()
                .map(|idx| {
                    let url = z.chunk_url(var, idx);
                    s.spawn(move || -> Result<(Vec<usize>, Option<Vec<f32>>, usize)> {
                        match get(c, &url, cancel)? {
                            Some(b) => Ok((idx.clone(), Some(decode(a, &b)?), b.len())),
                            None => Ok((idx.clone(), None, 0)),
                        }
                    })
                })
                .collect();
            hs.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(bad("a download thread failed")))).collect()
        });
        for r in fetched {
            let (idx, vals, n) = r?;
            got(n);
            let Some(vals) = vals else { continue };
            let (t_c, y_c, x_c) = (idx[0], idx[nd - 2], idx[nd - 1]);
            let lev_in = w.level.map(|l| l % cl).unwrap_or(0);
            for (ti, &t) in w.times.iter().enumerate() {
                if t / ct != t_c {
                    continue;
                }
                let tt = t % ct;
                let base = if nd == 4 { (tt * cl + lev_in) * cy * cx } else { tt * cy * cx };
                for (jj, &j) in w.rows.iter().enumerate() {
                    if j / cy != y_c {
                        continue;
                    }
                    let row = base + (j % cy) * cx;
                    for m in 0..w.ncols {
                        let i = w.col(m);
                        if i / cx != x_c {
                            continue;
                        }
                        out[ti][jj * w.ncols + m] = vals[row + i % cx];
                    }
                }
            }
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------- what is offered

/// One variable to read, and what it becomes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Var {
    pub dataset: &'static str,
    pub name: &'static str,
    pub param: Param,
    pub category: u8,
    pub number: u8,
    /// °C to K
    pub kelvin: bool,
    /// at the chosen depth (else the top level)
    pub at_depth: bool,
    /// at every depth down to `STACK_DEPTH`
    pub stack: bool,
}

const fn v(dataset: &'static str, name: &'static str, param: Param, category: u8, number: u8, kelvin: bool, at_depth: bool) -> Var {
    Var { dataset, name, param, category, number, kelvin, at_depth, stack: false }
}

const fn stack(dataset: &'static str, name: &'static str, param: Param, category: u8, number: u8, kelvin: bool) -> Var {
    Var { dataset, name, param, category, number, kelvin, at_depth: true, stack: true }
}

/// The depth stack goes down to here (m): the seasonal thermocline and below it, where
/// longlines and midwater trawls fish (31 of the model's 50 levels, 0.5 to 454 m).
pub const STACK_DEPTH: f64 = 500.0;

/// The levels of the stack: indices of the elevation axis (negative down) within `STACK_DEPTH`.
pub fn stack_levels(elev: &[f64]) -> Vec<usize> {
    let mut l: Vec<usize> = (0..elev.len()).filter(|&i| elev[i].is_finite() && elev[i].abs() <= STACK_DEPTH).collect();
    l.sort_by(|&a, &b| elev[a].abs().partial_cmp(&elev[b].abs()).unwrap_or(std::cmp::Ordering::Equal));
    l
}

pub const PHY_T: &str = "cmems_mod_glo_phy-thetao_anfc_0.083deg_PT6H-i";
pub const PHY_S: &str = "cmems_mod_glo_phy-so_anfc_0.083deg_PT6H-i";
pub const PHY_UV: &str = "cmems_mod_glo_phy-cur_anfc_0.083deg_PT6H-i";
pub const PHY_DAY: &str = "cmems_mod_glo_phy_anfc_0.083deg_P1D-m";
pub const PHY_TOTAL: &str = "cmems_mod_glo_phy_anfc_merged-uv_PT1H-i";
/// Daily mean currents: what the front lines are worked out from.
pub const PHY_UV_DAY: &str = "cmems_mod_glo_phy-cur_anfc_0.083deg_P1D-m";
pub const BGC_PFT: &str = "cmems_mod_glo_bgc-pft_anfc_0.25deg_P1D-m";
pub const BGC_BIO: &str = "cmems_mod_glo_bgc-bio_anfc_0.25deg_P1D-m";
pub const BGC_CAR: &str = "cmems_mod_glo_bgc-car_anfc_0.25deg_P1D-m";
pub const OC_CHL: &str = "cmems_obs-oc_glo_bgc-plankton_nrt_l4-gapfree-multi-4km_P1D";
/// Sentinel-3 OLCI chlorophyll at 300 m, one map a day from that day's clear passes.
pub const OC_CHL300: &str = "cmems_obs-oc_glo_bgc-plankton_nrt_l3-olci-300m_P1D";
/// Its grid spacing, roughly (the download reads the real one from the store).
pub const OC300_RES: f64 = 1.0 / 360.0;
/// The same satellites' reflectance at 300 m (the water's own colour, band by band), on the same days
/// and grid: the water clarity and the true colour picture are worked out from it.
pub const OC_RRS300: &str = "cmems_obs-oc_glo_bgc-reflectance_nrt_l3-olci-300m_P1D";

/// The variables behind a model's parameter ids.
pub fn vars_for(model: Model, params: &[String]) -> Vec<Var> {
    let has = |p: &str| params.iter().any(|x| x == p);
    let mut out = Vec::new();
    match model {
        Model::CmemsPhy => {
            if has("sst") {
                out.push(v(PHY_T, "thetao", Param::SeaTemp, 3, 0, true, false));
            }
            if has("sss") {
                out.push(v(PHY_S, "so", Param::Salinity, 4, 21, false, false));
            }
            if has("current") {
                out.push(v(PHY_UV, "uo", Param::CurrentU, 1, 2, false, false));
                out.push(v(PHY_UV, "vo", Param::CurrentV, 1, 3, false, false));
            }
            if has("total") {
                out.push(v(PHY_TOTAL, "utotal", Param::CurrentU, 1, 2, false, false));
                out.push(v(PHY_TOTAL, "vtotal", Param::CurrentV, 1, 3, false, false));
            }
            if has("mld") {
                out.push(v(PHY_DAY, "mlotst", Param::MixedLayer, 4, 193, false, false));
            }
            if has("ssh") {
                out.push(v(PHY_DAY, "zos", Param::SeaLevel, 3, 1, false, false));
            }
            // the daily file's sea-floor temperature (a 2D field: no depth axis to choose from)
            if has("bottom") {
                out.push(v(PHY_DAY, "tob", Param::SeabedTemp, 3, 194, true, false));
            }
            if has("stack") {
                out.push(stack(PHY_T, "thetao", Param::SubTemp, 3, 0, true));
                out.push(stack(PHY_S, "so", Param::SubSalinity, 4, 21, false));
                out.push(stack(PHY_UV, "uo", Param::SubCurrentU, 1, 192, false));
                out.push(stack(PHY_UV, "vo", Param::SubCurrentV, 1, 193, false));
            } else if has("depth") {
                out.push(v(PHY_T, "thetao", Param::SubTemp, 3, 0, true, true));
                out.push(v(PHY_S, "so", Param::SubSalinity, 4, 21, false, true));
                out.push(v(PHY_UV, "uo", Param::SubCurrentU, 1, 192, false, true));
                out.push(v(PHY_UV, "vo", Param::SubCurrentV, 1, 193, false, true));
            }
        }
        Model::CmemsBgc => {
            if has("chl") {
                out.push(v(BGC_PFT, "chl", Param::Chlorophyll, 4, 192, false, false));
            }
            if has("phyc") {
                out.push(v(BGC_PFT, "phyc", Param::Phytoplankton, 4, 194, false, false));
            }
            // zooplankton carbon, beside the phytoplankton in the plankton (PFT) dataset
            if has("zooc") {
                out.push(v(BGC_PFT, "zooc", Param::Zooplankton, 4, 204, false, false));
            }
            if has("nppv") {
                out.push(v(BGC_BIO, "nppv", Param::PrimaryProduction, 4, 195, false, false));
            }
            if has("o2") {
                out.push(v(BGC_BIO, "o2", Param::Oxygen, 4, 196, false, false));
            }
            if has("ph") {
                out.push(v(BGC_CAR, "ph", Param::Ph, 4, 197, false, false));
            }
        }
        Model::CmemsChl if has("chl") => out.push(v(OC_CHL, "CHL", Param::Chlorophyll, 4, 192, false, false)),
        Model::CmemsChl300 => {
            if has("chl") {
                out.push(v(OC_CHL300, "CHL", Param::Chlorophyll, 4, 192, false, false));
            }
            // the reflectance bands behind the clarity (490 and 560 nm) and the true colour (443, 560, 665)
            let (clarity, colour) = (has("clarity"), has("colour"));
            if colour {
                out.push(v(OC_RRS300, "RRS443", Param::RrsBlue, 4, 202, false, false));
            }
            if clarity {
                out.push(v(OC_RRS300, "RRS490", Param::Kd490, 4, 199, false, false));
            }
            if clarity || colour {
                out.push(v(OC_RRS300, "RRS560", Param::RrsGreen, 4, 201, false, false));
            }
            if colour {
                out.push(v(OC_RRS300, "RRS665", Param::RrsRed, 4, 200, false, false));
            }
        }
        _ => {}
    }
    out
}

pub fn product_of(dataset: &str) -> &'static str {
    if dataset.starts_with("cmems_mod_glo_bgc") {
        BGC
    } else if dataset.starts_with("cmems_obs-oc") && dataset.contains("_l3-") {
        OC_L3
    } else if dataset.starts_with("cmems_obs-oc") {
        OC
    } else {
        PHY
    }
}

fn process_of(model: Model) -> u8 {
    match model {
        Model::CmemsBgc => grib::write::PROCESS_CMEMS_BGC,
        Model::CmemsChl => grib::write::PROCESS_CMEMS_OC,
        Model::CmemsChl300 => grib::write::PROCESS_CMEMS_OC300,
        _ => grib::write::PROCESS_CMEMS_PHY,
    }
}

/// The source spacing of a model, degrees.
pub fn res_of(model: Model) -> f64 {
    match model {
        Model::CmemsBgc => 0.25,
        Model::CmemsChl => 1.0 / 24.0,
        Model::CmemsChl300 => OC300_RES,
        _ => 1.0 / 12.0,
    }
}

/// The times to take: from `from` to `to`, no closer than `every` seconds
/// (indices into `times`, in order).
pub fn pick_times(times: &[i64], from: i64, to: i64, every: i64) -> Vec<usize> {
    let mut out = Vec::new();
    let mut last = i64::MIN;
    for (i, &t) in times.iter().enumerate() {
        if t >= from && t <= to && (last == i64::MIN || t - last >= every) {
            out.push(i);
            last = t;
        }
    }
    out
}

/// The level nearest a depth (m, positive down) on an elevation axis (negative down).
pub fn nearest_level(elev: &[f64], depth: f64) -> Option<usize> {
    (0..elev.len())
        .filter(|&i| elev[i].is_finite())
        .min_by(|&a, &b| (elev[a] + depth).abs().partial_cmp(&(elev[b] + depth).abs()).unwrap_or(std::cmp::Ordering::Equal))
}

/// An opened dataset: its axes, in both chunkings.
struct Opened {
    time: Zarr,
    geo: Option<Zarr>,
    times: Vec<i64>,
    lats: Vec<f64>,
    lons: Vec<f64>,
    elev: Vec<f64>,
}

fn open(c: &reqwest::blocking::Client, dataset: &str, now: i64, cancel: &AtomicBool) -> Result<Opened> {
    let st = resolve(c, product_of(dataset), dataset, now, cancel)?;
    let time = Zarr::open(c, &st.time, cancel)?;
    let geo = match &st.geo {
        Some(g) => Zarr::open(c, g, cancel).ok(),
        None => None,
    };
    let units = time.array("time")?.units.clone();
    let times = time
        .read_1d(c, "time", cancel)?
        .into_iter()
        .map(|t| cf_time(t, &units).ok_or_else(|| bad(format!("time units “{units}”"))))
        .collect::<Result<Vec<_>>>()?;
    let lats = time.read_1d(c, "latitude", cancel)?;
    let lons = time.read_1d(c, "longitude", cancel)?;
    let elev = if time.arrays.contains_key("elevation") { time.read_1d(c, "elevation", cancel)? } else { Vec::new() };
    Ok(Opened { time, geo, times, lats, lons, elev })
}

/// The times wanted from a dataset for a request.
fn times_for(model: Model, req: &Request, times: &[i64], now: i64) -> Vec<usize> {
    let day = 86_400;
    match model {
        // observations: the latest days
        Model::CmemsChl | Model::CmemsChl300 => {
            let days = (req.hours / 24).clamp(1, if model == Model::CmemsChl300 { 10 } else { 14 }) as usize;
            let n = times.len();
            (n.saturating_sub(days)..n).collect()
        }
        // models: from the latest time at or before now (the analysis) to the length asked
        _ => {
            let start = times.iter().copied().filter(|&t| t <= now).max().unwrap_or(now);
            let step = if times.len() > 1 { times[1] - times[0] } else { day };
            let every = if step >= day { day } else { (req.every.max(1) as i64 * 3600).max(step) };
            // daily means are stamped at the start or middle of their day
            let from = if step >= day { start - day / 2 } else { start };
            pick_times(times, from, now + req.hours as i64 * 3600, every)
        }
    }
}

/// Download a Copernicus Marine request into `dir`; returns the file written.
pub fn download(req: &Request, now: i64, dir: &Path, progress: Progress, cancel: &AtomicBool) -> Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let c = client()?;
    let vars = vars_for(req.model, &req.params);
    let want_fronts = req.model == Model::CmemsPhy && req.params.iter().any(|p| p == "fronts");
    let want_eddies = req.model == Model::CmemsPhy && req.params.iter().any(|p| p == "eddies");
    if vars.is_empty() && !want_fronts && !want_eddies {
        return Err(bad("choose at least one parameter"));
    }
    let mut datasets: Vec<&str> = vars.iter().map(|v| v.dataset).collect();
    datasets.dedup();
    datasets.sort();
    datasets.dedup();
    let mut total = vars.len() + if want_fronts { 3 } else { 0 } + if want_eddies { 2 } else { 0 };
    let mut bytes = 0u64;
    progress(0, total, 0);
    let mut fields: Vec<Field> = Vec::new();
    let mut done = 0;
    let mut first_day: Option<i64> = None; // the oldest day a composite was built from
    for ds in datasets {
        let o = open(&c, ds, now, cancel)?;
        let tix = times_for(req.model, req, &o.times, now);
        if tix.is_empty() {
            continue;
        }
        let ds_vars: Vec<&Var> = vars.iter().filter(|v| v.dataset == ds).collect();
        let res = (o.lons[o.lons.len() - 1] - o.lons[0]) / (o.lons.len() - 1) as f64;
        // the depth stack has its own budget, so the surface fields keep their resolution beside it
        let nlev = stack_levels(&o.elev).len().max(1);
        let n_stack = vars.iter().filter(|v| v.stack).count();
        let n_flat = vars.len() - n_stack;
        let k_flat = stride_for(req.area, res, tix.len() * n_flat.max(1));
        let k_stack = stride_for(req.area, res, tix.len() * n_stack.max(1) * nlev);
        let window = |k: usize| -> Result<(Vec<usize>, usize, usize, Grid)> {
            let rows = lat_rows(&o.lats, req.area[1].min(req.area[3]), req.area[1].max(req.area[3]), k);
            if rows.len() < 2 {
                return Err(bad("the area is too small for this dataset's grid"));
            }
            let (col0, ncols, lon0, dlon) = lon_window(&o.lons, req.area, k)?;
            let dlat = (o.lats[rows[1]] - o.lats[rows[0]]).abs();
            let grid = Grid::regular(ncols, rows.len(), o.lats[rows[0]], lon0, dlat, dlon);
            Ok((rows, col0, ncols, grid))
        };
        let flat_win = window(k_flat)?;
        let stack_win = window(k_stack)?;
        let surface = nearest_level(&o.elev, 0.0);
        let mut bands: HashMap<&str, Vec<Vec<f32>>> = HashMap::new(); // the reflectance, band by band
        let deep = nearest_level(&o.elev, if req.depth > 0.0 { req.depth } else { 50.0 });
        let jobs: Vec<(&Var, Option<usize>)> = ds_vars
            .iter()
            .flat_map(|var| {
                let levels: Vec<Option<usize>> = if o.elev.is_empty() {
                    vec![None]
                } else if var.stack {
                    stack_levels(&o.elev).into_iter().map(Some).collect()
                } else if var.at_depth {
                    vec![deep]
                } else {
                    vec![surface]
                };
                levels.into_iter().map(move |l| (*var, l))
            })
            .collect();
        total += jobs.len() - ds_vars.len();
        for (var, level) in jobs {
            let (k, (rows, col0, ncols, grid)) = if var.stack { (k_stack, &stack_win) } else { (k_flat, &flat_win) };
            let (col0, ncols, grid) = (*col0, *ncols, *grid);
            let w = Window { times: &tix, level, rows, col0, ncols, k, nlon: o.lons.len() };
            // the cheaper chunking
            let a_t = o.time.array(var.name)?;
            let z = match &o.geo {
                Some(g) if g.array(var.name).is_ok_and(|a_g| a_g.dims == a_t.dims && window_cost(a_g, &w) < window_cost(a_t, &w)) => g,
                _ => &o.time,
            };
            let grids = read_window(&c, z, var.name, &w, cancel, &mut |n| {
                bytes += n as u64;
                progress(done, total, bytes);
            })?;
            let depth = level.and_then(|l| o.elev.get(l)).map(|e| e.abs()).unwrap_or(0.0);
            if var.dataset == OC_RRS300 {
                // put together once all its bands are in (below)
                bands.insert(var.name, grids);
                done += 1;
                progress(done, total, bytes);
                continue;
            }
            if req.model == Model::CmemsChl300 {
                // one picture: each cell's newest clear reading, and how old it is
                let days: Vec<i64> = tix.iter().map(|&i| o.times[i]).collect();
                if let Some((chl, age, newest)) = newest_clear(&grids, &days) {
                    fields.push(composite_field(Param::Chlorophyll, 192, grid, newest, chl));
                    fields.push(composite_field(grib::CHL_AGE, 198, grid, newest, age));
                    first_day = first_day.into_iter().chain(days.first().copied()).min();
                }
                done += 1;
                progress(done, total, bytes);
                continue;
            }
            for (gi, &ti) in tix.iter().enumerate() {
                let mut values = grids[gi].clone();
                if values.iter().all(|x| x.is_nan()) {
                    continue;
                }
                if var.kelvin {
                    values.iter_mut().for_each(|x| *x += 273.15);
                }
                fields.push(Field {
                    param: var.param,
                    discipline: 10,
                    category: var.category,
                    number: var.number,
                    surface_type: if var.at_depth { 160 } else { 1 },
                    surface_value: if var.at_depth { (depth * 10.0).round() / 10.0 } else { 0.0 },
                    centre: grib::write::CENTRE_LOCAL,
                    ref_time: o.times[tix[0]],
                    valid_time: o.times[ti],
                    member: None,
                    grid,
                    values,
                    local: None,
                });
            }
            done += 1;
            progress(done, total, bytes);
        }
        if !bands.is_empty() {
            let days: Vec<i64> = tix.iter().map(|&i| o.times[i]).collect();
            if let Some((out, newest)) = colour_composite(&bands, &days) {
                fields.extend(out.into_iter().map(|(param, number, values)| composite_field(param, number, flat_win.3, newest, values)));
                first_day = first_day.into_iter().chain(days.first().copied()).min();
            }
        }
    }
    if want_fronts {
        let got = front_fields(&c, req, now, cancel, &mut |n, step| {
            bytes += n as u64;
            done += step;
            progress(done, total, bytes);
        })?;
        fields.extend(got);
    }
    if want_eddies {
        let got = eddy_fields(&c, req, now, cancel, &mut |n, step| {
            bytes += n as u64;
            done += step;
            progress(done, total, bytes);
        })?;
        fields.extend(got);
    }
    if fields.is_empty() {
        return Err(bad("no sea values in the area (all land?)"));
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(Error::Cancelled);
    }
    fields.sort_by_key(|f| (f.param, f.valid_time));
    let first = fields.iter().map(|f| f.valid_time).min().unwrap_or(now);
    // a forecast model's run is its analysis (the newest time at or before now), so the file is
    // named and labelled by it; the days before it (front lines, eddy history) get negative
    // forecast hours. The satellite products keep their first day.
    let r = match req.model {
        Model::CmemsPhy | Model::CmemsBgc => fields.iter().map(|f| f.valid_time).filter(|&t| t <= now).max().unwrap_or(first),
        _ => first,
    };
    for f in fields.iter_mut() {
        f.ref_time = r;
    }
    let last = fields.iter().map(|f| f.valid_time).max().unwrap_or(r);
    let when = chrono::DateTime::from_timestamp(r, 0).unwrap_or_default();
    let day = |t: i64| chrono::DateTime::from_timestamp(t, 0).unwrap_or_default().format("%Y%m%d").to_string();
    let (prefix, span) = match req.model {
        // chlorophyll in it, or only the clarity and colour
        Model::CmemsChl300 => {
            (if req.params.iter().any(|p| p == "chl") { "CMEMS_CHL300" } else { "CMEMS_OC300" }, format!("{}-{}", day(first_day.unwrap_or(r)), day(last)))
        }
        Model::CmemsChl => {
            ("CMEMS_CHL", format!("{}-{}", when.format("%Y%m%d"), chrono::DateTime::from_timestamp(last, 0).unwrap_or_default().format("%Y%m%d")))
        }
        Model::CmemsBgc => ("CMEMS_BGC", format!("{}_f000-f{:03}", when.format("%Y%m%d_%Hz"), (last - r) / 3600)),
        _ => ("CMEMS_PHY", format!("{}_f000-f{:03}", when.format("%Y%m%d_%Hz"), (last - r) / 3600)),
    };
    let path = dir.join(name(prefix, &span, req.area));
    write(&fields, process_of(req.model), &path)?;
    Ok(path)
}

/// The shared cache of worked-out front-line blocks (data server only; `RACENAV_FRONTS_CACHE`).
fn fronts_cache() -> Option<crate::diskcache::Cache> {
    crate::diskcache::Cache::from_env("RACENAV_FRONTS_CACHE", 2.0)
}

/// An area with the front lines' margin round it (water comes in from outside); latitude kept to
/// the model's, the whole world when the margin would wrap.
fn fronts_padded(area: [f64; 4]) -> [f64; 4] {
    let (s, n) = (area[1].min(area[3]), area[1].max(area[3]));
    let pad = crate::fronts::PAD_DEG;
    let pad_lon = pad / ((s + n) / 2.0).to_radians().cos().max(0.2);
    if width(area) + 2.0 * pad_lon >= 359.0 {
        [-180.0, (s - pad).max(-80.0), 180.0, (n + pad).min(89.0)]
    } else {
        [area[0] - pad_lon, (s - pad).max(-80.0), area[0] + width(area) + pad_lon, (n + pad).min(89.0)]
    }
}

/// The daily surface currents over `area` for the times `tix`, every `k`th point.
fn read_flow(
    c: &reqwest::blocking::Client,
    o: &Opened,
    area: [f64; 4],
    tix: &[usize],
    k: usize,
    cancel: &AtomicBool,
    got: &mut dyn FnMut(usize),
) -> Result<crate::fronts::Flow> {
    let rows = lat_rows(&o.lats, area[1], area[3], k);
    if rows.len() < 3 {
        return Err(bad("the area is too small for the currents' grid"));
    }
    let (col0, ncols, lon0, dlon) = lon_window(&o.lons, area, k)?;
    let dlat = (o.lats[rows[1]] - o.lats[rows[0]]).abs();
    let level = nearest_level(&o.elev, 0.0);
    let w = Window { times: tix, level, rows: &rows, col0, ncols, k, nlon: o.lons.len() };
    let mut read = |var: &str| -> Result<Vec<Vec<f32>>> {
        let a_t = o.time.array(var)?;
        let z = match &o.geo {
            Some(g) if g.array(var).is_ok_and(|a_g| a_g.dims == a_t.dims && window_cost(a_g, &w) < window_cost(a_t, &w)) => g,
            _ => &o.time,
        };
        read_window(c, z, var, &w, cancel, got)
    };
    let u = read("uo")?;
    let v = read("vo")?;
    Ok(crate::fronts::Flow { lon0, lat0: o.lats[rows[0]], dlon, dlat, ni: ncols, nj: rows.len(), times: tix.iter().map(|&i| o.times[i]).collect(), u, v })
}

/// The front lines (backward FTLE, `fronts`) for `fronts::PAST_DAYS` days before the analysis,
/// the analysis day and each forecast day asked, following the water back `fronts::days_of` days
/// (`fronts_days:N`, else five). On the data server (`RACENAV_FRONTS_CACHE` set) they are cut
/// from shared fixed blocks ([`front_fields_blocks`]); otherwise worked out here: the daily
/// currents over the area and a margin, then each day's lines on a grid twice as fine as the
/// model's. `got(bytes, steps done)`: three steps (east current, north current, the working).
fn front_fields(c: &reqwest::blocking::Client, req: &Request, now: i64, cancel: &AtomicBool, got: &mut dyn FnMut(usize, usize)) -> Result<Vec<Field>> {
    let o = open(c, PHY_UV_DAY, now, cancel)?;
    let day = 86_400;
    let span = crate::fronts::days_of(&req.params);
    let start = o.times.iter().copied().filter(|&t| t <= now).max().unwrap_or(now);
    let from = start - crate::fronts::PAST_DAYS * day - day / 2;
    let out_days: Vec<i64> = o.times.iter().copied().filter(|&t| t >= from && t <= now + req.hours as i64 * 3600).collect();
    if out_days.is_empty() {
        return Err(bad("Copernicus Marine: no daily currents for the front lines"));
    }
    if let Some(cache) = fronts_cache() {
        return front_fields_blocks(c, &o, req, &out_days, span, &cache, cancel, got);
    }
    let (first, last) = (out_days[0], out_days[out_days.len() - 1]);
    let back = (span * day as f64) as i64;
    let tix: Vec<usize> = (0..o.times.len()).filter(|&i| o.times[i] >= first - back - day && o.times[i] <= last).collect();
    let area = fronts_padded(req.area);
    let res = (o.lons[o.lons.len() - 1] - o.lons[0]) / (o.lons.len() - 1) as f64;
    let k = stride_for(area, res, tix.len() * 2);
    let flow = read_flow(c, &o, area, &tix, k, cancel, &mut |b| got(b, 0))?;
    got(0, 2);
    // the lines on a grid twice as fine as the model's, kept to about 200 000 points a day
    let (s, n) = (req.area[1].min(req.area[3]), req.area[1].max(req.area[3]));
    let wid = width(req.area);
    let ht = n - s;
    let sp = (res * k as f64 / 2.0).max((wid * ht / 200_000.0).sqrt());
    let out = crate::fronts::Out { lon0: req.area[0], lat0: s, dlon: sp, dlat: sp, ni: (wid / sp).floor() as usize + 1, nj: (ht / sp).floor() as usize + 1 };
    let grid = Grid::regular(out.ni, out.nj, out.lat0, out.lon0, out.dlat, out.dlon);
    let mut fields = Vec::new();
    for &t in &out_days {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let values = crate::fronts::ftle(&flow, &out, t, span);
        if values.iter().all(|x| x.is_nan()) {
            continue;
        }
        fields.push(ftle_field(grid, first, t, values));
    }
    got(0, 1);
    Ok(fields)
}

fn ftle_field(grid: Grid, first: i64, t: i64, values: Vec<f32>) -> Field {
    Field {
        param: Param::Ftle,
        discipline: 10,
        category: 4,
        number: 205,
        surface_type: 1,
        surface_value: 0.0,
        centre: grib::write::CENTRE_LOCAL,
        ref_time: first,
        valid_time: t,
        member: None,
        grid,
        values,
        local: None,
    }
}

/// How a request's front lines are cut from the fixed blocks: fine-grid spacing `bs` (half the
/// model's), `k` fine points to an output point (the strongest kept, so thin lines survive), the
/// first fine column and row, and the output grid.
#[derive(Debug, Clone, Copy)]
struct BlockCut {
    bs: f64,
    nb: i64,
    k: i64,
    gi0: i64,
    gj0: i64,
    out: crate::fronts::Out,
}

fn block_cut(area: [f64; 4], res: f64) -> BlockCut {
    let bs = res / 2.0;
    let nb = (crate::fronts::BLOCK_DEG / bs).round() as i64;
    let (s, n) = (area[1].min(area[3]).max(-80.0), area[1].max(area[3]).min(89.0));
    let wid = width(area);
    let ht = (n - s).max(bs);
    let want = bs.max((wid * ht / 200_000.0).sqrt());
    let k = ((want / bs) - 1e-9).ceil().max(1.0) as i64;
    let sp = k as f64 * bs;
    let gi0 = ((area[0] + 180.0) / bs + 1e-9).floor() as i64;
    let gj0 = ((s + 80.0) / bs + 1e-9).floor() as i64;
    let half = (k - 1) as f64 * bs / 2.0;
    // west edge as asked (east of it may run on past 180°)
    let lon0 = -180.0 + gi0 as f64 * bs + half;
    let out = crate::fronts::Out {
        lon0,
        lat0: -80.0 + gj0 as f64 * bs + half,
        dlon: sp,
        dlat: sp,
        ni: (wid / sp).floor() as usize + 1,
        nj: (ht / sp).floor() as usize + 1,
    };
    BlockCut { bs, nb, k, gi0, gj0, out }
}

impl BlockCut {
    /// The blocks (column 0..36 from 180°W, row from 80°S) the cut reads.
    fn blocks(&self) -> Vec<(i64, i64)> {
        let per_lon = (360.0 / crate::fronts::BLOCK_DEG).round() as i64;
        let (i_end, j_end) = (self.gi0 + self.out.ni as i64 * self.k, self.gj0 + self.out.nj as i64 * self.k);
        let mut v = Vec::new();
        for by in self.gj0.div_euclid(self.nb)..=(j_end - 1).div_euclid(self.nb) {
            for bxu in self.gi0.div_euclid(self.nb)..=(i_end - 1).div_euclid(self.nb) {
                let b = (bxu.rem_euclid(per_lon), by);
                if !v.contains(&b) {
                    v.push(b);
                }
            }
        }
        v
    }

    /// One day's output from that day's blocks.
    fn assemble(&self, block: &dyn Fn(i64, i64) -> Option<std::rc::Rc<Vec<f32>>>) -> Vec<f32> {
        let per_lon = (360.0 / crate::fronts::BLOCK_DEG).round() as i64;
        let (ni, nj, nb) = (self.out.ni, self.out.nj, self.nb);
        let mut res = vec![f32::NAN; ni * nj];
        for q in 0..nj as i64 {
            for p in 0..ni as i64 {
                let mut best = f32::NAN;
                for b in 0..self.k {
                    let gj = self.gj0 + q * self.k + b;
                    if gj < 0 {
                        continue;
                    }
                    for a in 0..self.k {
                        let gi = self.gi0 + p * self.k + a;
                        let Some(vals) = block(gi.div_euclid(nb).rem_euclid(per_lon), gj.div_euclid(nb)) else { continue };
                        let x = vals.get((gj.rem_euclid(nb) * nb + gi.rem_euclid(nb)) as usize).copied().unwrap_or(f32::NAN);
                        if x.is_finite() && !(best >= x) {
                            best = x;
                        }
                    }
                }
                res[q as usize * ni + p as usize] = best;
            }
        }
        res
    }
}

/// The data server's way: each fixed block (`fronts::BLOCK_DEG`) and day is taken from the cache, or
/// worked out at full resolution from its own currents and kept; the request is then cut from them.
/// Keys carry the dataset's newest day, so a new forecast means new blocks.
#[allow(clippy::too_many_arguments)]
fn front_fields_blocks(
    c: &reqwest::blocking::Client,
    o: &Opened,
    req: &Request,
    out_days: &[i64],
    span: f64,
    cache: &crate::diskcache::Cache,
    cancel: &AtomicBool,
    got: &mut dyn FnMut(usize, usize),
) -> Result<Vec<Field>> {
    let day = 86_400;
    let res = (o.lons[o.lons.len() - 1] - o.lons[0]) / (o.lons.len() - 1) as f64;
    let cut = block_cut(req.area, res);
    let (bs, nb) = (cut.bs, cut.nb as usize);
    let stamp = o.times.last().copied().unwrap_or(0);
    let key = |bx: i64, by: i64, t: i64| format!("ftle-v1|{bx}|{by}|{t}|{span}|{stamp}|{bs:.6}");
    let mut have: HashMap<(i64, i64, i64), std::rc::Rc<Vec<f32>>> = HashMap::new();
    for (bx, by) in cut.blocks() {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let lon_w = -180.0 + bx as f64 * crate::fronts::BLOCK_DEG;
        let lat_s = -80.0 + by as f64 * crate::fronts::BLOCK_DEG;
        // rows to 89° at most
        let rows = (((89.0 - lat_s) / bs).floor() as usize + 1).min(nb);
        let bout = crate::fronts::Out { lon0: lon_w, lat0: lat_s, dlon: bs, dlat: bs, ni: nb, nj: rows };
        let n = nb * rows;
        let mut missing = Vec::new();
        for &t in out_days {
            match cache.get(&key(bx, by, t), None).and_then(|b| crate::fronts::decode_block(&b, n)) {
                Some(mut v) => {
                    v.resize(nb * nb, f32::NAN);
                    have.insert((bx, by, t), std::rc::Rc::new(v));
                }
                None => missing.push(t),
            }
        }
        if missing.is_empty() {
            continue;
        }
        let back = (span * day as f64) as i64;
        let (first, last) = (missing[0], missing[missing.len() - 1]);
        let tix: Vec<usize> = (0..o.times.len()).filter(|&i| o.times[i] >= first - back - day && o.times[i] <= last).collect();
        let area = fronts_padded([lon_w, lat_s, lon_w + crate::fronts::BLOCK_DEG, (lat_s + crate::fronts::BLOCK_DEG).min(89.0)]);
        let flow = read_flow(c, o, area, &tix, 1, cancel, &mut |b| got(b, 0))?;
        for &t in &missing {
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            let v = crate::fronts::ftle(&flow, &bout, t, span);
            let _ = cache.put(&key(bx, by, t), &crate::fronts::encode_block(&v));
            let mut v = v;
            v.resize(nb * nb, f32::NAN);
            have.insert((bx, by, t), std::rc::Rc::new(v));
        }
    }
    got(0, 2);
    let o2 = cut.out;
    let grid = Grid::regular(o2.ni, o2.nj, o2.lat0, o2.lon0, o2.dlat, o2.dlon);
    let first = out_days[0];
    let mut fields = Vec::new();
    for &t in out_days {
        let values = cut.assemble(&|bx, by| have.get(&(bx, by, t)).cloned());
        if values.iter().all(|x| x.is_nan()) {
            continue;
        }
        fields.push(ftle_field(grid, first, t, values));
    }
    got(0, 1);
    Ok(fields)
}

/// The eddies (`eddies`): the daily sea surface height over the area and a margin round it, from
/// `eddies::DAYS_HISTORY` days before the analysis to the last day asked; each day's eddies, numbered
/// into tracks, as one grid a day on the model's grid (the margin cut off again). `got(bytes, steps
/// done)`: two steps (the height, the working).
fn eddy_fields(c: &reqwest::blocking::Client, req: &Request, now: i64, cancel: &AtomicBool, got: &mut dyn FnMut(usize, usize)) -> Result<Vec<Field>> {
    use crate::eddies;
    let o = open(c, PHY_DAY, now, cancel)?;
    let day = 86_400;
    let start = o.times.iter().copied().filter(|&t| t <= now).max().unwrap_or(now);
    let last = now + req.hours as i64 * 3600;
    let tix: Vec<usize> = (0..o.times.len()).filter(|&i| o.times[i] >= start - eddies::DAYS_HISTORY * day && o.times[i] <= last).collect();
    if tix.is_empty() {
        return Err(bad("Copernicus Marine: no daily sea surface height for the eddies"));
    }
    let (s, n) = (req.area[1].min(req.area[3]), req.area[1].max(req.area[3]));
    let pad = eddies::PAD_DEG;
    let pad_lon = pad / ((s + n) / 2.0).to_radians().cos().max(0.2);
    let wide = width(req.area) + 2.0 * pad_lon >= 359.0;
    let area = if wide {
        [-180.0, (s - pad).max(-80.0), 180.0, (n + pad).min(89.0)]
    } else {
        [req.area[0] - pad_lon, (s - pad).max(-80.0), req.area[0] + width(req.area) + pad_lon, (n + pad).min(89.0)]
    };
    let res = (o.lons[o.lons.len() - 1] - o.lons[0]) / (o.lons.len() - 1) as f64;
    let k = stride_for(area, res, tix.len());
    let rows = lat_rows(&o.lats, area[1], area[3], k);
    if rows.len() < 5 {
        return Err(bad("the area is too small for the eddies"));
    }
    let (col0, ncols, lon0, dlon) = lon_window(&o.lons, area, k)?;
    let dlat = (o.lats[rows[1]] - o.lats[rows[0]]).abs();
    let w = Window { times: &tix, level: None, rows: &rows, col0, ncols, k, nlon: o.lons.len() };
    let a_t = o.time.array("zos")?;
    let z = match &o.geo {
        Some(g) if g.array("zos").is_ok_and(|a_g| a_g.dims == a_t.dims && window_cost(a_g, &w) < window_cost(a_t, &w)) => g,
        _ => &o.time,
    };
    let h = read_window(c, z, "zos", &w, cancel, &mut |b| got(b, 0))?;
    got(0, 1);
    let lat0 = o.lats[rows[0]];
    let nrows = rows.len();
    fn ssh_of(g: &[f32], lon0: f64, lat0: f64, dlon: f64, dlat: f64, ni: usize, nj: usize) -> crate::eddies::Ssh<'_> {
        crate::eddies::Ssh { lon0, lat0, dlon, dlat, ni, nj, h: g }
    }
    let found: Vec<Vec<eddies::Eddy>> = h.iter().map(|g| eddies::detect(&ssh_of(g, lon0, lat0, dlon, dlat, ncols, nrows))).collect();
    let ids = eddies::track(&found);
    // back to the area asked: the columns and rows inside it
    let i0 = (((req.area[0] - lon0) / dlon).round().max(0.0) as usize).min(ncols - 1);
    let i1 = ((((req.area[0] + width(req.area)) - lon0) / dlon).round().max(0.0) as usize).min(ncols - 1);
    let j0 = rows.iter().position(|&r| o.lats[r] >= s - 1e-9).unwrap_or(0);
    let j1 = rows.iter().rposition(|&r| o.lats[r] <= n + 1e-9).unwrap_or(rows.len() - 1);
    let (ni, nj) = (i1 - i0 + 1, j1 - j0 + 1);
    let grid = Grid::regular(ni, nj, o.lats[rows[j0]], lon0 + i0 as f64 * dlon, dlat, dlon);
    let mut fields = Vec::new();
    for (d, &ti) in tix.iter().enumerate() {
        let full = eddies::grid(&ssh_of(&h[d], lon0, lat0, dlon, dlat, ncols, nrows), &found[d], &ids[d]);
        if full.iter().all(|x| x.is_nan()) {
            continue;
        }
        let mut values = Vec::with_capacity(ni * nj);
        for j in j0..=j1 {
            values.extend_from_slice(&full[j * ncols + i0..=j * ncols + i1]);
        }
        fields.push(Field {
            param: Param::Eddy,
            discipline: 10,
            category: 4,
            number: 206,
            surface_type: 1,
            surface_value: 0.0,
            centre: grib::write::CENTRE_LOCAL,
            ref_time: o.times[tix[0]],
            valid_time: o.times[ti],
            member: None,
            grid,
            values,
            local: None,
        });
    }
    got(0, 1);
    Ok(fields)
}

/// The newest clear reading in each cell of daily maps (`grids[i]` the map of day `days[i]`,
/// oldest first), and its age in hours at the newest day that has any reading. None when no day
/// has a reading. Readings of 0 or less are not readings.
pub fn newest_clear(grids: &[Vec<f32>], days: &[i64]) -> Option<(Vec<f32>, Vec<f32>, i64)> {
    let ok = |x: f32| x.is_finite() && x > 0.0;
    let newest = grids.iter().zip(days).filter(|(g, _)| g.iter().any(|&x| ok(x))).map(|(_, &t)| t).max()?;
    let n = grids.first().map(|g| g.len()).unwrap_or(0);
    let mut chl = vec![f32::NAN; n];
    let mut age = vec![f32::NAN; n];
    // newest day first: the first reading found in a cell is its newest
    let mut order: Vec<usize> = (0..grids.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(days[i]));
    for i in order {
        let a = ((newest - days[i]) as f32 / 3600.0).max(0.0);
        for (k, &x) in grids[i].iter().enumerate() {
            if chl[k].is_nan() && ok(x) {
                chl[k] = x;
                age[k] = a;
            }
        }
    }
    Some((chl, age, newest))
}

/// A field of a "newest clear reading" composite, valid at its newest day.
fn composite_field(param: Param, number: u8, grid: Grid, newest: i64, values: Vec<f32>) -> Field {
    Field {
        param,
        discipline: 10,
        category: 4,
        number,
        surface_type: 1,
        surface_value: 0.0,
        centre: grib::write::CENTRE_LOCAL,
        ref_time: newest,
        valid_time: newest,
        member: None,
        grid,
        values,
        local: None,
    }
}

/// NASA's KD2 coefficients for MERIS (the same 490 and 560 nm bands as OLCI), from NOMAD v2.
const KD2_OLCI: [f64; 5] = [-0.8641, -1.6549, 2.0112, -2.5174, -1.1035];

/// The diffuse attenuation at 490 nm (m-1) from reflectance at 490 and 560 nm (KD2):
/// log10(Kd − 0.0166) a 4th-order polynomial in log10(Rrs490 / Rrs560), capped at 6.4 as NASA caps it.
/// None where either is not a positive reading.
pub fn kd490(r490: f32, r560: f32) -> Option<f32> {
    if !(r490 > 0.0 && r560 > 0.0) {
        return None;
    }
    let x = (r490 as f64 / r560 as f64).log10();
    let p = KD2_OLCI.iter().rev().fold(0.0, |acc, a| acc * x + a);
    Some((0.0166 + 10f64.powf(p)).min(6.4) as f32)
}

/// The clarity and true colour composite from daily reflectance maps (`bands` by variable name, each
/// a map per day of `days`, oldest first): each cell takes the newest day on which every band read is
/// there (and green and, for the clarity, blue-green are positive), so its colour and clarity come from
/// one pass. Fields: Kd490 (with RRS490), red, green and blue reflectance (with RRS665, RRS560, RRS443)
/// and the age (h) at the newest day; with that day. None when no day has a reading.
pub fn colour_composite(bands: &HashMap<&str, Vec<Vec<f32>>>, days: &[i64]) -> Option<(Vec<(Param, u8, Vec<f32>)>, i64)> {
    let get = |name: &str| bands.get(name).filter(|g| g.len() == days.len());
    let (b443, b490, b560, b665) = (get("RRS443"), get("RRS490"), get("RRS560"), get("RRS665"));
    let b560 = b560?;
    let n = b560.first()?.len();
    let ok = |d: usize, k: usize| b560[d][k] > 0.0 && b490.is_none_or(|g| g[d][k] > 0.0) && [b443, b665].iter().all(|b| b.is_none_or(|g| g[d][k].is_finite()));
    let mut order: Vec<usize> = (0..days.len()).collect();
    order.sort_by_key(|&d| std::cmp::Reverse(days[d]));
    let newest = order.iter().copied().find(|&d| (0..n).any(|k| ok(d, k))).map(|d| days[d])?;
    let mut pick: Vec<Option<usize>> = vec![None; n];
    for &d in &order {
        for (k, p) in pick.iter_mut().enumerate() {
            if p.is_none() && ok(d, k) {
                *p = Some(d);
            }
        }
    }
    let take = |g: &Vec<Vec<f32>>| pick.iter().enumerate().map(|(k, p)| p.map_or(f32::NAN, |d| g[d][k])).collect::<Vec<f32>>();
    let mut out = Vec::new();
    if let Some(b490) = b490 {
        let kd = pick.iter().enumerate().map(|(k, p)| p.and_then(|d| kd490(b490[d][k], b560[d][k])).unwrap_or(f32::NAN)).collect();
        out.push((Param::Kd490, 199, kd));
    }
    if let (Some(b443), Some(b665)) = (b443, b665) {
        out.push((Param::RrsRed, 200, take(b665)));
        out.push((Param::RrsGreen, 201, take(b560)));
        out.push((Param::RrsBlue, 202, take(b443)));
    }
    let age = pick.iter().map(|p| p.map_or(f32::NAN, |d| ((newest - days[d]) as f32 / 3600.0).max(0.0))).collect();
    out.push((grib::COLOUR_AGE, 203, age));
    Some((out, newest))
}

/// How many chunks of `c` points cover indices `a..=b` on an axis of `n` (wrapping past the end).
fn chunk_span(a: i64, b: i64, c: f64, n: i64) -> f64 {
    let c = c as i64;
    let count = |a: i64, b: i64| (b.min(n - 1) / c - a.max(0) / c + 1) as f64;
    if b >= n {
        count(a, n - 1) + count(0, b - n)
    } else {
        count(a, b)
    }
}

/// What a chunk compresses to, roughly (a quarter at the surface, much less at depth).
const COMPRESSED: f64 = 0.3;

/// Roughly how much a request downloads, bytes: for each variable, the
/// cheaper of the two chunkings, at about a third of the raw size after compression.
/// (Chunk shapes and grids as published in November 2026; the download itself reads them.)
pub fn download_estimate(req: &Request) -> u64 {
    let res = res_of(req.model);
    // index ranges: latitude from the south edge of the grid, longitude from 180°W
    let lat0 = if matches!(req.model, Model::CmemsChl | Model::CmemsChl300) { -90.0 } else { -80.0 };
    let (s, n) = (req.area[1].min(req.area[3]).max(lat0), req.area[1].max(req.area[3]));
    let (j0, j1) = (((s - lat0) / res).floor() as i64, ((n - lat0) / res).floor() as i64);
    let nlon = (360.0 / res).round() as i64;
    let i0 = ((nav_core::wrap_lon(req.area[0]) + 180.0) / res).floor() as i64;
    let i1 = i0 + (width(req.area) / res).ceil() as i64;
    let mut total = 0.0;
    for var in vars_for(req.model, &req.params) {
        // (time-chunked lat, lon), (geo-chunked times, lat, lon), the dataset's step (h)
        let (tc, gc, step): ((f64, f64), Option<(f64, f64, f64)>, f64) = match var.dataset {
            PHY_TOTAL => ((512.0, 2048.0), Some((4272.0, 16.0, 8.0)), 1.0),
            PHY_DAY => ((512.0, 2048.0), None, 24.0),
            BGC_PFT | BGC_BIO | BGC_CAR => ((681.0, 1440.0), Some((155.0, 32.0, 64.0)), 24.0),
            OC_CHL => ((512.0, 1024.0), Some((5.0, 256.0, 256.0)), 24.0),
            // not yet seen: guessed like the 4 km map's
            OC_CHL300 => ((1024.0, 2048.0), Some((5.0, 512.0, 512.0)), 24.0),
            // as published in December 2026
            OC_RRS300 => ((512.0, 1024.0), Some((4.0, 256.0, 256.0)), 24.0),
            _ => ((512.0, 2048.0), Some((526.0, 32.0, 32.0)), 6.0),
        };
        let nt = if matches!(req.model, Model::CmemsChl | Model::CmemsChl300) {
            (req.hours / 24).clamp(1, 14) as f64
        } else {
            (req.hours as f64 / (req.every as f64).max(step)).floor() + 1.0
        };
        let tiles = |cy: f64, cx: f64| chunk_span(j0, j1, cy, i64::MAX) * chunk_span(i0, i1.min(i0 + nlon - 1), cx, nlon);
        let by_time = nt * tiles(tc.0, tc.1) * tc.0 * tc.1 * 4.0;
        // the times asked span one time chunk, or two where they straddle a boundary
        let by_geo = gc
            .map(|(ct, cy, cx)| (nt * (req.every as f64).max(step) / step / ct + 1.0).floor().max(1.0) * tiles(cy, cx) * ct * cy * cx * 4.0)
            .unwrap_or(f64::MAX);
        let levels = if var.stack { 31.0 } else { 1.0 };
        total += by_time.min(by_geo) * COMPRESSED * levels;
    }
    // the front lines: the daily currents (east and north) over the area and its margin, for the
    // days asked and the days before them they are worked out from (read a day at a time)
    if req.model == Model::CmemsPhy && req.params.iter().any(|p| p == "fronts") {
        let pad = crate::fronts::PAD_DEG;
        let (s2, n2) = ((s - pad).max(-80.0), (n + pad).min(89.0));
        let pad_lon = pad / ((s + n) / 2.0).to_radians().cos().max(0.2);
        let (j0, j1) = (((s2 + 80.0) / res).floor() as i64, ((n2 + 80.0) / res).floor() as i64);
        let i0 = ((nav_core::wrap_lon(req.area[0] - pad_lon) + 180.0) / res).floor() as i64;
        let i1 = i0 + ((width(req.area) + 2.0 * pad_lon).min(360.0) / res).ceil() as i64;
        let days = (req.hours / 24) as f64 + 2.0 + crate::fronts::PAST_DAYS as f64 + crate::fronts::days_of(&req.params);
        let tiles = chunk_span(j0, j1, 512.0, i64::MAX) * chunk_span(i0, i1.min(i0 + nlon - 1), 2048.0, nlon);
        total += 2.0 * days * tiles * 512.0 * 2048.0 * 4.0 * COMPRESSED;
    }
    // the eddies: the daily sea surface height over the area and its margin, ten days back to the last day asked
    if req.model == Model::CmemsPhy && req.params.iter().any(|p| p == "eddies") {
        let pad = crate::eddies::PAD_DEG;
        let (s2, n2) = ((s - pad).max(-80.0), (n + pad).min(89.0));
        let pad_lon = pad / ((s + n) / 2.0).to_radians().cos().max(0.2);
        let (j0, j1) = (((s2 + 80.0) / res).floor() as i64, ((n2 + 80.0) / res).floor() as i64);
        let i0 = ((nav_core::wrap_lon(req.area[0] - pad_lon) + 180.0) / res).floor() as i64;
        let i1 = i0 + ((width(req.area) + 2.0 * pad_lon).min(360.0) / res).ceil() as i64;
        let days = (req.hours / 24) as f64 + 1.0 + crate::eddies::DAYS_HISTORY as f64;
        let tiles = chunk_span(j0, j1, 512.0, i64::MAX) * chunk_span(i0, i1.min(i0 + nlon - 1), 2048.0, nlon);
        total += days * tiles * 512.0 * 2048.0 * 4.0 * COMPRESSED;
    }
    total as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fake block whose values say where each point is: column + row / 10 000 (global fine indices).
    fn marked_block(bx: i64, by: i64, nb: i64) -> std::rc::Rc<Vec<f32>> {
        thread_local! {
            static MADE: std::cell::RefCell<HashMap<(i64, i64, i64), std::rc::Rc<Vec<f32>>>> = std::cell::RefCell::new(HashMap::new());
        }
        if let Some(v) = MADE.with(|m| m.borrow().get(&(bx, by, nb)).cloned()) {
            return v;
        }
        let v = marked_block_new(bx, by, nb);
        MADE.with(|m| m.borrow_mut().insert((bx, by, nb), v.clone()));
        v
    }

    fn marked_block_new(bx: i64, by: i64, nb: i64) -> std::rc::Rc<Vec<f32>> {
        let mut v = vec![f32::NAN; (nb * nb) as usize];
        for j in 0..nb {
            for i in 0..nb {
                v[(j * nb + i) as usize] = ((bx * nb + i) as f64 + (by * nb + j) as f64 / 10_000.0) as f32;
            }
        }
        std::rc::Rc::new(v)
    }

    #[test]
    fn front_blocks_cut_at_full_resolution() {
        // a Tasman Bay sized area: one output point per fine point, lined up on the 1/24° grid
        let res = 1.0 / 12.0;
        let c = block_cut([172.5, -41.5, 174.0, -40.5], res);
        assert_eq!(c.k, 1);
        assert_eq!(c.nb, 240);
        assert!(c.out.lon0 <= 172.5 && c.out.lon0 > 172.5 - c.bs);
        assert!((c.out.dlon - 1.0 / 24.0).abs() < 1e-12);
        assert_eq!(c.blocks(), vec![(35, 3)]);
        let v = c.assemble(&|bx, by| Some(marked_block(bx, by, c.nb)));
        // the first point is fine column gi0, row gj0
        let want = c.gi0 as f64 + c.gj0 as f64 / 10_000.0;
        assert!((v[0] as f64 - want).abs() < 0.01, "{} vs {want}", v[0]);
        // and its position is that fine point's
        assert!((c.out.lon0 - (-180.0 + c.gi0 as f64 * c.bs)).abs() < 1e-9);
    }

    #[test]
    fn front_blocks_across_180_and_coarser() {
        let res = 1.0 / 12.0;
        // 175°E to 175°W: blocks 35 (170–180) and 0 (180–170°W)
        let c = block_cut([175.0, -45.0, -175.0, -40.0], res);
        let b = c.blocks();
        assert!(b.contains(&(35, 3)) && b.contains(&(0, 3)), "{b:?}");
        let v = c.assemble(&|bx, by| Some(marked_block(bx, by, c.nb)));
        assert!(v.iter().all(|x| x.is_finite()));
        // past 180° the columns are block 0's (small numbers again), and the longitudes run on
        let last = v[c.out.ni - 1];
        assert!(last < 240.0, "{last}");
        assert!(c.out.lon0 + (c.out.ni - 1) as f64 * c.out.dlon > 180.0);
        // a big area is cut coarser, keeping the strongest of each k × k
        let big = block_cut([150.0, -55.0, 190.0, -25.0], res);
        assert!(big.k >= 2);
        let w = big.assemble(&|bx, by| Some(marked_block(bx, by, big.nb)));
        // the strongest of a k × k of "column + row/10 000" is its last column, last row
        let want = (big.gi0 + big.k - 1) as f64 + (big.gj0 + big.k - 1) as f64 / 10_000.0;
        assert!((w[0] as f64 - want).abs() < 0.01, "{} vs {want}", w[0]);
        // a missing block is blank, not an error
        let gap = c.assemble(&|bx, _| if bx == 0 { None } else { Some(marked_block(bx, 3, c.nb)) });
        assert!(gap[c.out.ni - 1].is_nan() && gap[0].is_finite());
    }
    use serde_json::json;

    #[test]
    fn versions_newest_first() {
        let p = json!({"links": [
            {"rel": "item", "href": "cmems_obs-oc_glo_bgc-plankton_nrt_l3-multi-4km_P1D_202411/dataset.stac.json"},
            {"rel": "item", "href": "cmems_obs-oc_glo_bgc-plankton_nrt_l3-multi-4km_P1D_202611/dataset.stac.json"},
            {"rel": "item", "href": "cmems_obs-oc_glo_bgc-plankton_nrt_l3-multi-4km_P1M_202411/dataset.stac.json"},
            {"rel": "item", "href": "cmems_obs-oc_glo_bgc-plankton_nrt_l3-olci-4km_P1D_202511/dataset.stac.json"},
            {"rel": "parent", "href": "../catalog.stac.json"}
        ]});
        assert_eq!(
            versions(&p, "cmems_obs-oc_glo_bgc-plankton_nrt_l3-multi-4km_P1D"),
            vec!["cmems_obs-oc_glo_bgc-plankton_nrt_l3-multi-4km_P1D_202611", "cmems_obs-oc_glo_bgc-plankton_nrt_l3-multi-4km_P1D_202411"]
        );
    }

    #[test]
    fn service_dates() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-22T08:00:00Z").unwrap().timestamp();
        let old = json!({"properties": {"admp_retired_date": "2027-01-12T13:00:00.000Z", "admp_in_preparation": false, "admp_released_date": "2024-11-26T13:00:00.000Z"}});
        let new = json!({"properties": {"admp_retired_date": null, "admp_in_preparation": false, "admp_released_date": "2026-11-24T13:00:00.000Z"}});
        let gone = json!({"properties": {"admp_retired_date": "2026-01-12T13:00:00.000Z"}});
        assert!(in_service(&old, now));
        assert!(!in_service(&new, now));
        assert!(!in_service(&gone, now));
    }

    fn meta() -> Value {
        json!({"metadata": {
            "thetao/.zarray": {"chunks": [1, 1, 512, 2048], "compressor": {"blocksize": 0, "clevel": 5, "cname": "lz4", "id": "blosc", "shuffle": 1}, "dtype": "<f4", "fill_value": 9.969209968386869e36, "filters": null, "order": "C", "shape": [6581, 50, 2041, 4320], "zarr_format": 2},
            "thetao/.zattrs": {"_ARRAY_DIMENSIONS": ["time", "elevation", "latitude", "longitude"], "units": "degrees_C"},
            "time/.zarray": {"chunks": [2633], "compressor": {"id": "blosc"}, "dtype": "<f4", "fill_value": "NaN", "shape": [6581], "zarr_format": 2},
            "time/.zattrs": {"_ARRAY_DIMENSIONS": ["time"], "units": "hours since 1950-01-01"},
            "CHL_uncertainty/.zarray": {"chunks": [1, 512, 1024], "compressor": null, "dtype": "<i2", "fill_value": -32768, "shape": [10, 4320, 8640], "zarr_format": 2},
            "CHL_uncertainty/.zattrs": {"_ARRAY_DIMENSIONS": ["time", "latitude", "longitude"], "scale_factor": 0.01}
        }})
    }

    #[test]
    fn metadata() {
        let z = Zarr::from_metadata("https://x/timeChunked.zarr/", &meta()).unwrap();
        let a = z.array("thetao").unwrap();
        assert_eq!(a.chunks, vec![1, 1, 512, 2048]);
        assert_eq!(a.dtype, "f4");
        assert_eq!(a.compressor.as_deref(), Some("blosc"));
        assert_eq!(a.units, "degrees_C");
        assert!(a.fill.unwrap() > 9e36);
        assert_eq!(z.array("time").unwrap().fill, None);
        assert_eq!(z.chunk_url("thetao", &[6000, 49, 0, 2]), "https://x/timeChunked.zarr/thetao/6000.49.0.2");
    }

    #[test]
    fn decode_types() {
        let z = Zarr::from_metadata("https://x", &meta()).unwrap();
        let mut a = z.array("CHL_uncertainty").unwrap().clone();
        a.chunks = vec![1, 1, 3];
        let raw: Vec<u8> = [250i16, -32768, 1000].iter().flat_map(|v| v.to_le_bytes()).collect();
        let v = decode(&a, &raw).unwrap();
        assert!((v[0] - 2.5).abs() < 1e-6 && v[1].is_nan() && (v[2] - 10.0).abs() < 1e-5);
        // the netCDF default fill of a float is "no data"
        let mut t = z.array("thetao").unwrap().clone();
        t.compressor = None;
        t.chunks = vec![1, 1, 1, 2];
        let raw: Vec<u8> = [9.969_21e36_f32, 18.5].iter().flat_map(|v| v.to_le_bytes()).collect();
        let v = decode(&t, &raw).unwrap();
        assert!(v[0].is_nan() && v[1] == 18.5);
    }

    fn axis(start: f64, step: f64, n: usize) -> Vec<f64> {
        (0..n).map(|i| start + i as f64 * step).collect()
    }

    #[test]
    fn columns_and_rows() {
        let lons = axis(-180.0, 1.0 / 12.0, 4320);
        // 172°E to 175°E: 37 columns from index (172 + 180) × 12
        let (c0, n, lon0, d) = lon_window(&lons, [172.0, -42.0, 175.0, -40.0], 1).unwrap();
        assert_eq!((c0, n), (352 * 12, 37));
        assert!((lon0 - 172.0).abs() < 1e-9 && (d - 1.0 / 12.0).abs() < 1e-12);
        // across 180°: 175°E to 170°W (190) runs on past the end of the axis, unbroken
        let (c0, n, lon0, _) = lon_window(&lons, [175.0, -42.0, 190.0, -40.0], 1).unwrap();
        assert_eq!((c0, n), (355 * 12, 181));
        assert!((lon0 - 175.0).abs() < 1e-9);
        let w = Window { times: &[0], level: None, rows: &[0], col0: c0, ncols: n, k: 1, nlon: 4320 };
        assert_eq!(w.col(60), 0); // 180° is the axis' first column
        assert_eq!(w.col(180), 120);
        // given as -185 to -170 the same
        let (c0b, nb, lon0b, _) = lon_window(&lons, [-185.0, -42.0, -170.0, -40.0], 1).unwrap();
        assert_eq!((c0b, nb), (c0, n));
        assert!((lon0b + 185.0).abs() < 1e-9);
        // every second column
        let (_, n2, _, d2) = lon_window(&lons, [172.0, -42.0, 175.0, -40.0], 2).unwrap();
        assert_eq!(n2, 19);
        assert!((d2 - 1.0 / 6.0).abs() < 1e-12);
        // rows, from an axis north to south
        let lats: Vec<f64> = axis(89.979_166, -1.0 / 24.0, 4320);
        let r = lat_rows(&lats, -42.0, -40.0, 1);
        assert!(lats[r[0]] >= -42.0 && lats[r[0]] < -41.95);
        assert!(lats[r[r.len() - 1]] <= -40.0 && lats[r[r.len() - 1]] > -40.05);
        assert!(lats[r[1]] > lats[r[0]]);
    }

    #[test]
    fn chunk_choice() {
        let mk = |chunks: Vec<usize>| Array {
            shape: vec![6581, 50, 2041, 4320],
            chunks,
            dtype: "f4".into(),
            compressor: None,
            fill: None,
            scale: 1.0,
            offset: 0.0,
            dims: vec![],
            sep: ".".into(),
            units: String::new(),
        };
        let rows: Vec<usize> = (1440..1476).collect();
        let times: Vec<usize> = (6500..6540).collect();
        let w = Window { times: &times, level: Some(49), rows: &rows, col0: 4224, ncols: 37, k: 1, nlon: 4320 };
        let t = mk(vec![1, 1, 512, 2048]);
        let g = mk(vec![526, 1, 32, 32]);
        // 40 times of a small area: the geo chunks (a few, holding all the times) are cheaper
        assert_eq!(chunks_for(&t, &w).len(), 40);
        assert!(window_cost(&g, &w) < window_cost(&t, &w));
        // one time of a wide area: the time chunks
        let wide: Vec<usize> = (1000..1500).collect();
        let w1 = Window { times: &times[..1], level: Some(49), rows: &wide, col0: 3000, ncols: 1000, k: 1, nlon: 4320 };
        assert!(window_cost(&t, &w1) < window_cost(&g, &w1));
    }

    #[test]
    fn times_and_levels() {
        let h = 3600;
        let times: Vec<i64> = (0..40).map(|i| i * 6 * h).collect();
        assert_eq!(pick_times(&times, 12 * h, 48 * h, 12 * h), vec![2, 4, 6, 8]);
        assert_eq!(pick_times(&times, 12 * h, 30 * h, 6 * h), vec![2, 3, 4, 5]);
        let elev = [-5727.9, -100.0, -47.2, -40.3, -2.6, -0.494];
        assert_eq!(nearest_level(&elev, 0.0), Some(5));
        assert_eq!(nearest_level(&elev, 50.0), Some(2));
        assert_eq!(nearest_level(&elev, 42.0), Some(3));
        // the stack: shallowest first, nothing below 500 m
        assert_eq!(stack_levels(&elev), vec![5, 4, 3, 2, 1]);
    }

    #[test]
    fn download_size() {
        let req = |model, params: &[&str], hours, every| Request {
            model,
            area: [172.0, -42.0, 176.0, -38.0],
            params: params.iter().map(|s| s.to_string()).collect(),
            hours,
            every,
            depth: 50.0,
        };
        // 5 days of 6-hourly surface temperature round Cook Strait: the geo chunks, tens of MB at most
        let b = download_estimate(&req(Model::CmemsPhy, &["sst"], 120, 6));
        assert!(b > 1_000_000 && b < 60_000_000, "{b}");
        // one day of chlorophyll at 4 km: a chunk or two
        let c = download_estimate(&req(Model::CmemsChl, &["chl"], 24, 24));
        assert!(c > 100_000 && c < 10_000_000, "{c}");
    }

    #[test]
    fn newest_clear_reading() {
        let day = 86_400;
        let nan = f32::NAN;
        // three days, four cells: cell 0 clear every day, 1 only the first day, 2 never, 3 the middle day (and 0 the last)
        let grids = vec![vec![0.1, 0.5, nan, nan], vec![0.2, nan, nan, 0.7], vec![0.3, nan, nan, 0.0]];
        let days = [10 * day, 11 * day, 12 * day];
        let (chl, age, newest) = newest_clear(&grids, &days).unwrap();
        assert_eq!(newest, 12 * day);
        assert_eq!(chl[0], 0.3);
        assert_eq!(age[0], 0.0);
        assert_eq!(chl[1], 0.5);
        assert_eq!(age[1], 48.0);
        assert!(chl[2].is_nan() && age[2].is_nan());
        assert_eq!(chl[3], 0.7, "0 is no reading");
        assert_eq!(age[3], 24.0);
        // the newest day has nothing: ages count from the newest day that has
        let grids = vec![vec![0.1, nan], vec![nan, 0.4], vec![nan, nan]];
        let (_, age, newest) = newest_clear(&grids, &days).unwrap();
        assert_eq!(newest, 11 * day);
        assert_eq!(age, vec![24.0, 0.0]);
        assert!(newest_clear(&[vec![nan, nan]], &[day]).is_none());
    }

    /// The composite's two fields written as GRIB and read back: the age is there, keeps its
    /// whole hours, and stands as long as the chlorophyll.
    #[test]
    fn new_ocean_fields_round_trip() {
        // eddy numbers stay whole, front lines and heatwave categories keep their values
        let t = 20_000 * 86_400;
        let grid = Grid::regular(3, 2, -41.0, 172.0, 0.1, 0.1);
        let field = |param: Param, category: u8, number: u8, values: Vec<f32>| Field {
            param,
            discipline: 10,
            category,
            number,
            surface_type: 1,
            surface_value: 0.0,
            centre: grib::write::CENTRE_LOCAL,
            ref_time: t,
            valid_time: t,
            member: None,
            grid,
            values,
            local: None,
        };
        let dir = std::env::temp_dir().join(format!("newocean_rt_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.grb2");
        let eddy = vec![0.0, 1234.0, -1234.0, -7.0, f32::NAN, 0.0];
        let ftle = vec![0.0, 0.123, 0.456, 0.789, f32::NAN, 0.05];
        let cats = vec![0.0, 1.0, 2.0, 3.0, 4.0, 5.0];
        let bottom = vec![283.15, 284.27, 281.0, 280.5, f32::NAN, 279.99];
        write(
            &[
                field(Param::Eddy, 4, 206, eddy.clone()),
                field(Param::Ftle, 4, 205, ftle.clone()),
                field(Param::Heatwave, 3, 196, cats.clone()),
                field(Param::SeabedTemp, 3, 194, bottom.clone()),
            ],
            grib::write::PROCESS_CMEMS_PHY,
            &path,
        )
        .unwrap();
        let f = grib::GribFile::open(&path).unwrap();
        let close = |p: Param, want: &[f32], tol: f32| {
            let (_, got) = f.grid_at(p, t).unwrap_or_else(|| panic!("{p:?}"));
            for (a, b) in got.iter().zip(want) {
                assert!((a.is_nan() && b.is_nan()) || (a - b).abs() <= tol, "{p:?}: {got:?} vs {want:?}");
            }
        };
        close(Param::Eddy, &eddy, 0.0);
        close(Param::Ftle, &ftle, 0.001);
        close(Param::Heatwave, &cats, 0.0);
        close(Param::SeabedTemp, &bottom, 0.006);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn composite_file_round_trip() {
        let day = 86_400;
        let nan = f32::NAN;
        let grids = vec![vec![0.12, 0.5, nan, 2.0], vec![0.2, nan, nan, nan], vec![nan, nan, nan, 0.33]];
        let days = [20_000 * day, 20_001 * day, 20_002 * day];
        let (chl, age, newest) = newest_clear(&grids, &days).unwrap();
        let grid = Grid::regular(2, 2, -37.0, 177.0, 0.01, 0.01);
        let field = |param: Param, number: u8, values: Vec<f32>| Field {
            param,
            discipline: 10,
            category: 4,
            number,
            surface_type: 1,
            surface_value: 0.0,
            centre: grib::write::CENTRE_LOCAL,
            ref_time: newest,
            valid_time: newest,
            member: None,
            grid,
            values,
            local: None,
        };
        let dir = std::env::temp_dir().join(format!("chl300_rt_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.grb2");
        write(&[field(Param::Chlorophyll, 192, chl), field(grib::CHL_AGE, 198, age)], grib::write::PROCESS_CMEMS_OC300, &path).unwrap();
        let f = grib::GribFile::open(&path).unwrap();
        // two days after the newest day: both still stand
        let t = newest + 2 * day;
        let (_, a) = f.grid_at(grib::CHL_AGE, t).expect("age field");
        let (_, c) = f.grid_at(Param::Chlorophyll, t).expect("chlorophyll");
        assert!((c[0] - 0.2).abs() < 1e-3 && (c[3] - 0.33).abs() < 1e-3, "{c:?}");
        assert!((a[0] - 24.0).abs() < 0.01 && (a[1] - 48.0).abs() < 0.01 && a[2].is_nan() && a[3].abs() < 0.01, "{a:?}");
        let info = grib::scan(&path).unwrap();
        assert!(info.runs.iter().any(|r| r.contents.iter().any(|x| x == "chlorophyll age")), "{:?}", info.runs[0].contents);
        assert!(info.runs.iter().any(|r| r.model == "Copernicus ocean colour 300 m"), "{}", info.runs[0].model);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn clarity_from_reflectance() {
        // clear blue ocean (blue well above green): about 0.02–0.04 m-1; green coastal water (equal): ~0.15
        let clear = kd490(0.012, 0.002).unwrap();
        assert!((0.0166..0.05).contains(&clear), "{clear}");
        let green = kd490(0.004, 0.004).unwrap();
        assert!((green - (0.0166 + 10f32.powf(-0.8641))).abs() < 1e-4, "{green}");
        // muddy (green and red over blue): murkier still, and capped
        assert!(kd490(0.004, 0.012).unwrap() > green);
        assert!(kd490(0.0001, 0.05).unwrap() <= 6.4);
        assert_eq!(kd490(-0.001, 0.004), None);
        assert_eq!(kd490(0.004, f32::NAN), None);
    }

    #[test]
    fn colour_from_one_day_per_cell() {
        let day = 86_400;
        let nan = f32::NAN;
        let days = [20_000 * day, 20_001 * day];
        // cell 0: clear both days (the newest wins); cell 1: the newest day lacks blue (so the day
        // before, all bands); cell 2: green never positive (nothing); cell 3: only the first day
        let mut b: HashMap<&str, Vec<Vec<f32>>> = HashMap::new();
        b.insert("RRS443", vec![vec![0.010, 0.011, 0.01, 0.009], vec![0.020, nan, 0.01, nan]]);
        b.insert("RRS490", vec![vec![0.008, 0.009, 0.01, 0.007], vec![0.016, 0.016, 0.01, nan]]);
        b.insert("RRS560", vec![vec![0.002, 0.003, 0.0, 0.002], vec![0.004, 0.004, -0.001, nan]]);
        b.insert("RRS665", vec![vec![0.0004, 0.0005, 0.0, 0.0003], vec![0.0008, 0.0008, 0.0, nan]]);
        let (out, newest) = colour_composite(&b, &days).unwrap();
        assert_eq!(newest, days[1]);
        let f = |p: Param| &out.iter().find(|x| x.0 == p).unwrap().2;
        assert_eq!(f(Param::RrsBlue)[0], 0.020);
        assert_eq!(f(Param::RrsRed)[0], 0.0008);
        // cell 1 from the first day in every band (not a mix of days)
        assert_eq!((f(Param::RrsBlue)[1], f(Param::RrsGreen)[1], f(Param::RrsRed)[1]), (0.011, 0.003, 0.0005));
        assert!(f(Param::RrsGreen)[2].is_nan() && f(Param::Kd490)[2].is_nan());
        let age = f(grib::COLOUR_AGE);
        assert_eq!((age[0], age[1], age[3]), (0.0, 24.0, 24.0));
        assert!((f(Param::Kd490)[0] - kd490(0.016, 0.004).unwrap()).abs() < 1e-6);
        // only the clarity asked: no colour fields
        b.remove("RRS443");
        b.remove("RRS665");
        let (out, _) = colour_composite(&b, &days).unwrap();
        assert_eq!(out.iter().map(|x| x.0).collect::<Vec<_>>(), vec![Param::Kd490, grib::COLOUR_AGE]);
        // written and read back: names, and the small reflectances kept
        let grid = Grid::regular(2, 2, -37.0, 177.0, 0.01, 0.01);
        let (out, newest) = colour_composite(
            &{
                let mut b2 = b.clone();
                b2.insert("RRS443", vec![vec![0.010, 0.011, 0.01, 0.009], vec![0.020, nan, 0.01, nan]]);
                b2.insert("RRS665", vec![vec![0.0004, 0.0005, 0.0, 0.0003], vec![0.0008, 0.0008, 0.0, nan]]);
                b2
            },
            &days,
        )
        .unwrap();
        let fields: Vec<Field> = out.into_iter().map(|(p, n, v)| composite_field(p, n, grid, newest, v)).collect();
        let dir = std::env::temp_dir().join(format!("rrs300_rt_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.grb2");
        write(&fields, grib::write::PROCESS_CMEMS_OC300, &path).unwrap();
        let g = grib::GribFile::open(&path).unwrap();
        let (_, red) = g.grid_at(Param::RrsRed, newest + day).expect("red");
        assert!((red[0] - 0.0008).abs() < 2e-6 && (red[1] - 0.0005).abs() < 2e-6, "{red:?}");
        assert!(g.grid_at(Param::Kd490, newest).is_some());
        let info = grib::scan(&path).unwrap();
        let c = &info.runs[0].contents;
        assert!(c.iter().any(|x| x == "water clarity") && c.iter().any(|x| x == "true colour") && c.iter().any(|x| x == "colour age"), "{c:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn chlorophyll_300m_dataset() {
        let req = |model, params: &[&str], hours, every| Request {
            model,
            area: [175.6, -38.15, 178.6, -36.4],
            params: params.iter().map(|s| s.to_string()).collect(),
            hours,
            every,
            depth: 50.0,
        };
        assert_eq!(product_of(OC_CHL300), OC_L3);
        assert_eq!(product_of(OC_CHL), OC);
        let v = vars_for(Model::CmemsChl300, &["chl".to_string()]);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].dataset, OC_CHL300);
        // the reflectance: the bands each choice needs, green once
        let names = |p: &[&str]| vars_for(Model::CmemsChl300, &p.iter().map(|s| s.to_string()).collect::<Vec<_>>()).iter().map(|v| v.name).collect::<Vec<_>>();
        assert_eq!(names(&["clarity"]), vec!["RRS490", "RRS560"]);
        assert_eq!(names(&["colour"]), vec!["RRS443", "RRS560", "RRS665"]);
        assert_eq!(names(&["chl", "clarity", "colour"]), vec!["CHL", "RRS443", "RRS490", "RRS560", "RRS665"]);
        assert_eq!(product_of(OC_RRS300), OC_L3);
        assert_eq!(process_of(Model::CmemsChl300), grib::write::PROCESS_CMEMS_OC300);
        // the latest days, at most ten
        let times: Vec<i64> = (0..20).map(|d| d * 86_400).collect();
        let mut r = req(Model::CmemsChl300, &["chl"], 5 * 24, 24);
        assert_eq!(times_for(Model::CmemsChl300, &r, &times, 0), vec![15, 16, 17, 18, 19]);
        r.hours = 30 * 24;
        assert_eq!(times_for(Model::CmemsChl300, &r, &times, 0).len(), 10);
        assert!(download_estimate(&req(Model::CmemsChl300, &["chl"], 3 * 24, 24)) > 0);
    }

    #[test]
    fn what_is_read() {
        let p = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let v = vars_for(Model::CmemsPhy, &p(&["sst", "current", "depth"]));
        assert_eq!(v.iter().map(|x| x.name).collect::<Vec<_>>(), vec!["thetao", "uo", "vo", "thetao", "so", "uo", "vo"]);
        assert!(v[3].at_depth && v[3].param == Param::SubTemp);
        let s = vars_for(Model::CmemsPhy, &p(&["stack", "depth"]));
        assert_eq!(s.iter().map(|x| x.param).collect::<Vec<_>>(), vec![Param::SubTemp, Param::SubSalinity, Param::SubCurrentU, Param::SubCurrentV]);
        assert!(s.iter().all(|x| x.stack));
        assert_eq!(product_of(BGC_BIO), BGC);
        assert_eq!(product_of(OC_CHL), OC);
        assert_eq!(product_of(PHY_TOTAL), PHY);
    }
}
#[cfg(test)]
mod block_edge_tests {
    use super::*;
    #[test]
    fn padded_block_windows_wrap() {
        let lons: Vec<f64> = (0..4320).map(|i| -180.0 + i as f64 / 12.0).collect();
        for bx in [0i64, 35] {
            let w = -180.0 + bx as f64 * 10.0;
            let a = fronts_padded([w, -45.0, w + 10.0, -35.0]);
            let (_off, n, lon0, d) = lon_window(&lons, a, 1).unwrap();
            assert!(lon0 <= w + 1e-9 && lon0 + (n - 1) as f64 * d >= w + 10.0 - 1e-9, "{bx}: {lon0} {n}");
        }
    }
}
