//! Marine boundaries and fishing rules for New Zealand waters, downloaded for the
//! chart crate to build its layers from (see `chart::marine`).
//!
//! - **Maritime boundaries** (LINZ, Crown copyright: "Sourced from Land Information New
//!   Zealand data. Crown Copyright Reserved."): the shapefile zips of the territorial
//!   sea, contiguous zone, EEZ, the boundaries agreed with Australia and the outlying
//!   islands, from LINZ's maritime boundary downloads page. Saved as they come into
//!   `<dir>/boundaries`.
//! - **Fishing rules** (Ministry for Primary Industries, CC BY 4.0: "Source: Ministry for
//!   Primary Industries"): commercial fishing regulations, customary areas, voluntary
//!   closures, and the fisheries management and statistical areas, from MPI's ArcGIS map
//!   feature services (`FeatureServer/<layer>/query` on geospatial.mpi.govt.nz; the older
//!   maps.mpi.govt.nz is no longer reachable from New Zealand). Saved per service as
//!   `<dir>/mpi/<name>.json`: `{key, service, fetched, layers: [{id, name, features}]}`,
//!   where `features` is a GeoJSON FeatureCollection in longitude and latitude. For the
//!   regulations, the "all regulations" layer comes with its areas and the category
//!   layers (trawl prohibitions, over 46 m, set net...) with just their members'
//!   attributes, to say which categories each regulation is in.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Value};

use crate::{client, Error, Result};

/// A request error with its causes (reqwest's own message just says "error sending request").
pub(crate) fn why(e: &reqwest::Error) -> String {
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(c) = src {
        s.push_str(&format!(": {c}"));
        src = c.source();
    }
    s
}

/// LINZ's maritime boundary zips (shapefiles; the "raw" text versions aren't needed).
pub const BOUNDARY_ZIPS: &[&str] = &[
    "ShpNZ.zip",
    "24CZ.zip",
    "eez_website.zip",
    "ShpAUS-NZ.zip",
    "ShpCHA.zip",
    "ShpAUC.zip",
    "ShpANT.zip",
    "ShpBOU.zip",
    "ShpCAM.zip",
    "ShpTKI.zip",
    "ShpRAO.zip",
    "ShpMAC.zip",
    "ShpCCI.zip",
    "ShpESP.zip",
    "ShpSNA.zip",
];

fn linz_base() -> String {
    std::env::var("RACENAV_LINZ_MB_URL").unwrap_or_else(|_| "https://www.linz.govt.nz/sites/default/files".into())
}

/// LINZ's maritime boundary downloads page, where the current links are.
fn linz_page() -> String {
    std::env::var("RACENAV_LINZ_MB_PAGE")
        .unwrap_or_else(|_| "https://www.linz.govt.nz/guidance/marine-information/maritime-boundaries/maritime-boundary-downloads".into())
}

fn mpi_base() -> String {
    std::env::var("RACENAV_MPI_URL").unwrap_or_else(|_| "https://geospatial.mpi.govt.nz/portal/rest/services/MARINE".into())
}

/// What a boundary link's text says it is (the page's link text, e.g. "Chatham Island
/// shape files"), as one of [`BOUNDARY_ZIPS`]. The "raw data" (text) links are left out.
fn zip_for_text(text: &str) -> Option<&'static str> {
    let t = text.to_ascii_lowercase();
    if t.contains("raw") {
        return None;
    }
    [
        ("australia", "ShpAUS-NZ.zip"),
        ("contiguous", "24CZ.zip"),
        ("exclusive economic", "eez_website.zip"),
        ("chatham", "ShpCHA.zip"),
        ("auckland island", "ShpAUC.zip"),
        ("antipodes", "ShpANT.zip"),
        ("bounty", "ShpBOU.zip"),
        ("campbell", "ShpCAM.zip"),
        ("three kings", "ShpTKI.zip"),
        ("raoul", "ShpRAO.zip"),
        ("macauley", "ShpMAC.zip"),
        ("curtis", "ShpCCI.zip"),
        ("esperance", "ShpESP.zip"),
        ("snares", "ShpSNA.zip"),
        ("territorial sea", "ShpNZ.zip"),
    ]
    .into_iter()
    .find(|(w, _)| t.contains(w))
    .map(|(_, z)| z)
}

/// The zip links on LINZ's downloads page, by the name TweedPlot keeps each file under
/// (the chart crate tells the boundaries apart by those names). LINZ's site moves files
/// into dated folders and adds suffixes ("2025-06/ShpCHA_0.zip"), so a link is matched by
/// its file name first (case and a "_0"-style suffix ignored), then by its text.
pub fn boundary_links(html: &str, site: &str) -> Vec<(&'static str, String)> {
    let mut out: Vec<(&'static str, String)> = Vec::new();
    let mut rest = html;
    while let Some(i) = rest.find("href=\"") {
        rest = &rest[i + 6..];
        let Some(j) = rest.find('"') else { break };
        let href = rest[..j].replace("&amp;", "&");
        rest = &rest[j..];
        // the link's text, tags removed (up to </a>)
        let mut text = String::new();
        if let Some(k) = rest.find('>') {
            let after = &rest[k + 1..];
            let mut tag = false;
            for c in after[..after.find("</a>").unwrap_or(0)].chars() {
                match c {
                    '<' => tag = true,
                    '>' => tag = false,
                    _ if !tag => text.push(c),
                    _ => {}
                }
            }
        }
        let file = href.split(['?', '#']).next().unwrap_or("").rsplit('/').next().unwrap_or("").replace("%20", " ");
        let lower = file.to_ascii_lowercase();
        let by_name = lower.strip_suffix(".zip").and_then(|stem| {
            let stem = match stem.rsplit_once('_') {
                Some((a, n)) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => a,
                _ => stem,
            };
            BOUNDARY_ZIPS.iter().copied().find(|z| z.to_ascii_lowercase() == format!("{stem}.zip"))
        });
        // a link by its text only when it isn't another known zip (eez_website.zip vs "EEZ" text)
        let is_zip = lower.ends_with(".zip") || href.contains("/download") || href.contains("/media/");
        let Some(name) = by_name.or_else(|| if is_zip && !lower.starts_with("raw") { zip_for_text(&text) } else { None }) else { continue };
        if out.iter().any(|(n, _)| *n == name) {
            continue;
        }
        let url = if href.starts_with("http") {
            href
        } else if href.starts_with('/') {
            format!("{site}{href}")
        } else {
            format!("{site}/{href}")
        };
        out.push((name, url));
    }
    out
}

/// "https://host/..." → "https://host".
fn site_of(url: &str) -> String {
    let after = url.find("://").map_or(0, |i| i + 3);
    url[..after + url[after..].find('/').unwrap_or(url.len() - after)].to_string()
}

/// Pause between requests to LINZ, in milliseconds (RACENAV_LINZ_MB_PAUSE_MS; 0 in tests).
/// LINZ's site answers a quick run of downloads with a web page instead of the file
/// (12 Dec 2026: about six went through, then "not a zip"), so the downloads are paced.
fn linz_pause_ms() -> u64 {
    std::env::var("RACENAV_LINZ_MB_PAUSE_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(4000)
}

/// Wait `ms`, giving up early when cancelled.
fn wait(ms: u64, cancel: &AtomicBool) -> Result<()> {
    let end = std::time::Instant::now() + std::time::Duration::from_millis(ms);
    while std::time::Instant::now() < end {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        std::thread::sleep(std::time::Duration::from_millis(100).min(end - std::time::Instant::now()));
    }
    Ok(())
}

/// A web page's title (to say what came back instead of a zip).
fn page_title(b: &[u8]) -> Option<String> {
    let t = String::from_utf8_lossy(&b[..b.len().min(20_000)]).into_owned();
    let lower = t.to_ascii_lowercase();
    let i = lower.find("<title")?;
    let i = i + lower[i..].find('>')? + 1;
    let j = i + lower[i..].find("</title")?;
    let title = t[i..j].split_whitespace().collect::<Vec<_>>().join(" ");
    (!title.is_empty()).then(|| title.chars().take(80).collect())
}

/// What one request for a zip gave.
enum Got {
    Zip(Vec<u8>),
    /// Not changed since the copy we have (304).
    Unchanged,
    /// Something else: why, and whether to try again after a wait (a web page instead of
    /// the file, too many requests, server busy) with the wait the server asked for.
    No(String, bool, Option<u64>),
}

fn fetch_zip(c: &reqwest::blocking::Client, url: &str, since: Option<std::time::SystemTime>) -> Got {
    let mut q = c.get(url);
    if let Some(t) = since {
        q = q.header("If-Modified-Since", chrono::DateTime::<chrono::Utc>::from(t).format("%a, %d %b %Y %H:%M:%S GMT").to_string());
    }
    let r = match q.send() {
        Ok(r) => r,
        Err(e) => return Got::No(why(&e), true, None),
    };
    let status = r.status().as_u16();
    if status == 304 {
        return Got::Unchanged;
    }
    let after = r.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok()).map(|s| s.min(120) * 1000);
    if !r.status().is_success() {
        return Got::No(format!("HTTP {status} from {url}"), matches!(status, 403 | 429 | 500..=599), after);
    }
    let ctype = r.headers().get("content-type").and_then(|v| v.to_str().ok()).map(str::to_string);
    match r.bytes() {
        Ok(b) if b.starts_with(b"PK") => Got::Zip(b.to_vec()),
        Ok(b) => {
            let kind = ctype.map_or(String::new(), |t| format!(", {t}"));
            let what = page_title(&b).map_or_else(|| format!("{} bytes{kind}", b.len()), |t| format!("a page titled \"{t}\""));
            // an empty page is LINZ turning the download away, not a wrong address
            let note = if b.is_empty() { ": LINZ sent an empty page instead of the file (it turns quick runs of downloads away)" } else { "" };
            Got::No(format!("not a zip ({what}) from {url}{note}"), true, after)
        }
        Err(e) => Got::No(why(&e), true, after),
    }
}

/// Download LINZ's maritime boundary zips into `dir/boundaries`. Each zip's address comes
/// from LINZ's downloads page when it lists it, with the old fixed address as a fallback.
/// The requests are paced, a zip we already have is asked for only if it has changed, and
/// a refused one is tried again after a wait (twice); after two zips in a row are refused
/// even so, the rest are left for another time. A zip that fails is named in the result,
/// saying when an earlier copy is still in use; it's an error only when none could be had.
/// The count is of zips now up to date (downloaded or unchanged).
pub fn boundaries(dir: &Path, progress: &(dyn Fn(u64, u64) + Sync), cancel: &AtomicBool) -> Result<(usize, Vec<String>)> {
    let out = dir.join("boundaries");
    std::fs::create_dir_all(&out)?;
    // keeps the cookies LINZ's site sets (its gatekeeper seems to want them back: after
    // about five requests without, it sends empty pages, 12 Dec 2026)
    let c = reqwest::blocking::Client::builder()
        .user_agent(concat!("TweedPlot/", env!("CARGO_PKG_VERSION"), " (marine chart plotter; +https://tweedsmarine.nz)"))
        .timeout(std::time::Duration::from_secs(120))
        .cookie_store(true)
        .build()
        .map_err(|e| Error::Http(crate::chain(&e)))?;
    let pause = linz_pause_ms();
    let page = linz_page();
    let links = c
        .get(&page)
        .send()
        .ok()
        .filter(|r| r.status().is_success())
        .and_then(|r| r.text().ok())
        .map(|html| boundary_links(&html, &site_of(&page)))
        .unwrap_or_default();
    let (mut got, mut failed) = (0, Vec::new());
    let mut refused_in_a_row = 0;
    for (i, name) in BOUNDARY_ZIPS.iter().enumerate() {
        progress(i as u64, BOUNDARY_ZIPS.len() as u64);
        let have = out.join(name);
        let kept = if have.is_file() { " (the earlier copy is still used)" } else { "" };
        if refused_in_a_row >= 2 {
            failed.push(format!("{name}: not tried, LINZ is refusing downloads for now; try again later{kept}"));
            continue;
        }
        let since = std::fs::metadata(&have).and_then(|m| m.modified()).ok();
        let mut urls: Vec<String> = links.iter().filter(|(n, _)| n == name).map(|(_, u)| u.clone()).collect();
        let fixed = format!("{}/{name}", linz_base());
        if !urls.contains(&fixed) {
            urls.push(fixed);
        }
        let mut why_not = Vec::new();
        let mut done = false;
        let mut refused = false;
        'urls: for url in &urls {
            for attempt in 0..3 {
                wait(if attempt == 0 { pause } else { 0 }, cancel)?;
                // "only if changed" on the first try; the retries ask for the file outright,
                // in case the server answers that question badly (an empty reply, 12 Dec)
                match fetch_zip(&c, url, if attempt == 0 { since } else { None }) {
                    Got::Zip(b) => {
                        let part = out.join(format!("{name}.part"));
                        std::fs::write(&part, &b)?;
                        std::fs::rename(&part, &have)?;
                        done = true;
                        break 'urls;
                    }
                    Got::Unchanged => {
                        done = true;
                        break 'urls;
                    }
                    Got::No(e, again, after) => {
                        refused = again;
                        if !again || attempt == 2 {
                            why_not.push(e);
                            break;
                        }
                        // wait longer each time (32 s, then 80 s by default), or as asked
                        wait(after.unwrap_or(pause * if attempt == 0 { 8 } else { 20 }), cancel)?;
                    }
                }
            }
        }
        if done {
            got += 1;
            refused_in_a_row = 0;
        } else {
            refused_in_a_row = if refused { refused_in_a_row + 1 } else { 0 };
            failed.push(format!("{name}: {}{kept}", why_not.join("; ")));
        }
    }
    progress(BOUNDARY_ZIPS.len() as u64, BOUNDARY_ZIPS.len() as u64);
    if got == 0 {
        return Err(Error::Http(format!("no maritime boundaries downloaded ({})", failed.join("; "))));
    }
    Ok((got, failed))
}

/// A layer a fishing-rules set must have: what it is (for messages), words its name
/// contains (lower case, macrons dropped), its number when this was written (used only
/// when no name matches, and then reported), and whether its areas are wanted (or just
/// which regulations belong to it).
#[derive(Debug, Clone, Copy)]
pub struct MpiLayer {
    pub what: &'static str,
    pub words: &'static [&'static str],
    pub id: i64,
    pub areas: bool,
}

const fn want(what: &'static str, words: &'static [&'static str], id: i64, areas: bool) -> MpiLayer {
    MpiLayer { what, words, id, areas }
}

/// An MPI service fetched: file name, kind of data, service name, the layers it must
/// have, and whether its other layers come too (as members only).
pub type MpiService = (&'static str, &'static str, &'static str, &'static [MpiLayer], bool);

/// MPI's layer names as of December 2026: CommercialFishing 0 "All Commercial Fishing
/// Regulations" (areas) and 1–30 the categories ("Trawl prohibitions for vessels over 46m"
/// is 18); Marine_Customary_Restrictions 1 "Mataitai Reserves", 6 "S186 Temporary
/// Closures", 8 "Taiapure" (not the coordinate points or rohe moana);
/// OtherFisheriesManagementAreas 1 "All Voluntary closures"; Marine_FMAs 7 "FMAs";
/// StatisticalAreas 2 "General Statistical Areas".
pub const MPI_SERVICES: &[MpiService] = &[
    (
        "regs",
        "regs",
        "CommercialFishing",
        &[want("all regulations", &["all commercial fishing regulations", "all regulations"], 0, true), want("the over 46 m trawl rule", &["46"], 18, false)],
        true,
    ),
    (
        "customary",
        "customary",
        "Marine_Customary_Restrictions",
        &[
            want("mataitai reserves", &["mataitai"], 1, true),
            want("s 186 temporary closures", &["186", "temporary closure"], 6, true),
            want("taiapure", &["taiapure"], 8, true),
        ],
        false,
    ),
    ("voluntary", "voluntary", "OtherFisheriesManagementAreas", &[want("voluntary closures", &["voluntary"], 1, true)], false),
    ("areas_fma", "areas", "Marine_FMAs", &[want("fisheries management areas", &["fma", "management area"], 7, true)], false),
    ("areas_stat", "areas", "StatisticalAreas", &[want("statistical areas", &["statistical"], 2, true)], false),
];

/// Other area sets fetched with the fishing rules, one map layer each: file (and kind of
/// data), the layer's address, what it is. Each address can be replaced through
/// `RACENAV_<FILE>_URL` (tests, or a source that has moved).
/// - DOC's marine reserves (Marine Reserves Act 1971): no fishing of any kind.
/// - MPI's current marine farms: structures in the water, and no trawling or netting through them.
pub const EXTRA_LAYERS: &[(&str, &str, &str)] = &[
    ("reserves", "https://services1.arcgis.com/3JjYDyG3oajxU6HO/arcgis/rest/services/DOC_Marine_Reserves/FeatureServer/0", "DOC marine reserves"),
    // MPI's geospatial portal (maps.mpi.govt.nz no longer answers, 17 Dec 2026); layer 0 is
    // "Current Marine Farms" (1–2 applications, 3–4 settlement areas)
    ("farms", "https://geospatial.mpi.govt.nz/portal/rest/services/MARINE/Aquaculture_Marine_Farms/FeatureServer/0", "MPI marine farms"),
];

fn extra_url(file: &str, default: &str) -> String {
    std::env::var(format!("RACENAV_{}_URL", file.to_ascii_uppercase())).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| default.to_string())
}

/// Fetch one of [`EXTRA_LAYERS`] and save it as a set like MPI's (one layer); an empty
/// answer leaves the saved set as it was.
fn extra_layer(c: &reqwest::blocking::Client, file: &str, url: &str, what: &str, out_dir: &Path, cancel: &AtomicBool) -> Result<(PathBuf, usize, Vec<String>)> {
    let feats = layer_features(c, url, true, cancel)?;
    if feats.is_empty() {
        return Err(Error::Http(format!("{what} came back empty")));
    }
    let n = feats.len();
    let path = out_dir.join(format!("{file}.json"));
    let mut notes = Vec::new();
    if let Some(was) = saved_areas(&path).filter(|&was| n * 2 < was) {
        notes.push(format!("{n} areas, far fewer than the {was} last time"));
    }
    let doc = json!({"key": file, "service": url, "fetched": chrono::Utc::now().to_rfc3339(),
        "layers": [{"id": 0, "name": what, "features": {"type": "FeatureCollection", "features": feats}}]});
    let part = out_dir.join(format!("{file}.json.part"));
    std::fs::write(&part, doc.to_string())?;
    std::fs::rename(&part, &path)?;
    Ok((path, n, notes))
}

/// Layers that are never the areas themselves.
const NOT_AREAS: &[&str] = &["coordinat", "point", "label", "annotation", "rohe"];

/// A layer name for matching: lower case, macrons dropped.
fn plain(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .map(|c| match c {
            'ā' => 'a',
            'ē' => 'e',
            'ī' => 'i',
            'ō' => 'o',
            'ū' => 'u',
            c => c,
        })
        .collect()
}

/// A service's leaf layer: id, name, whether it holds points.
pub type ServiceLayer = (i64, String, bool);

/// Which of a service's layers `w` is: by name (the one with the old number if several
/// match), else by its old number when that layer could be it (not points, coordinates,
/// labels...). The flag says it was taken by number.
pub fn pick_layer<'a>(layers: &'a [ServiceLayer], w: &MpiLayer) -> Option<(&'a ServiceLayer, bool)> {
    let usable = |l: &&ServiceLayer| {
        let n = plain(&l.1);
        !l.2 && !NOT_AREAS.iter().any(|x| n.contains(x))
    };
    let named: Vec<&ServiceLayer> = layers.iter().filter(usable).filter(|l| w.words.iter().any(|x| plain(&l.1).contains(x))).collect();
    if let Some(l) = named.iter().find(|l| l.0 == w.id).or(named.first()) {
        return Some((l, false));
    }
    layers.iter().filter(usable).find(|l| l.0 == w.id).map(|l| (l, true))
}

/// Features asked for in one query (their areas can be big).
const BATCH: usize = 50;

fn get_json(c: &reqwest::blocking::Client, url: &str) -> Result<Value> {
    let r = c.get(url).send().map_err(|e| Error::Http(why(&e)))?;
    if !r.status().is_success() {
        return Err(Error::Http(format!("HTTP {} from {url}", r.status().as_u16())));
    }
    let b = r.bytes().map_err(|e| Error::Http(format!("{url}: {e}")))?;
    let v: Value = serde_json::from_slice(&b).map_err(|e| Error::Http(format!("{url}: {e}")))?;
    if let Some(e) = v.get("error") {
        return Err(Error::Http(format!("{url}: {}", e.get("message").and_then(Value::as_str).unwrap_or("error"))));
    }
    Ok(v)
}

/// The leaf layers of a map service: (id, name, holds points).
fn service_layers(c: &reqwest::blocking::Client, base: &str) -> Result<Vec<ServiceLayer>> {
    let v = get_json(c, &format!("{base}/FeatureServer?f=json"))?;
    let mut out = Vec::new();
    for l in v["layers"].as_array().into_iter().flatten() {
        let group = l["subLayerIds"].as_array().is_some_and(|s| !s.is_empty());
        if let (Some(id), false) = (l["id"].as_i64(), group) {
            let points = l["geometryType"].as_str().is_some_and(|g| g.contains("Point"));
            out.push((id, l["name"].as_str().unwrap_or("").to_string(), points));
        }
    }
    Ok(out)
}

fn object_ids(c: &reqwest::blocking::Client, layer_url: &str) -> Result<Vec<i64>> {
    let v = get_json(c, &format!("{layer_url}/query?where=1%3D1&returnIdsOnly=true&f=json"))?;
    let mut ids: Vec<i64> = v["objectIds"].as_array().into_iter().flatten().filter_map(Value::as_i64).collect();
    ids.sort_unstable();
    Ok(ids)
}

/// Esri JSON polygon rings to a GeoJSON geometry: clockwise rings are outer
/// boundaries, anticlockwise ones holes in the outer ring before them.
pub fn esri_to_geojson(g: &Value) -> Value {
    let pts = |r: &Value| -> Vec<[f64; 2]> {
        r.as_array().map(|a| a.iter().filter_map(|p| Some([p.get(0)?.as_f64()?, p.get(1)?.as_f64()?])).collect()).unwrap_or_default()
    };
    if let Some(rings) = g["rings"].as_array() {
        let mut polys: Vec<Vec<Vec<[f64; 2]>>> = Vec::new();
        for r in rings.iter().map(pts).filter(|r| r.len() >= 4) {
            let area: f64 = r.windows(2).map(|w| w[0][0] * w[1][1] - w[1][0] * w[0][1]).sum();
            if area < 0.0 || polys.is_empty() {
                polys.push(vec![r]);
            } else {
                polys.last_mut().unwrap().push(r);
            }
        }
        return json!({"type": "MultiPolygon", "coordinates": polys});
    }
    if let Some(paths) = g["paths"].as_array() {
        return json!({"type": "MultiLineString", "coordinates": paths.iter().map(pts).collect::<Vec<_>>()});
    }
    Value::Null
}

/// Every feature of a layer as GeoJSON (in batches by object id); with
/// `geometry` false, just the attributes.
fn layer_features(c: &reqwest::blocking::Client, layer_url: &str, geometry: bool, cancel: &AtomicBool) -> Result<Vec<Value>> {
    let ids = object_ids(c, layer_url)?;
    let mut out = Vec::with_capacity(ids.len());
    for chunk in ids.chunks(if geometry { BATCH } else { 500 }) {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let list = chunk.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
        if geometry {
            let q = format!("{layer_url}/query?objectIds={list}&outFields=*&returnGeometry=true&outSR=4326&geometryPrecision=7");
            match get_json(c, &format!("{q}&f=geojson")) {
                Ok(v) if v["features"].is_array() && v["type"] == "FeatureCollection" => out.extend(v["features"].as_array().cloned().unwrap_or_default()),
                // older servers: Esri JSON
                _ => {
                    let v = get_json(c, &format!("{q}&f=json"))?;
                    for f in v["features"].as_array().into_iter().flatten() {
                        out.push(json!({"type": "Feature", "properties": f["attributes"], "geometry": esri_to_geojson(&f["geometry"])}));
                    }
                }
            }
        } else {
            let v = get_json(c, &format!("{layer_url}/query?objectIds={list}&outFields=*&returnGeometry=false&f=json"))?;
            out.extend(v["features"].as_array().into_iter().flatten().map(|f| f["attributes"].clone()));
        }
    }
    Ok(out)
}

/// What one MPI download fetched.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct MpiSummary {
    pub files: Vec<String>,
    /// Areas downloaded, over all services.
    pub features: usize,
    /// Services that failed, with why (their last download is kept).
    pub failed: Vec<String>,
    /// Things worth checking in what did come: a layer taken by its number because no
    /// name matched, far fewer areas than last time.
    pub notes: Vec<String>,
    /// Where it came from, when not the sources themselves ("TweedsMarine data").
    pub via: Option<String>,
}

/// Areas in every saved set in `dir/mpi`.
pub fn saved_features(dir: &Path) -> usize {
    std::fs::read_dir(dir.join("mpi")).into_iter().flatten().flatten().filter_map(|e| saved_areas(&e.path())).sum()
}

/// Download MPI's fishing rules into `dir/mpi`. `progress(stage, done, total)` is
/// told the service and how many of its layers are done. A service that fails keeps its
/// last download; it's an error only when nothing could be had.
pub fn mpi(dir: &Path, progress: &(dyn Fn(&str, u64, u64) + Sync), cancel: &AtomicBool) -> Result<MpiSummary> {
    mpi_sets(dir, &[], progress, cancel)
}

/// Every set's file name (`regs`, ..., `reserves`, `farms`: saved as `<name>.json`).
pub fn mpi_set_names() -> Vec<&'static str> {
    MPI_SERVICES.iter().map(|s| s.0).chain(EXTRA_LAYERS.iter().map(|e| e.0)).collect()
}

/// [`mpi`] for only the sets named in `only` (file names, see [`mpi_set_names`]; empty: all),
/// e.g. those TweedsMarine data's copy lacked.
pub fn mpi_sets(dir: &Path, only: &[&str], progress: &(dyn Fn(&str, u64, u64) + Sync), cancel: &AtomicBool) -> Result<MpiSummary> {
    let out_dir = dir.join("mpi");
    std::fs::create_dir_all(&out_dir)?;
    let c = client()?;
    let mut sum = MpiSummary::default();
    let wanted = |f: &str| only.is_empty() || only.contains(&f);
    for (file, key, service, wants, others) in MPI_SERVICES.iter().filter(|s| wanted(s.0)) {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        match mpi_service(&c, file, key, service, wants, *others, &out_dir, progress, cancel) {
            Ok((path, n, notes)) => {
                sum.files.push(path.to_string_lossy().into_owned());
                sum.features += n;
                sum.notes.extend(notes.into_iter().map(|m| format!("{service}: {m}")));
            }
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            Err(e) => {
                let kept = if out_dir.join(format!("{file}.json")).is_file() { " (the earlier download is still used)" } else { "" };
                sum.failed.push(format!("{service}: {e}{kept}"));
            }
        }
    }
    for (file, url, what) in EXTRA_LAYERS.iter().filter(|e| wanted(e.0)) {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        progress(what, 0, 1);
        match extra_layer(&c, file, &extra_url(file, url), what, &out_dir, cancel) {
            Ok((path, n, notes)) => {
                sum.files.push(path.to_string_lossy().into_owned());
                sum.features += n;
                sum.notes.extend(notes.into_iter().map(|m| format!("{what}: {m}")));
            }
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            Err(e) => {
                let kept = if out_dir.join(format!("{file}.json")).is_file() { " (the earlier download is still used)" } else { "" };
                sum.failed.push(format!("{what}: {e}{kept}"));
            }
        }
        progress(what, 1, 1);
    }
    if sum.files.is_empty() {
        return Err(Error::Http(format!("no fishing rules downloaded ({})", sum.failed.join("; "))));
    }
    Ok(sum)
}

/// Areas in a saved set (all its layers), if there is one.
fn saved_areas(path: &Path) -> Option<usize> {
    let v: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    Some(v["layers"].as_array()?.iter().map(|l| l["features"]["features"].as_array().map_or(0, Vec::len)).sum())
}

/// Fetch one service and save it, unless something it must have is missing or came
/// back empty: then the saved set stays as it was and the reason is the error.
#[allow(clippy::too_many_arguments)]
fn mpi_service(
    c: &reqwest::blocking::Client,
    file: &str,
    key: &str,
    service: &str,
    wants: &[MpiLayer],
    others: bool,
    out_dir: &Path,
    progress: &(dyn Fn(&str, u64, u64) + Sync),
    cancel: &AtomicBool,
) -> Result<(PathBuf, usize, Vec<String>)> {
    let base = format!("{}/{service}", mpi_base());
    let all = service_layers(c, &base)?;
    let listed = || all.iter().map(|l| format!("{} \"{}\"", l.0, l.1)).collect::<Vec<_>>().join(", ");
    let mut notes = Vec::new();
    // (id, name, areas wanted, what it is when it must have areas)
    let mut layers: Vec<(i64, String, bool, Option<&str>)> = Vec::new();
    for w in wants {
        let Some(((id, name, _), by_number)) = pick_layer(&all, w) else {
            return Err(Error::Http(format!("no layer for {} any more (layers: {})", w.what, listed())));
        };
        if by_number {
            notes.push(format!("took layer {id} \"{name}\" for {} by its number (no layer name matched): check it", w.what));
        }
        if !layers.iter().any(|l| l.0 == *id) {
            layers.push((*id, name.clone(), w.areas, w.areas.then_some(w.what)));
        }
    }
    if others {
        for (id, name, _) in &all {
            if !layers.iter().any(|l| l.0 == *id) {
                layers.push((*id, name.clone(), false, None));
            }
        }
    }
    layers.sort_by_key(|l| l.0);
    let mut out_layers = Vec::new();
    let mut n = 0;
    for (k, (id, name, areas, must)) in layers.iter().enumerate() {
        progress(service, k as u64, layers.len() as u64);
        let url = format!("{base}/FeatureServer/{id}");
        let feats = layer_features(c, &url, *areas, cancel)?;
        if let (Some(what), true) = (must, feats.is_empty()) {
            return Err(Error::Http(format!("{what} (layer {id} \"{name}\") came back empty")));
        }
        if *areas {
            n += feats.len();
            out_layers.push(json!({"id": id, "name": name, "features": {"type": "FeatureCollection", "features": feats}}));
        } else {
            out_layers.push(json!({"id": id, "name": name, "members": feats}));
        }
    }
    progress(service, layers.len() as u64, layers.len() as u64);
    let path = out_dir.join(format!("{file}.json"));
    if let Some(was) = saved_areas(&path).filter(|&was| n * 2 < was) {
        notes.push(format!("{n} areas, far fewer than the {was} last time"));
    }
    let doc = json!({"key": key, "service": service, "fetched": chrono::Utc::now().to_rfc3339(), "layers": out_layers});
    let part = out_dir.join(format!("{file}.json.part"));
    std::fs::write(&part, doc.to_string())?;
    std::fs::rename(&part, &path)?;
    Ok((path, n, notes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};

    /// A tiny HTTP server answering from `routes` (the first whose key the request path
    /// contains), for as long as the test runs.
    fn serve(routes: Vec<(&'static str, String)>) -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap() <= 2 {
                        break;
                    }
                }
                let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
                let body = routes.iter().find(|(k, _)| path.contains(k)).map(|(_, b)| b.clone());
                let (status, body) = match body {
                    Some(b) => ("200 OK", b),
                    None => ("404 Not Found", "{}".into()),
                };
                let mut s = s;
                let _ = write!(s, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        format!("http://{addr}")
    }

    #[test]
    fn boundary_links_follow_the_page() {
        let html = r#"<h3>New Zealand Territorial Seas</h3>
          <a href="/sites/default/files/2025-06/ShpNZ_0.zip" type="application/zip"><span>New Zealand Territorial Seas shape files</span></a>
          <a href="/sites/default/files/2025-06/RawNZ.zip">New Zealand Territorial Seas raw data</a>
          <a href="/system/files/2024-01/Chatham%20Islands%20shapefile.zip">Chatham Island shape files</a>
          <a href="https://www.linz.govt.nz/sites/default/files/eez_website.zip">New Zealand Exclusive Economic Zone shape files</a>
          <a href="/media/1234/download">Snares Islands / Tini Heke shape files</a>
          <a href="/guidance/marine-information/maritime-boundaries/maritime-boundary-definitions">Definitions</a>"#;
        let l = boundary_links(html, "https://www.linz.govt.nz");
        assert_eq!(
            l,
            vec![
                ("ShpNZ.zip", "https://www.linz.govt.nz/sites/default/files/2025-06/ShpNZ_0.zip".to_string()),
                ("ShpCHA.zip", "https://www.linz.govt.nz/system/files/2024-01/Chatham%20Islands%20shapefile.zip".to_string()),
                ("eez_website.zip", "https://www.linz.govt.nz/sites/default/files/eez_website.zip".to_string()),
                ("ShpSNA.zip", "https://www.linz.govt.nz/media/1234/download".to_string()),
            ]
        );
        assert_eq!(site_of("https://www.linz.govt.nz/guidance/x"), "https://www.linz.govt.nz");
        assert_eq!(site_of("http://127.0.0.1:5/page"), "http://127.0.0.1:5");
    }

    #[test]
    fn boundaries_use_the_page_links_then_the_fixed_ones() {
        let zip = "PK\u{3}\u{4}fake".to_string();
        let page = r#"<a href="/files/2026-01/ShpCHA_0.zip">Chatham Island shape files</a>"#.to_string();
        let base = serve(vec![("/page", page), ("/files/2026-01/ShpCHA_0.zip", zip.clone()), ("/old/ShpNZ.zip", zip)]);
        std::env::set_var("RACENAV_LINZ_MB_PAGE", format!("{base}/page"));
        std::env::set_var("RACENAV_LINZ_MB_URL", format!("{base}/old"));
        std::env::set_var("RACENAV_LINZ_MB_PAUSE_MS", "0");
        let dir = std::env::temp_dir().join(format!("tp-mb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (got, failed) = boundaries(&dir, &|_, _| {}, &AtomicBool::new(false)).unwrap();
        std::env::remove_var("RACENAV_LINZ_MB_PAGE");
        std::env::remove_var("RACENAV_LINZ_MB_URL");
        assert_eq!(got, 2);
        assert!(dir.join("boundaries/ShpCHA.zip").is_file() && dir.join("boundaries/ShpNZ.zip").is_file());
        assert_eq!(failed.len(), BOUNDARY_ZIPS.len() - 2);
        assert!(failed.iter().any(|f| f.starts_with("ShpAUC.zip: HTTP 404")), "{failed:?}");
        let _ = std::fs::remove_dir_all(&dir);

        // LINZ refusing: a web page instead of the zip. Tried again, then after two zips in
        // a row the rest are left; the page's title says what came back; copies we have stay.
        let html = "<html><head><title>Request blocked</title></head><body>slow down</body></html>".to_string();
        let base = serve(vec![("/old/ShpNZ.zip", "PK\u{3}\u{4}fake".to_string()), ("/old/", html)]);
        std::env::set_var("RACENAV_LINZ_MB_PAGE", format!("{base}/nopage"));
        std::env::set_var("RACENAV_LINZ_MB_URL", format!("{base}/old"));
        std::fs::create_dir_all(dir.join("boundaries")).unwrap();
        std::fs::write(dir.join("boundaries/24CZ.zip"), b"PK old").unwrap();
        let (got, failed) = boundaries(&dir, &|_, _| {}, &AtomicBool::new(false)).unwrap();
        for v in ["RACENAV_LINZ_MB_PAGE", "RACENAV_LINZ_MB_URL", "RACENAV_LINZ_MB_PAUSE_MS"] {
            std::env::remove_var(v);
        }
        assert_eq!(got, 1);
        assert!(
            failed[0].starts_with("24CZ.zip: not a zip (a page titled \"Request blocked\")") && failed[0].ends_with("(the earlier copy is still used)"),
            "{failed:?}"
        );
        assert!(failed[1].starts_with("eez_website.zip: not a zip"), "{failed:?}");
        assert!(failed[2].starts_with("ShpAUS-NZ.zip: not tried, LINZ is refusing"), "{failed:?}");
        assert_eq!(failed.len(), BOUNDARY_ZIPS.len() - 1);
        assert_eq!(std::fs::read(dir.join("boundaries/24CZ.zip")).unwrap(), b"PK old");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn page_titles() {
        assert_eq!(page_title(b"<HTML><Title>\n Access  denied </title>").as_deref(), Some("Access denied"));
        assert_eq!(page_title(b"no title here"), None);
    }

    #[test]
    fn esri_rings_become_polygons_with_holes() {
        let g = json!({"rings": [
            [[0.0, 0.0], [0.0, 4.0], [4.0, 4.0], [4.0, 0.0], [0.0, 0.0]],   // clockwise: outer
            [[1.0, 1.0], [2.0, 1.0], [2.0, 2.0], [1.0, 2.0], [1.0, 1.0]],   // anticlockwise: hole
            [[10.0, 0.0], [10.0, 1.0], [11.0, 1.0], [11.0, 0.0], [10.0, 0.0]]
        ]});
        let v = esri_to_geojson(&g);
        assert_eq!(v["type"], "MultiPolygon");
        let c = v["coordinates"].as_array().unwrap();
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].as_array().unwrap().len(), 2);
    }

    #[test]
    fn layers_are_picked_by_name_then_number() {
        let w = want("taiapure", &["taiapure"], 8, true);
        let l = |id: i64, n: &str, p: bool| (id, n.to_string(), p);
        // renumbered: found by name, macron and all
        let a = vec![l(3, "Mataitai Reserve Coordinates", true), l(8, "Rohe Moana", false), l(9, "Taiāpure Areas", false)];
        assert_eq!(pick_layer(&a, &w).map(|(x, n)| (x.0, n)), Some((9, false)));
        // renamed: the old number, reported as such
        let b = vec![l(8, "Local fisheries", false)];
        assert_eq!(pick_layer(&b, &w).map(|(x, n)| (x.0, n)), Some((8, true)));
        // the old number now holds points or coordinates: not taken
        assert!(pick_layer(&[l(8, "Something", true)], &w).is_none());
        assert!(pick_layer(&[l(8, "Taiapure Coordinates", false)], &w).is_none());
    }

    #[test]
    fn downloads_regulations_and_customary_areas() {
        let square = |x: f64| json!({"type": "Polygon", "coordinates": [[[x, -41.0], [x + 0.1, -41.0], [x + 0.1, -40.9], [x, -40.9], [x, -41.0]]]});
        let regs_layers = json!({"layers": [
            {"id": 0, "name": "All Commercial Fishing Regulations", "subLayerIds": null, "geometryType": "esriGeometryPolygon"},
            {"id": 17, "name": "Trawl prohibitions", "subLayerIds": null},
            {"id": 18, "name": "Trawl prohibitions for vessels over 46m", "subLayerIds": null},
            {"id": 30, "name": "A group", "subLayerIds": [17]}
        ]});
        let all = json!({"type": "FeatureCollection", "features": [
            {"type": "Feature", "properties": {"OBJECTID": 1, "Name": "A", "Identifier": "R1", "BottomTrawl": 1}, "geometry": square(173.0)},
            {"type": "Feature", "properties": {"OBJECTID": 2, "Name": "B", "Identifier": "R2", "SetNet": 1}, "geometry": square(174.0)}
        ]});
        let members = json!({"features": [{"attributes": {"OBJECTID": 7, "Name": "A", "Identifier": "R1"}}]});
        // customary, renumbered since: found by name (the points layer and rohe moana left
        // out), from a server that only does Esri JSON
        let cust_layers = json!({"layers": [
            {"id": 2, "name": "Mataitai Reserves", "geometryType": "esriGeometryPolygon"},
            {"id": 3, "name": "Mataitai Reserve Coordinates", "geometryType": "esriGeometryPoint"},
            {"id": 6, "name": "S186 Temporary Closures"},
            {"id": 8, "name": "Rohe Moana"},
            {"id": 9, "name": "Taiāpure"}
        ]});
        let cust = |oid: i64| json!({"features": [{"attributes": {"OBJECTID": oid, "Name": "M"}, "geometry": {"rings": [[[173.0, -41.0], [173.0, -40.9], [173.1, -40.9], [173.0, -41.0]]]}}]});
        let cust_routes = |without_taiapure: bool| {
            let mut v = vec![("Customary_Restrictions/FeatureServer?f=json", cust_layers.to_string())];
            for (layer, oid) in [("2", 5), ("6", 6), ("9", 7)] {
                let ids = if without_taiapure && layer == "9" { json!({"objectIds": []}) } else { json!({"objectIds": [oid]}) };
                let q: &'static str = Box::leak(format!("Customary_Restrictions/FeatureServer/{layer}/query?where").into_boxed_str());
                let g: &'static str = Box::leak(format!("Customary_Restrictions/FeatureServer/{layer}/query?objectIds={oid}&outFields=*&returnGeometry=true&outSR=4326&geometryPrecision=7&f=json").into_boxed_str());
                v.push((q, ids.to_string()));
                v.push((g, cust(oid).to_string()));
            }
            v
        };
        let regs_routes = || {
            vec![
                ("CommercialFishing/FeatureServer?f=json", regs_layers.to_string()),
                ("CommercialFishing/FeatureServer/0/query?where", json!({"objectIds": [2, 1]}).to_string()),
                ("CommercialFishing/FeatureServer/0/query?objectIds=1,2", all.to_string()),
                ("CommercialFishing/FeatureServer/17/query?where", json!({"objectIds": [7]}).to_string()),
                ("CommercialFishing/FeatureServer/17/query?objectIds=7", members.to_string()),
                ("CommercialFishing/FeatureServer/18/query?where", json!({"objectIds": [7]}).to_string()),
                ("CommercialFishing/FeatureServer/18/query?objectIds=7", members.to_string()),
            ]
        };
        let dir = std::env::temp_dir().join(format!("tp_mpi_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);

        let mut routes = regs_routes();
        routes.extend(cust_routes(false));
        // DOC's marine reserves (GeoJSON); MPI's marine farms aren't on the fake server
        let reserve = json!({"type": "FeatureCollection", "features": [{"type": "Feature", "properties": {"OBJECTID": 11, "Name": "Tonga Island Marine Reserve"}, "geometry": square(173.0)}]});
        routes.push(("DOC_Marine_Reserves/FeatureServer/0/query?where", json!({"objectIds": [11]}).to_string()));
        routes.push(("DOC_Marine_Reserves/FeatureServer/0/query?objectIds=11", reserve.to_string()));
        let base = serve(routes);
        std::env::set_var("RACENAV_RESERVES_URL", format!("{base}/DOC_Marine_Reserves/FeatureServer/0"));
        std::env::set_var("RACENAV_FARMS_URL", format!("{base}/Farms_Not_Here/MapServer/0"));
        std::env::set_var("RACENAV_MPI_URL", base);
        let sum = mpi(&dir, &|_, _, _| {}, &AtomicBool::new(false)).unwrap();
        assert_eq!(sum.files.len(), 3, "{sum:?}");
        assert_eq!(sum.features, 6);
        assert_eq!(sum.failed.len(), 4, "the services the fake server doesn't have, and the farms");
        assert!(sum.failed.iter().any(|f| f.starts_with("MPI marine farms")), "{sum:?}");
        let res: Value = serde_json::from_slice(&std::fs::read(dir.join("mpi/reserves.json")).unwrap()).unwrap();
        assert_eq!(res["key"], "reserves");
        assert_eq!(res["layers"][0]["features"]["features"][0]["properties"]["Name"], "Tonga Island Marine Reserve");
        assert_eq!(saved_features(&dir), 6);
        assert!(sum.notes.is_empty(), "{sum:?}");
        let regs: Value = serde_json::from_slice(&std::fs::read(dir.join("mpi/regs.json")).unwrap()).unwrap();
        assert_eq!(regs["key"], "regs");
        let ls = regs["layers"].as_array().unwrap();
        assert_eq!(ls.len(), 3, "the group layer is skipped");
        assert_eq!(ls[0]["features"]["features"].as_array().unwrap().len(), 2);
        assert_eq!(ls[1]["members"][0]["Identifier"], "R1");
        let cust: Value = serde_json::from_slice(&std::fs::read(dir.join("mpi/customary.json")).unwrap()).unwrap();
        let ids: Vec<i64> = cust["layers"].as_array().unwrap().iter().map(|l| l["id"].as_i64().unwrap()).collect();
        assert_eq!(ids, vec![2, 6, 9]);
        assert_eq!(cust["layers"][0]["features"]["features"][0]["geometry"]["type"], "MultiPolygon");

        // next time the taiāpure come back empty: the saved set stays as it was
        let before = std::fs::read(dir.join("mpi/customary.json")).unwrap();
        let mut routes = regs_routes();
        routes.extend(cust_routes(true));
        let base = serve(routes);
        std::env::set_var("RACENAV_RESERVES_URL", format!("{base}/Not_Here/FeatureServer/0"));
        std::env::set_var("RACENAV_FARMS_URL", format!("{base}/Not_Here/MapServer/0"));
        std::env::set_var("RACENAV_MPI_URL", base);
        let sum = mpi(&dir, &|_, _, _| {}, &AtomicBool::new(false)).unwrap();
        for v in ["RACENAV_MPI_URL", "RACENAV_RESERVES_URL", "RACENAV_FARMS_URL"] {
            std::env::remove_var(v);
        }
        assert!(dir.join("mpi/reserves.json").is_file(), "the reserves from last time are kept");
        let f = sum.failed.iter().find(|f| f.starts_with("Marine_Customary_Restrictions")).expect("customary failed");
        assert!(f.contains("taiapure") && f.contains("came back empty") && f.contains("earlier download is still used"), "{f}");
        assert_eq!(std::fs::read(dir.join("mpi/customary.json")).unwrap(), before);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
