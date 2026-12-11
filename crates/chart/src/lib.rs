//! Chart data for racenav.
//!
//! Opens a folder of LINZ GeoPackages (zipped or not) and serves them as
//! Mapbox Vector Tiles, so MapLibre can draw them with no internet:
//!
//! | MVT layer | Source | Properties |
//! | --- | --- | --- |
//! | `land`   | NZ Coastlines and Islands Polygons (Topo 1:50k) | – |
//! | `depare` | Depth area polygons (Hydro), all scale bands | `drval1`, `drval2` (m), `band` |
//! | `depcnt` | Depth contour polylines (Hydro) | `valdco` (m), `band`, `sh` (DRVAL1 of the shallower depth area it bounds, m) |
//! | `soundg` | Sounding points (Hydro) | `depth` (m), `band` |
//!
//! `band` runs from 1 (1:1.5M and smaller) to 5 (1:4k–1:22k). Each band only
//! appears from its own minimum zoom, coarse bands are drawn first, and
//! soundings and contours come from the finest band that has data in a tile.
//!
//! World land outside the LINZ coverage comes from GSHHG (see [`coast`]),
//! drawn into the same `land` layer at a resolution to suit the zoom.
//!
//! LINZ data: CC BY 4.0. GSHHG: LGPL. Not for navigation.

pub mod bathy;
pub mod clip;
pub mod coast;
pub mod cog;
pub mod depthpack;
pub mod enc;
pub mod features;
pub mod geom;
pub mod gpkgw;
pub mod hires;
pub mod lerc;
pub mod marine;
pub mod mvt;
pub mod nzbathy;
pub mod remote;
pub mod s52;
pub mod s57;
pub mod shp;
pub mod tidal;
pub use features::{Clearance, FeatureInfo};

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use clip::{clip_line, clip_ring, quantise, signed_area, simplify, Rect};
use geom::{parse_gpkg, Geom};
use mvt::{Layer, TileGeom, Value, EXTENT};
use rusqlite::Connection;

#[derive(Debug, thiserror::Error)]
pub enum ChartError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("sqlite: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("zip: {0}")]
    Zip(#[from] zip::result::ZipError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Land,
    /// GSHHG world land; `band` 1..5 = crude, low, intermediate, high, full.
    WorldLand,
    /// GSHHG coastline lines (same bands).
    WorldCoast,
    DepthArea,
    Contour,
    Sounding,
    /// Another LINZ hydrographic layer (lights, buoys, rocks, areas...): see [`s57`].
    Feature,
    /// World depth bands where there is no chart: band 0 = Natural Earth (light, small scales), 1 = Natural Earth, 2 = ETOPO area. See [`bathy`].
    WorldDepth,
    /// World depth contours (ETOPO areas).
    WorldContour,
    /// Where a band has chart data (S-57 M_COVR): a finer band's coverage
    /// replaces the coarser bands' features inside it.
    Coverage,
    /// Inland water: lakes and wide rivers (LINZ Topo50 lake and river polygons,
    /// and the hydrographic charts' lake and river areas). Cut out of the Topo50
    /// land, so the charted depths, or plain water, show through.
    Lake,
    /// Maritime boundary lines (territorial sea, contiguous zone, EEZ): see [`marine`].
    Boundary,
    /// Fishing rule areas (MPI), cut into pieces: see [`marine`].
    Rule,
    /// Outlines of the fishing rule areas.
    RuleLine,
    /// Fisheries management and statistical area outlines (MPI).
    FishArea,
    /// A chart's own land (LINZ hydrographic LNDARE): not drawn as land (Topo50 is), but
    /// in the land colour under the chart's depth areas, so a "no depth charted" gap
    /// doesn't show as water where the chart has land.
    ChartLand,
    /// Unsurveyed areas (S-57 UNSARE): the S-52 no-data colour and pattern.
    Unsurveyed,
}

#[derive(Debug, Clone)]
pub struct TableInfo {
    pub file: PathBuf,
    pub table: String,
    pub kind: Kind,
    /// 0 = land, 1 (smallest scale) .. 5 (largest scale).
    pub band: u8,
    pub rows: i64,
    /// For `Kind::Feature`: the S-57 class.
    pub class: Option<&'static s57::FeatureClass>,
    /// Column names (lower case).
    cols: Vec<String>,
    db: usize,
    rtree: String,
    pk: String,
    /// Extent of the table's rows [w, s, e, n], so tiles elsewhere skip it without a query
    /// (thousands of ENC cells each bring their own tables).
    pub bounds: [f64; 4],
}

impl TableInfo {
    /// Whether the table may have rows in `b` (or its copy shifted by 360°).
    pub(crate) fn touches(&self, b: [f64; 4]) -> bool {
        let t = self.bounds;
        wrap_shifts(b).iter().any(|s| t[0] <= b[2] + s && t[2] >= b[0] + s && t[1] <= b[3] && t[3] >= b[1])
    }
}

/// Minimum zoom at which a band is drawn.
pub fn band_minzoom(band: u8) -> u8 {
    match band {
        0 => 6,
        1 => 0,
        2 => 7,
        3 => 9,
        4 => 11,
        5 => 13,
        _ => 14,
    }
}

/// How many zooms before its usual start a band is drawn where no smaller-scale chart
/// covers the place (as an ECDIS shows the best chart available, underscaled): an ENC
/// area with only harbour cells, say, still shows its land and depths zoomed out.
const UNDERSCALE: u8 = 4;
/// The same where a smaller-scale chart covers the whole tile: the larger-scale chart
/// still starts a little before its own scale.
const UNDERSCALE_COVERED: u8 = 2;
/// How many zooms before its usual start an ENC band's depth areas, lakes and land are
/// drawn (its "skin"). A small-scale ENC often charts a lake or river as plain land (Lake
/// Champlain in NOAA's overview cells), or covers a place without saying what is there;
/// a coarser band's land is cut away where a finer band has coverage, so the finer band's
/// skin has to be there to fill the hole. NOAA's charts needed six zooms; with LINZ's ENCs
/// two look right (Chris compared 2, 3 and 6 round Tasman Bay, the Sounds and Cook Strait,
/// 11 Dec 2026), and six put thousands of harbour depth areas in every zoom 7–9 tile (200–420
/// KB each). TWEEDPLOT_SKIN_EARLY still overrides it (see `skin_early_enc`).
const SKIN_EARLY_ENC: u8 = 2;
/// [`SKIN_EARLY_ENC`], or TWEEDPLOT_SKIN_EARLY (0–6) to try another number of zooms: fewer
/// makes the small-scale tiles lighter (thousands of the finer charts' depth areas at zoom 7–9),
/// at the risk of a coarse chart's land showing where a finer one charts water.
fn skin_early_enc() -> u8 {
    static N: std::sync::OnceLock<u8> = std::sync::OnceLock::new();
    *N.get_or_init(|| {
        let n = std::env::var("TWEEDPLOT_SKIN_EARLY").ok().and_then(|v| v.trim().parse::<u8>().ok()).filter(|n| *n <= 6);
        if let Some(n) = n {
            log(&format!("charts: ENC skin drawn {n} zooms early (TWEEDPLOT_SKIN_EARLY)"));
        }
        n.unwrap_or(SKIN_EARLY_ENC)
    })
}

/// The same for LINZ open data, whose land comes from Topo50 (with its lakes cut out) and
/// whose bands are complete: drawing them early only costs time.
const SKIN_EARLY: u8 = 2;

/// From this zoom, world land is cut where the charts have water (see `render`): only for chart
/// bands without coverage polygons, as world land is cut out of the charts' coverage instead.
const WORLD_CUT_ZOOM: u8 = 7;
/// From this zoom, the world land and coastline are cut out of the coverage of the charts drawn
/// (an ENC's own land and depth areas cover all of its coverage, S-57's "skin of the earth").
/// Before, GSHHG land lay over the charts' harbours and inlets below zoom 7, and the map
/// stretched those tiles over the water while the next zoom's were drawn.
const COVER_CUT_ZOOM: u8 = 2;

fn band_visible(z: u8, band: u8, start: u8, skin_early: Option<u8>) -> bool {
    z >= start || skin_early.is_some_and(|e| z.saturating_add(e) >= band_minzoom(band))
}

/// Drawn tiles kept for drawing again, to [`TILE_BUDGET`] bytes (oldest used dropped first). A
/// count alone (it was 2048 tiles) let dense S-52 tiles of 50–200 KB take several hundred MB.
#[derive(Default)]
struct TileCache {
    tiles: Option<lru::LruCache<(u8, u32, u32), Arc<Vec<u8>>>>,
    bytes: usize,
}
const TILE_BUDGET: usize = 160 * 1024 * 1024;
/// At most this many tiles whatever their size (empty sea is a few bytes a tile).
const TILE_MAX: usize = 8192;

impl TileCache {
    fn get(&mut self, k: (u8, u32, u32)) -> Option<Arc<Vec<u8>>> {
        self.tiles.as_mut()?.get(&k).cloned()
    }
    fn put(&mut self, k: (u8, u32, u32), t: Arc<Vec<u8>>) {
        let tiles = self.tiles.get_or_insert_with(lru::LruCache::unbounded);
        self.bytes += t.len();
        if let Some(old) = tiles.put(k, t) {
            self.bytes -= old.len();
        }
        while (self.bytes > TILE_BUDGET || tiles.len() > TILE_MAX) && tiles.len() > 1 {
            match tiles.pop_lru() {
                Some((_, old)) => self.bytes -= old.len(),
                None => break,
            }
        }
    }
    fn clear(&mut self) {
        self.tiles = None;
        self.bytes = 0;
    }
}

pub struct ChartStore {
    pub(crate) dbs: Vec<remote::Db>,
    pub tables: Vec<TableInfo>,
    cache: Mutex<TileCache>,
    /// Moves on each time the cache is cleared: a tile that started drawing before a clear
    /// (with the old symbols, or before the IHO portrayal was ready) isn't put back in the
    /// cache after it, where it would be served for the rest of the session.
    cache_epoch: std::sync::atomic::AtomicU64,
    /// Coverage polygons of each band and their spatial index, loaded on first use.
    coverage: std::sync::OnceLock<features::CoverageIndex>,
    /// Per feature table: its median SCAMIN (when its features usually start to show).
    scamin_median: Mutex<std::collections::HashMap<usize, Arc<std::sync::OnceLock<Option<f64>>>>>,
    /// The IHO portrayal, when on (see [`s52`]).
    pub(crate) s52: std::sync::RwLock<Option<Arc<s52::S52>>>,
}

/// NZ mainland area covered by LINZ Topo50 land: GSHHG polygons wholly inside
/// it are left out where Topo50 is drawn, so coastlines aren't doubled.
const TOPO50_AREA: [f64; 4] = [166.0, -47.6, 179.0, -34.0];
/// The Chatham Islands (also in Topo50), in both longitude frames.
const CHATHAMS: [[f64; 4]; 2] = [[-177.2, -44.7, -175.5, -43.3], [182.8, -44.7, 184.5, -43.3]];

fn inside(b: [f64; 4], area: [f64; 4]) -> bool {
    let i = |a: [f64; 4]| b[0] >= a[0] && b[1] >= a[1] && b[2] <= a[2] && b[3] <= a[3];
    i(area) || (area == TOPO50_AREA && CHATHAMS.iter().any(|c| i(*c)))
}

impl ChartStore {
    /// Open every LINZ GeoPackage in `dir`. Zip files are unpacked once into `dir/.unzipped`.
    pub fn open_dir(dir: impl AsRef<Path>) -> Result<Self, ChartError> {
        Self::open_dirs(&[dir.as_ref().to_path_buf()])
    }

    /// Open the chart data in several folders (LINZ GeoPackages and zips, GSHHG
    /// shapefiles). Missing folders are skipped.
    pub fn open_dirs(dirs: &[PathBuf]) -> Result<Self, ChartError> {
        Self::open_dirs_with(dirs, &mut |_, _| {})
    }

    /// [`open_dirs`](Self::open_dirs), telling `progress(files opened, files)` as it goes.
    pub fn open_dirs_with(dirs: &[PathBuf], progress: &mut (dyn FnMut(usize, usize) + Send)) -> Result<Self, ChartError> {
        Self::open_dirs_with_extra_gpkgs(dirs, &[], progress)
    }

    /// Open chart directories plus GeoPackages already prepared by another caller.
    pub fn open_dirs_with_extra_gpkgs(dirs: &[PathBuf], extra_gpkgs: &[PathBuf], progress: &mut (dyn FnMut(usize, usize) + Send)) -> Result<Self, ChartError> {
        let t0 = std::time::Instant::now();
        let mut gpkgs: Vec<PathBuf> = Vec::new();
        for dir in dirs.iter().filter(|d| d.is_dir()) {
            let step = |what: &str, t: &mut std::time::Instant| {
                let s = t.elapsed().as_secs_f64();
                if s >= 0.3 {
                    log(&format!("charts: {} in {}: {s:.1} s", what, dir.display()));
                }
                *t = std::time::Instant::now();
            };
            let mut tt = std::time::Instant::now();
            let unz = dir.join(".unzipped");
            for e in std::fs::read_dir(dir)? {
                let p = e?.path();
                let name = p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
                match p.extension().and_then(|s| s.to_str()).map(str::to_ascii_lowercase).as_deref() {
                    // a file waiting to be deleted (`<file>.deleted` beside it): left out
                    Some("gpkg") if !deleted_marker(&p).exists() => gpkgs.push(p),
                    Some("zip") if !name.starts_with("gshhg") => gpkgs.extend(unzip_gpkgs(&p, &unz)?),
                    _ => {}
                }
            }
            step("listing and unzipping", &mut tt);
            // S-57 ENC cells anywhere below, converted once into dir/.enc
            gpkgs.extend(enc::ensure_gpkgs(dir));
            step("looking for ENC cells", &mut tt);
            if let Some(g) = coast::ensure_gpkg(dir, &unz)? {
                gpkgs.push(g);
            }
            step("world coastline", &mut tt);
            // maritime boundaries and fishing rules from their downloads; a broken
            // download mustn't stop the charts opening
            match marine::ensure_gpkgs(dir, &unz) {
                Ok(v) => gpkgs.extend(v),
                Err(e) => log(&format!("charts: maritime boundaries / fishing rules: {e}")),
            }
            step("maritime boundaries and fishing rules", &mut tt);
            if unz.is_dir() {
                for e in std::fs::read_dir(&unz)? {
                    let p = e?.path();
                    if p.extension().is_some_and(|x| x == "gpkg") && !gpkgs.contains(&p) {
                        gpkgs.push(p);
                    }
                }
            }
        }
        gpkgs.extend_from_slice(extra_gpkgs);
        gpkgs.sort();
        gpkgs.dedup_by(|a, b| a.file_name() == b.file_name());

        let mut dbs = Vec::new();
        let mut tables = Vec::new();
        let n_files = gpkgs.len();
        log(&format!("charts: opening {n_files} files ({:.1} s finding them)", t0.elapsed().as_secs_f64()));
        // open the files in parallel (thousands of ENC cells), keep their order
        use rayon::prelude::*;
        let done = std::sync::atomic::AtomicUsize::new(0);
        let progress = std::sync::Mutex::new(progress);
        let opened: Vec<Option<(Connection, Vec<TableInfo>)>> = gpkgs
            .par_iter()
            .map(|path| {
                let k = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if k.is_multiple_of(50) {
                    (progress.lock().unwrap_or_else(|e| e.into_inner()))(k, n_files);
                }
                let t = std::time::Instant::now();
                let r = match open_gpkg(path) {
                    Ok(v) => v,
                    Err(e) => {
                        log(&format!("charts: {}: {e}", path.display()));
                        None
                    }
                };
                let secs = t.elapsed().as_secs_f64();
                if secs >= 0.5 {
                    log(&format!("charts: slow to open ({secs:.1} s): {}", path.display()));
                }
                r
            })
            .collect();
        let progress = progress.into_inner().unwrap();
        for (conn, ts) in opened.into_iter().flatten() {
            let db = dbs.len();
            tables.extend(ts.into_iter().map(|mut t| {
                t.db = db;
                t
            }));
            dbs.push(remote::Db::Local(Mutex::new(conn)));
        }
        log(&format!("charts: {} tables from {n_files} files open in {:.1} s", tables.len(), t0.elapsed().as_secs_f64()));
        progress(n_files, n_files);
        Ok(Self {
            dbs,
            tables,
            cache: Mutex::new(TileCache::default()),
            cache_epoch: std::sync::atomic::AtomicU64::new(0),
            coverage: std::sync::OnceLock::new(),
            scamin_median: Mutex::new(std::collections::HashMap::new()),
            s52: std::sync::RwLock::new(None),
        })
    }

    /// Encoded MVT tile (possibly empty).
    pub fn tile(&self, z: u8, x: u32, y: u32) -> Arc<Vec<u8>> {
        self.try_tile(z, x, y).unwrap_or_default()
    }

    /// [`tile`](Self::tile), or None if drawing it failed (a bug: the panic is reported
    /// on the terminal with the tile, and nothing is cached, so it is tried again).
    pub fn try_tile(&self, z: u8, x: u32, y: u32) -> Option<Arc<Vec<u8>>> {
        if let Some(t) = self.cache.lock().unwrap_or_else(|e| e.into_inner()).get((z, x, y)) {
            return Some(t.clone());
        }
        // TWEEDPLOT_TILE_LOG=1: each tile as it starts and how long it took (finding a tile
        // that crashes or is slow)
        let log = std::env::var_os("TWEEDPLOT_TILE_LOG").is_some();
        let epoch = self.cache_epoch.load(std::sync::atomic::Ordering::SeqCst);
        let t0 = std::time::Instant::now();
        if log {
            eprintln!("tile {z}/{x}/{y} …");
        }
        let drawn = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.render(z, x, y)));
        let t = match drawn {
            Ok(t) => Arc::new(t),
            Err(e) => {
                let why = e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default();
                eprintln!("charts: tile {z}/{x}/{y} failed after {:.0} ms: {why}", t0.elapsed().as_secs_f64() * 1000.0);
                return None;
            }
        };
        if log {
            eprintln!("tile {z}/{x}/{y} {} bytes {:.0} ms", t.len(), t0.elapsed().as_secs_f64() * 1000.0);
        }
        {
            // kept only if nothing cleared the cache while it was drawn (checked under the lock
            // clear_cache takes, so a clear can't slip in between the check and the put)
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            if self.cache_epoch.load(std::sync::atomic::Ordering::SeqCst) == epoch {
                cache.put((z, x, y), t.clone());
            }
        }
        Some(t)
    }

    /// Forget the rendered tiles (after a drawing setting changes, or the IHO portrayal is ready).
    pub fn clear_cache(&self) {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        self.cache_epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        cache.clear();
    }

    /// Build the shared spatial data needed by tile rendering before serving tiles.
    pub fn prepare(&self) {
        self.prepare_with_progress(&mut |_, _| {});
    }

    /// Build render indexes while reporting coverage tables processed.
    pub fn prepare_with_progress(&self, progress: &mut dyn FnMut(usize, usize)) {
        let _ = self.coverage_with_progress(progress);
    }

    /// The zoom each band starts at in `bbox`: its usual zoom, or earlier where no
    /// smaller-scale band's coverage reaches (see [`UNDERSCALE`]).
    pub(crate) fn band_starts(&self, bbox: [f64; 4]) -> [u8; 8] {
        let mut out = [0u8; 8];
        let cov = self.coverage();
        let tile_rect = geo::Rect::new(geo::coord! { x: bbox[0], y: bbox[1] }, geo::coord! { x: bbox[2], y: bbox[3] });
        for (band, o) in out.iter_mut().enumerate() {
            let m = band_minzoom(band as u8);
            // a smaller-scale chart whose coverage takes in the whole tile: then this band
            // starts only a little early (UNDERSCALE_COVERED), elsewhere well early. Partly
            // covered tiles count as uncovered, so a large-scale chart fills the gaps a
            // small-scale one leaves (Oneida Lake beyond the edge of a 1:700,000 cell)
            let coarser = band <= 1
                || cov.intersecting(bbox).any(|(b, bb, poly)| {
                    use geo::Contains;
                    (*b as usize) < band && *b >= 1 && bb[0] <= bbox[0] && bb[2] >= bbox[2] && bb[1] <= bbox[1] && bb[3] >= bbox[3] && poly.contains(&tile_rect)
                });
            *o = if band <= 1 {
                m
            } else if coarser {
                m.saturating_sub(UNDERSCALE_COVERED)
            } else {
                m.saturating_sub(UNDERSCALE)
            };
        }
        out
    }

    fn render(&self, z: u8, x: u32, y: u32) -> Vec<u8> {
        // how long each part of a slow tile took (TWEEDPLOT_TILE_LOG=1: every tile), for the log
        let t0 = std::time::Instant::now();
        let mut phases: Vec<(&str, u128)> = Vec::new();
        let mut mark = |name: &'static str, at: &mut std::time::Instant| {
            phases.push((name, at.elapsed().as_millis()));
            *at = std::time::Instant::now();
        };
        let mut at = t0;
        let tp = TileProj::new(z, x, y);
        let bbox = tp.lonlat_bbox(BUFFER);
        // the tile and well beyond its buffer: big lines and areas are cut to it before they are
        // cut against chart coverage (features::clip_big)
        let wide = {
            let (mx, my) = ((bbox[2] - bbox[0]) * 0.1, (bbox[3] - bbox[1]) * 0.1);
            clip::Rect { x0: bbox[0] - mx, y0: bbox[1] - my, x1: bbox[2] + mx, y1: bbox[3] + my }
        };
        let mut land = Layer::new("land");
        let mut wland = Layer::new("wland");
        let mut depare = Layer::new("depare");
        let mut depcnt = Layer::new("depcnt");
        let mut soundg = Layer::new("soundg");
        let mut wdepth = Layer::new("wdepth");
        let mut wdcnt = Layer::new("wdcnt");

        // World depths (under the charts): Natural Earth everywhere (a lighter copy below
        // zoom 4), ETOPO areas from zoom 4.
        let has_lo = self.tables.iter().any(|t| t.kind == Kind::WorldDepth && t.band == 0);
        let mut wd: Vec<&TableInfo> = self
            .tables
            .iter()
            .filter(|t| {
                t.kind == Kind::WorldDepth
                    && if t.band == 0 {
                        z < 4
                    } else if t.band == 1 {
                        z >= 4 || !has_lo
                    } else {
                        z >= 4
                    }
            })
            .collect();
        wd.sort_by_key(|t| t.band);
        for t in wd {
            self.query(t, bbox, &["depth"], |vals, g| {
                if let Some(tg) = tp.polygons(&g) {
                    wdepth.add(&tg, &[("d", Value::F64(vals[0].unwrap_or(0.0))), ("src", Value::UInt(t.band as u64))]);
                }
            });
        }
        if z >= 7 {
            for t in self.tables.iter().filter(|t| t.kind == Kind::WorldContour) {
                self.query(t, bbox, &["depth"], |vals, g| {
                    if let Some(tg) = tp.lines(&g) {
                        wdcnt.add(&tg, &[("d", Value::F64(vals[0].unwrap_or(0.0)))]);
                    }
                });
            }
        }
        let starts = self.band_starts(bbox);
        let start = |b: u8| {
            if b == 0 {
                band_minzoom(0)
            } else {
                starts[(b as usize).min(7)]
            }
        };
        // the "skin" (depth areas, lakes, land) of every chart band is drawn before its
        // features (SKIN_EARLY_ENC zooms for ENCs, SKIN_EARLY for LINZ open data), whatever
        // covers the place: where a small-scale chart doesn't chart a lake or river as water
        // (or covers a place without saying what is there), the larger-scale chart's land
        // and water show instead of none
        let skin = |t: &TableInfo| {
            (matches!(t.kind, Kind::DepthArea | Kind::Lake | Kind::Land | Kind::ChartLand | Kind::Unsurveyed) && t.band > 0).then(|| {
                if t.table.contains("_enc_b") {
                    skin_early_enc()
                } else {
                    SKIN_EARLY
                }
            })
        };
        let mut bands: Vec<&TableInfo> = self.tables.iter().filter(|t| band_visible(z, t.band, start(t.band), skin(t))).collect();
        bands.sort_by_key(|t| t.band);
        // a plugin's tables (encrypted charts) that this tile reads, fetched in one request
        let _prefetched = self.has_remote().then(|| {
            let mut ahead: Vec<&TableInfo> = bands
                .iter()
                .copied()
                .filter(|t| matches!(t.kind, Kind::DepthArea | Kind::Land | Kind::ChartLand | Kind::Unsurveyed | Kind::Contour | Kind::Sounding))
                .collect();
            ahead.extend(self.tables.iter().filter(|t| t.kind == Kind::Lake));
            ahead.extend(self.feature_tables(z, bbox, &starts).into_iter().map(|(_, t)| t));
            self.prefetch(&ahead, bbox)
        });
        mark("plugin", &mut at);

        // chart water that world land gives way to (from WORLD_CUT_ZOOM), for the bands whose
        // coverage isn't known (they have no coverage polygons); the others cut it by coverage
        let mut chart_water: Vec<Vec<[i32; 2]>> = Vec::new();
        let uncovered: Vec<u8> = {
            let cov = &self.coverage().polygons;
            let mut v: Vec<u8> =
                bands.iter().filter(|t| t.kind == Kind::DepthArea && t.band > 0 && !cov.iter().any(|(b, _, _)| *b == t.band)).map(|t| t.band).collect();
            v.sort();
            v.dedup();
            v
        };
        let want_water = |band: u8| z >= WORLD_CUT_ZOOM && uncovered.contains(&band);
        // the depth areas charted here, kept to find the water each side of a contour
        // (S-52 DEPCNT02: the safety contour is the contour between a depth area shallower
        // than the chosen value and one at least as deep, whatever the chart's values)
        let mut areas = DepthSides::default();
        // Depth areas: every visible band, coarse first.
        for t in bands.iter().filter(|t| t.kind == Kind::DepthArea) {
            self.query(t, bbox, &["drval1", "drval2"], |vals, g| {
                if let (Some(d1), Geom::Polygons(p)) = (vals[0], &g) {
                    areas.add(t.band, d1, vals[1], p);
                }
                if let Some(tg) = tp.polygons(&g) {
                    if want_water(t.band) {
                        if let TileGeom::Rings(r) = &tg {
                            chart_water.extend(r.iter().cloned());
                        }
                    }
                    let mut props = vec![("band", Value::UInt(t.band as u64))];
                    if t.table.to_ascii_lowercase().contains("dredged") {
                        props.push(("dredged", Value::UInt(1)));
                    }
                    for (k, v) in [("drval1", vals[0]), ("drval2", vals[1])] {
                        if let Some(v) = v {
                            props.push((k, Value::F64(v)));
                        }
                    }
                    depare.add(&tg, &props);
                }
            });
        }
        // Inside a chart's coverage, under its own depth areas but over the coarser charts': a
        // "gap" fill. Where the chart charts nothing (its land, which the Topo50 land drawn
        // instead doesn't cover, where the two coastlines differ), that shows rather than a
        // coarser chart's depth for the place (a drying bank from a 1:1.35M chart in a
        // channel). Drawn as very shallow: no depth is charted there.
        let mut gap_bands: Vec<u8> = bands.iter().filter(|t| t.kind == Kind::DepthArea && t.band >= 2).map(|t| t.band).collect();
        gap_bands.sort();
        gap_bands.dedup();
        for b in gap_bands {
            let Some(mp) = self.cover_in(&[b], bbox) else { continue };
            let ring = |l: &geo::LineString<f64>| -> geom::Ring { l.coords().map(|c| [c.x, c.y]).collect() };
            let polys: Vec<Vec<geom::Ring>> =
                mp.0.iter().map(|p| std::iter::once(ring(p.exterior())).chain(p.interiors().iter().map(ring)).collect()).collect();
            if let Some(tg) = tp.polygons(&Geom::Polygons(polys)) {
                depare.add(&tg, &[("band", Value::UInt(b as u64)), ("gap", Value::UInt(1)), ("sk", Value::F64(b as f64 - 0.5))]);
            }
        }
        // The chart's own land over that gap, in the land colour: where the chart has land and
        // Topo50 has water (their coastlines differ), the place shows as land, not as a
        // sliver of "very shallow" between the land and a drying bank.
        // (Not over the lakes and rivers Topo50 has: a small-scale chart takes them in as land,
        // and they would show its land colour through the holes in the Topo50 land.)
        let mut inland: Option<Vec<Vec<[i32; 2]>>> = None;
        for t in bands.iter().filter(|t| t.kind == Kind::ChartLand) {
            let mut rings: Vec<Vec<[i32; 2]>> = Vec::new();
            self.query(t, bbox, &[], |_, g| {
                if let Some(TileGeom::Rings(r)) = tp.polygons(&g) {
                    rings.extend(r);
                }
            });
            if rings.is_empty() {
                continue;
            }
            let water = inland.get_or_insert_with(|| {
                let mut w = Vec::new();
                for lt in self.tables.iter().filter(|lt| lt.kind == Kind::Lake && !lt.table.contains("_enc_b")) {
                    self.query(lt, bbox, &[], |_, g| {
                        if let Some(TileGeom::Rings(r)) = tp.polygons(&g) {
                            w.extend(r);
                        }
                    });
                }
                w
            });
            let rings = if water.is_empty() { rings } else { cut_water(rings, water.clone()) };
            if !rings.is_empty() {
                depare
                    .add(&TileGeom::Rings(rings), &[("band", Value::UInt(t.band as u64)), ("land", Value::UInt(1)), ("sk", Value::F64(t.band as f64 - 0.25))]);
            }
        }
        // Unsurveyed areas: the no-data colour over the band's depth areas (sk), under a
        // finer band's; and in "unsare" for the pattern and outline, cut to outside the finer
        // bands' coverage so the pattern never lies over a finer chart's depths.
        let mut unsare = Layer::new("unsare");
        for t in bands.iter().filter(|t| t.kind == Kind::Unsurveyed) {
            let finer: Vec<u8> = {
                let mut v: Vec<u8> = bands.iter().filter(|x| x.kind == Kind::DepthArea && x.band > t.band).map(|x| x.band).collect();
                v.sort();
                v.dedup();
                v
            };
            let cover = if finer.is_empty() { None } else { self.cover_in(&finer, bbox) };
            self.query(t, bbox, &[], |_, g| {
                if let Some(tg) = tp.polygons(&g) {
                    depare.add(&tg, &[("band", Value::UInt(t.band as u64)), ("uns", Value::UInt(1)), ("sk", Value::F64(t.band as f64 + 0.1))]);
                }
                let g = match &cover {
                    None => Some(g),
                    Some(c) => features::cut_outside(features::clip_big(&g, wide).as_ref().unwrap_or(&g), c),
                };
                if let Some(tg) = g.and_then(|g| tp.polygons(&g)) {
                    unsare.add(&tg, &[("band", Value::UInt(t.band as u64))]);
                }
            });
        }
        // ENC lakes and wide rivers (LAKARE, RIVERS areas): water too, often how small-scale
        // cells chart the Great Lakes; drawn as water (main.js), and the world land gives way
        for t in bands.iter().filter(|t| t.kind == Kind::Lake && t.table.contains("_enc_b")) {
            self.query(t, bbox, &[], |_, g| {
                if let Some(tg) = tp.polygons(&g) {
                    if want_water(t.band) {
                        if let TileGeom::Rings(r) = &tg {
                            chart_water.extend(r.iter().cloned());
                        }
                    }
                    depare.add(&tg, &[("band", Value::UInt(t.band as u64)), ("lake", Value::UInt(1))]);
                }
            });
        }
        mark("areas", &mut at);
        // Contours and soundings: the finest band with data here, and where it has none
        // (outside its coverage) the next band down, cut to outside the finer coverage, so a
        // tile reaching past a large-scale chart's edge keeps its contours beyond it.
        for kind in [Kind::Contour, Kind::Sounding] {
            let extra = if kind == Kind::Sounding { 1 } else { 0 };
            let mut drawn: Vec<u8> = Vec::new();
            for t in bands.iter().rev().filter(|t| t.kind == kind && z >= start(t.band) + extra) {
                if drawn.contains(&t.band) {
                    continue;
                }
                // a finer band without coverage polygons: no telling where it stops
                if drawn.iter().any(|b| !self.coverage().polygons.iter().any(|(cb, _, _)| cb == b)) {
                    break;
                }
                let cover = if drawn.is_empty() { None } else { self.cover_in(&drawn, bbox) };
                let layer = if kind == Kind::Contour { &mut depcnt } else { &mut soundg };
                let before = layer.len();
                let col = if kind == Kind::Contour { "valdco" } else { "depth" };
                self.query(t, bbox, &[col], |vals, g| {
                    let sh = match (kind, vals[0]) {
                        (Kind::Contour, Some(v)) => areas.shallow_side(t.band, v, &g, bbox),
                        _ => None,
                    };
                    let g = match &cover {
                        None => g,
                        Some(c) if kind == Kind::Contour => match features::cut_outside(features::clip_big(&g, wide).as_ref().unwrap_or(&g), c) {
                            Some(g) => g,
                            None => return,
                        },
                        Some(c) => {
                            let Geom::Points(pts) = g else { return };
                            let pts: Vec<[f64; 2]> = pts
                                .into_iter()
                                .filter(|p| {
                                    use geo::Contains;
                                    !c.contains(&geo::Point::new(p[0], p[1]))
                                })
                                .collect();
                            if pts.is_empty() {
                                return;
                            }
                            Geom::Points(pts)
                        }
                    };
                    let tg = if kind == Kind::Contour { tp.lines(&drop_cell_edges(g)) } else { tp.points(&g) };
                    if let Some(tg) = tg {
                        let mut props = vec![("band", Value::UInt(t.band as u64))];
                        if let Some(v) = vals[0] {
                            props.push((col, Value::F64(v)));
                            if let Some(sh) = sh {
                                props.push(("sh", Value::F64(sh)));
                            }
                        }
                        layer.add(&tg, &props);
                    }
                });
                if layer.len() > before {
                    drawn.push(t.band);
                }
            }
        }
        mark("contours", &mut at);
        // World land at the resolution for this zoom, except inside NZ where Topo50 is drawn.
        let topo = z >= band_minzoom(0) && self.has_topo50();
        let res = coast::res_for_zoom(z, coast::LAND_DETAIL.load(std::sync::atomic::Ordering::Relaxed));
        let mut wcoast = Layer::new("wcoast");
        // the world coastline and land are only for where no chart is drawn: cut out the coverage
        // of the charts shown at this zoom, or their coarse shore shows over the charts' water
        // (from COVER_CUT_ZOOM; GSHHG is coarse at small zooms, so the cut is cheap there)
        let chart_cover = if z < COVER_CUT_ZOOM {
            None
        } else {
            let mut v: Vec<u8> = bands.iter().filter(|t| t.kind == Kind::DepthArea && t.band > 0).map(|t| t.band).collect();
            v.sort();
            v.dedup();
            if v.is_empty() {
                None
            } else {
                self.cover_in(&v, bbox)
            }
        };
        let mut world_land: Vec<Vec<[i32; 2]>> = Vec::new();
        let mut lakes: Vec<Vec<[i32; 2]>> = Vec::new();
        let mut lake_islands: Vec<Vec<[i32; 2]>> = Vec::new();
        for t in self.tables.iter().filter(|t| matches!(t.kind, Kind::WorldLand | Kind::WorldCoast)) {
            if coast::RESOLUTIONS[(t.band as usize).clamp(1, 5) - 1] != res {
                continue;
            }
            let is_land = t.kind == Kind::WorldLand;
            let cols: &[&str] = if is_land { &["level"] } else { &[] };
            self.query(t, bbox, cols, |vals, g| {
                if topo && inside(geom_bounds(&g), TOPO50_AREA) {
                    return;
                }
                if is_land {
                    if let Some(TileGeom::Rings(r)) = tp.polygons(&g) {
                        match vals[0].unwrap_or(1.0) as u8 {
                            coast::LAKE => lakes.extend(r),
                            coast::LAKE_ISLAND => lake_islands.extend(r),
                            _ => world_land.extend(r),
                        }
                    }
                } else {
                    let g = match &chart_cover {
                        None => g,
                        Some(c) => match features::cut_outside(features::clip_big(&g, wide).as_ref().unwrap_or(&g), c) {
                            Some(g) => g,
                            None => return,
                        },
                    };
                    if let Some(tg) = tp.lines(&g) {
                        wcoast.add(&tg, &[]);
                    }
                }
            });
        }
        // Topo50 land, with the lakes and rivers cut out (it has none of its own)
        let mut topo_land: Vec<Vec<[i32; 2]>> = Vec::new();
        let mut enc_land: Vec<Vec<[i32; 2]>> = Vec::new();
        for t in bands.iter().filter(|t| t.kind == Kind::Land && t.band == 0) {
            self.query(t, bbox, &[], |_, g| {
                if let Some(TileGeom::Rings(r)) = tp.polygons(&g) {
                    topo_land.extend(r);
                }
            });
        }
        // ENC land: the finest chart's land, and a coarser chart's only outside the finer
        // charts' coverage (a small-scale cell's land can take in a lake or river that the
        // larger-scale cell charts as water, Oneida Lake for one)
        {
            let mut enc: Vec<&&TableInfo> = bands.iter().filter(|t| t.kind == Kind::Land && t.band > 0).collect();
            enc.sort_by_key(|t| std::cmp::Reverse(t.band));
            let finer: Vec<u8> = {
                let mut v: Vec<u8> = bands.iter().filter(|t| t.kind == Kind::DepthArea && t.band > 0).map(|t| t.band).collect();
                v.sort();
                v.dedup();
                v
            };
            for t in enc {
                let above: Vec<u8> = finer.iter().copied().filter(|b| *b > t.band).collect();
                let cover = if above.is_empty() { None } else { self.cover_in(&above, bbox) };
                self.query(t, bbox, &[], |_, g| {
                    let g = match &cover {
                        None => g,
                        Some(c) => match features::cut_outside(features::clip_big(&g, wide).as_ref().unwrap_or(&g), c) {
                            Some(g) => g,
                            None => return,
                        },
                    };
                    if let Some(TileGeom::Rings(r)) = tp.polygons(&g) {
                        enc_land.extend(r);
                    }
                });
            }
        }
        // all the land drawn here (tile units), for leaving hazards by the coast out at small scales
        let mut land_rings: Vec<Vec<[i32; 2]>> = Vec::new();
        if !topo_land.is_empty() || !enc_land.is_empty() {
            let mut water: Vec<Vec<[i32; 2]>> = Vec::new();
            for t in self.tables.iter().filter(|t| t.kind == Kind::Lake) {
                self.query(t, bbox, &[], |_, g| {
                    if let Some(TileGeom::Rings(r)) = tp.polygons(&g) {
                        water.extend(r);
                    }
                });
            }
            if !topo_land.is_empty() {
                let rings = if water.is_empty() { topo_land } else { cut_water(topo_land, water.clone()) };
                if !rings.is_empty() {
                    if z < 12 {
                        land_rings.extend(rings.iter().cloned());
                    }
                    land.add(&TileGeom::Rings(rings), &[]);
                }
            }
            // ENC land from several cells and scales, merged; marked "enc" so the chart draws
            // no outline round it (its edges include cell and coverage edges): the coast is
            // drawn from the cells' own coastline and shoreline construction lines instead
            if !enc_land.is_empty() {
                // and GSHHG's lakes: a small-scale ENC often charts a lake as land
                water.extend(lakes.iter().cloned());
                let rings = cut_water(enc_land, water);
                if !rings.is_empty() {
                    if z < 12 {
                        land_rings.extend(rings.iter().cloned());
                    }
                    land.add(&TileGeom::Rings(rings), &[("enc", Value::UInt(1))]);
                }
            }
        }
        if !world_land.is_empty() {
            // GSHHG land takes in the lakes: cut them out, put their islands back
            if !lakes.is_empty() {
                world_land = cut_water(world_land, lakes);
            }
            world_land.extend(lake_islands);
            // inside the charts' coverage their own land and water are drawn: the world land
            // gives way (GSHHG's shore is too coarse for harbours and leaves out most rivers)
            if let Some(TileGeom::Rings(cover)) = chart_cover.as_ref().and_then(|c| tp.polygons(&multipolygon_geom(c))) {
                world_land = cut_water(world_land, cover);
            }
            // bands without coverage polygons: where they have water (depth areas, ENC lakes and
            // rivers), from WORLD_CUT_ZOOM (further out a tile would cut thousands of polygons)
            if !chart_water.is_empty() {
                world_land = cut_water(world_land, chart_water);
            }
            if !world_land.is_empty() {
                if z < 12 {
                    land_rings.extend(world_land.iter().cloned());
                }
                wland.add(&TileGeom::Rings(world_land), &[]);
            }
        }
        mark("land", &mut at);
        let [far, fln, fpt, lsec, ftx, fab] = self.render_features(&tp, z, &starts, &land_rings);
        mark("features", &mut at);
        let [mbound, rules, rules_ln, fareas] = self.render_marine(&tp, z, bbox);
        let cov = self.render_outlines(&tp, bbox);
        mark("marine", &mut at);
        let layers = [wland, wdepth, wdcnt, depare, unsare, depcnt, far, fab, land, wcoast, fln, soundg, lsec, fpt, ftx, mbound, rules, rules_ln, fareas, cov];
        let out = mvt::encode_tile(&layers);
        mark("encode", &mut at);
        let total = t0.elapsed().as_millis();
        if total >= 400 || std::env::var_os("TWEEDPLOT_TILE_LOG").is_some() {
            let parts: Vec<String> = phases.iter().map(|(n, ms)| format!("{n}={ms}")).collect();
            let fetched = _prefetched.as_ref().map(|g| format!(" fetched={} tables {} rows {} KB", g.tables, g.rows, g.bytes / 1024)).unwrap_or_default();
            let mut big: Vec<(usize, usize, &str)> = layers.iter().map(|l| (l.bytes(), l.len(), l.name.as_str())).filter(|(b, _, _)| *b > 0).collect();
            big.sort_by(|a, b| b.cmp(a));
            let big: Vec<String> = big.iter().take(6).map(|(b, n, name)| format!("{name} {n}/{}KB", b / 1024)).collect();
            let ft = features::FEATURE_TIMES.with(|f| std::mem::take(&mut *f.borrow_mut()));
            log(&format!(
                "tile {z}/{x}/{y} drawn in {total} ms: {} ms (features: {ft});{fetched}; layers {} ({} KB)",
                parts.join(" "),
                big.join(" "),
                out.len() / 1024
            ));
        }
        out
    }

    /// The charts' outlines ("cov": `band`): each cell's coverage (S-57 M_COVR), for Chart ›
    /// Layers › Chart outlines, to see where each chart's data ends and which usage band
    /// (overview .. berthing) covers a place.
    fn render_outlines(&self, tp: &TileProj, bbox: [f64; 4]) -> Layer {
        let mut cov = Layer::new("cov");
        for (band, _, poly) in self.coverage().intersecting(bbox) {
            let ring = |l: &geo::LineString<f64>| -> geom::Ring { l.coords().map(|c| [c.x, c.y]).collect() };
            let lines: Vec<geom::Ring> = std::iter::once(ring(poly.exterior())).chain(poly.interiors().iter().map(ring)).collect();
            if let Some(tg) = tp.lines(&Geom::Lines(lines)) {
                cov.add(&tg, &[("band", Value::UInt(*band as u64))]);
            }
        }
        cov
    }

    /// Maritime boundaries ("mbound": `kind`, `name`), fishing rule areas ("rules") and
    /// their outlines ("rules_ln", both with the flags of [`marine`]), and fisheries
    /// management / statistical areas ("fareas": `kind`, `code`). See [`marine`].
    fn render_marine(&self, tp: &TileProj, z: u8, bbox: [f64; 4]) -> [Layer; 4] {
        let mut mbound = Layer::new("mbound");
        let mut rules = Layer::new("rules");
        let mut rules_ln = Layer::new("rules_ln");
        let mut fareas = Layer::new("fareas");
        for t in self.tables.iter() {
            match t.kind {
                Kind::Boundary => self.query_text(t, bbox, &["kind", "name"], |row| {
                    if let Some(tg) = tp.lines(&row.geom) {
                        let mut props = vec![("kind", Value::Str(row.vals[0].clone().unwrap_or_default()))];
                        if let Some(n) = row.vals[1].clone().filter(|n| !n.is_empty()) {
                            props.push(("name", Value::Str(n)));
                        }
                        mbound.add(&tg, &props);
                    }
                }),
                Kind::Rule | Kind::RuleLine if z >= 4 => {
                    let cols = marine::rule_cols();
                    self.query(t, bbox, cols, |vals, g| {
                        let props: Vec<(&str, Value)> =
                            cols.iter().zip(vals).filter_map(|(c, v)| v.filter(|v| *v != 0.0 || *c == "rid").map(|v| (*c, Value::UInt(v as u64)))).collect();
                        if t.kind == Kind::Rule {
                            if let Some(tg) = tp.polygons(&g) {
                                rules.add(&tg, &props);
                            }
                        } else if let Some(tg) = tp.lines(&g) {
                            rules_ln.add(&tg, &props);
                        }
                    })
                }
                Kind::FishArea if z >= 4 => self.query_text(t, bbox, &["kind", "code"], |row| {
                    if let Some(tg) = tp.lines(&row.geom) {
                        fareas.add(
                            &tg,
                            &[("kind", Value::Str(row.vals[0].clone().unwrap_or_default())), ("code", Value::Str(row.vals[1].clone().unwrap_or_default()))],
                        );
                    }
                }),
                _ => {}
            }
        }
        [mbound, rules, rules_ln, fareas]
    }

    pub(crate) fn query(&self, t: &TableInfo, b: [f64; 4], cols: &[&str], mut f: impl FnMut(&[Option<f64>], Geom)) {
        if !t.touches(b) {
            return;
        }
        let conn = match &self.dbs[t.db] {
            remote::Db::Local(c) => c.lock().unwrap_or_else(|e| e.into_inner()),
            remote::Db::Remote(src, db) => {
                for shift in wrap_shifts(b) {
                    let sb = [b[0] + shift, b[1], b[2] + shift, b[3]];
                    for r in remote::memo_rows(t.db, &t.table, sb, cols).unwrap_or_else(|| src.rows(*db, &t.table, sb, cols)) {
                        let vals: Vec<Option<f64>> = r.vals.iter().map(plugin_api::Value::as_f64).collect();
                        if let Some(mut g) = parse_gpkg(&r.geom) {
                            if t.kind == Kind::DepthArea && drop_seam_strips(&mut g) {
                                continue;
                            }
                            shift_geom(&mut g, -shift);
                            f(&vals, g);
                        }
                    }
                }
                return;
            }
        };
        let gcol = t.rtree.trim_start_matches(&format!("rtree_{}_", t.table)).to_string();
        let sel: String = cols.iter().map(|c| format!("t.\"{c}\", ")).collect();
        let sql = format!(
            "SELECT {sel}t.\"{gcol}\" FROM \"{tbl}\" t JOIN \"{rt}\" r ON t.\"{pk}\" = r.id
             WHERE r.maxx >= ?1 AND r.minx <= ?2 AND r.maxy >= ?3 AND r.miny <= ?4",
            tbl = t.table,
            rt = t.rtree,
            pk = t.pk
        );
        // read the rows, then let go of the file before the (slower) geometry
        // work, so tiles being drawn at the same time don't queue on the lock
        let mut got: Vec<(Vec<Option<f64>>, Vec<u8>, f64)> = Vec::new();
        {
            let Ok(mut st) = conn.prepare_cached(&sql) else {
                return;
            };
            for shift in wrap_shifts(b) {
                let Ok(mut rows) = st.query(rusqlite::params![b[0] + shift, b[2] + shift, b[1], b[3]]) else {
                    continue;
                };
                while let Ok(Some(r)) = rows.next() {
                    let vals: Vec<Option<f64>> = (0..cols.len()).map(|i| r.get::<_, Option<f64>>(i).ok().flatten()).collect();
                    let Ok(blob) = r.get_ref(cols.len()).and_then(|v| v.as_blob().map_err(Into::into)) else {
                        continue;
                    };
                    got.push((vals, blob.to_vec(), shift));
                }
            }
        }
        drop(conn);
        for (vals, blob, shift) in got {
            if let Some(mut g) = parse_gpkg(&blob) {
                if t.kind == Kind::DepthArea && drop_seam_strips(&mut g) {
                    continue;
                }
                shift_geom(&mut g, -shift);
                f(&vals, g);
            }
        }
    }

    /// Every depth-area polygon touching `bbox` [w, s, e, n], coarse bands first:
    /// `f(band, drval1, rings)`. For building routing obstacle maps.
    pub fn for_each_depth_area(&self, bbox: [f64; 4], mut f: impl FnMut(u8, Option<f64>, &[geom::Ring])) {
        let mut tables: Vec<&TableInfo> = self.tables.iter().filter(|t| t.kind == Kind::DepthArea).collect();
        tables.sort_by_key(|t| t.band);
        for t in tables {
            self.query(t, bbox, &["drval1"], |vals, g| {
                if let Geom::Polygons(polys) = g {
                    for p in &polys {
                        f(t.band, vals[0], p);
                    }
                }
            });
        }
    }

    /// Every depth-area polygon touching `bbox` [w, s, e, n], coarse bands first, with its
    /// depth range: `f(band, drval1, drval2, rings)`. For checking soundings against the chart.
    pub fn for_each_depth_band(&self, bbox: [f64; 4], mut f: impl FnMut(u8, Option<f64>, Option<f64>, &[geom::Ring])) {
        let mut tables: Vec<&TableInfo> = self.tables.iter().filter(|t| t.kind == Kind::DepthArea).collect();
        tables.sort_by_key(|t| t.band);
        for t in tables {
            self.query(t, bbox, &["drval1", "drval2"], |vals, g| {
                if let Geom::Polygons(polys) = g {
                    for p in &polys {
                        f(t.band, vals[0], vals[1], p);
                    }
                }
            });
        }
    }

    /// The world depth areas (Natural Earth, and ETOPO areas) over `bbox`: (band, the area's
    /// depth, its rings), each area being the water deeper than its depth. The light Natural
    /// Earth copy (band 0) only where the full one isn't there.
    pub fn for_each_world_depth(&self, bbox: [f64; 4], mut f: impl FnMut(u8, f64, &[geom::Ring])) {
        let has_ne = self.tables.iter().any(|t| t.kind == Kind::WorldDepth && t.band == 1);
        for t in self.tables.iter().filter(|t| t.kind == Kind::WorldDepth && (t.band > 0 || !has_ne)) {
            self.query(t, bbox, &["depth"], |vals, g| {
                if let (Some(depth), Geom::Polygons(polys)) = (vals[0], g) {
                    for p in &polys {
                        f(t.band, depth.abs(), p);
                    }
                }
            });
        }
    }

    /// Whether the charts of `band` are ENC cells (tables "<layer>_enc_b<band>") rather than LINZ
    /// charts: for a place `depth_area_at` reports with an empty table (covered, no depth area).
    pub fn band_is_enc(&self, band: u8) -> bool {
        self.tables.iter().any(|t| t.band == band && t.table.contains("_enc_b"))
    }

    /// The depth area at a place, from the largest-scale chart that has one there: (band,
    /// table, DRVAL1, DRVAL2, dredged). For the chart's report on a click on open water.
    /// Inside a chart's coverage where it has no depth area (its land, between coastlines), the
    /// table is "" and the depths None: no depth is charted there (not a coarser chart's).
    pub fn depth_area_at(&self, lon: f64, lat: f64) -> Option<(u8, String, Option<f64>, Option<f64>, bool)> {
        let mut tables: Vec<&TableInfo> = self.tables.iter().filter(|t| t.kind == Kind::DepthArea).collect();
        tables.sort_by_key(|t| std::cmp::Reverse(t.band));
        let e = 1e-7;
        let covered = |band: u8| {
            use geo::Contains;
            self.coverage().intersecting([lon - e, lat - e, lon + e, lat + e]).any(|(b, _, p)| *b == band && p.contains(&geo::Point::new(lon, lat)))
        };
        let mut last_band = None;
        for t in tables {
            // a finer chart covers the place but charts no depth there: say so, not a coarser chart's depth
            if let Some(fb) = last_band {
                if fb > t.band && fb >= 2 && covered(fb) {
                    return Some((fb, String::new(), None, None, false));
                }
            }
            last_band = Some(t.band);
            let mut found = None;
            self.query(t, [lon - e, lat - e, lon + e, lat + e], &["drval1", "drval2"], |vals, g| {
                if found.is_some() {
                    return;
                }
                if let Geom::Polygons(polys) = g {
                    if polys.iter().any(|rings| point_in_polygon(rings, lon, lat)) {
                        found = Some((vals[0], vals[1]));
                    }
                }
            });
            if let Some((d1, d2)) = found {
                let dredged = t.table.to_ascii_lowercase().contains("dredged");
                return Some((t.band, t.table.clone(), d1, d2, dredged));
            }
        }
        match last_band {
            Some(fb) if fb >= 2 && covered(fb) => Some((fb, String::new(), None, None, false)),
            _ => None,
        }
    }

    /// Every lake polygon touching `bbox` (inland water), and the rivers too if `rivers`.
    pub fn for_each_lake(&self, bbox: [f64; 4], rivers: bool, mut f: impl FnMut(&[geom::Ring])) {
        for t in self.tables.iter().filter(|t| t.kind == Kind::Lake && (rivers || !t.table.to_ascii_lowercase().contains("river"))) {
            self.query(t, bbox, &[], |_, g| {
                if let Geom::Polygons(polys) = g {
                    for p in &polys {
                        f(p);
                    }
                }
            });
        }
    }

    /// Every Topo50 land polygon touching `bbox`.
    pub fn for_each_land(&self, bbox: [f64; 4], mut f: impl FnMut(&[geom::Ring])) {
        for t in self.tables.iter().filter(|t| t.kind == Kind::Land) {
            self.query(t, bbox, &[], |_, g| {
                if let Geom::Polygons(polys) = g {
                    for p in &polys {
                        f(p);
                    }
                }
            });
        }
    }

    /// The charts' own land touching `bbox`, for alarms that go by the charts first: each ENC
    /// cell's land area (LNDARE) and each LINZ chart's land, `f(band, rings)`, in no set order.
    /// Not Topo50 or the world coastline, which are not charts.
    pub fn for_each_chart_land(&self, bbox: [f64; 4], mut f: impl FnMut(u8, &[geom::Ring])) {
        for t in self.tables.iter().filter(|t| (t.kind == Kind::Land && t.band > 0) || t.kind == Kind::ChartLand) {
            self.query(t, bbox, &[], |_, g| {
                if let Geom::Polygons(polys) = g {
                    for p in &polys {
                        f(t.band, p);
                    }
                }
            });
        }
    }

    /// Every chart cell's coverage (S-57 M_COVR, not the "no coverage" ones) touching `bbox`:
    /// `f(band, rings)` with the outer ring first.
    pub fn for_each_coverage(&self, bbox: [f64; 4], mut f: impl FnMut(u8, &[geom::Ring])) {
        use geo::CoordsIter;
        for (band, b, poly) in self.coverage().intersecting(bbox) {
            if b[2] < bbox[0] || b[0] > bbox[2] || b[3] < bbox[1] || b[1] > bbox[3] {
                continue;
            }
            let ring = |ls: &geo::LineString<f64>| -> geom::Ring { ls.coords_iter().map(|c| [c.x, c.y]).collect() };
            let mut rings = vec![ring(poly.exterior())];
            rings.extend(poly.interiors().iter().map(ring));
            f(*band, &rings);
        }
    }

    fn has_topo50(&self) -> bool {
        self.tables.iter().any(|t| t.kind == Kind::Land && t.band == 0)
    }

    /// True if GSHHG world land is available.
    pub fn has_world_land(&self) -> bool {
        self.tables.iter().any(|t| t.kind == Kind::WorldLand)
    }

    /// GSHHG land polygons touching `bbox`, at a resolution to suit raster cells
    /// of `cell_m` metres; NZ polygons are left to Topo50 when it is present.
    pub fn for_each_world_land(&self, bbox: [f64; 4], cell_m: f64, mut f: impl FnMut(&[geom::Ring])) {
        let res = coast::res_for_cell(cell_m);
        let band = coast::RESOLUTIONS.iter().position(|&r| r == res).unwrap() as u8 + 1;
        let topo = self.has_topo50();
        for t in self.tables.iter().filter(|t| t.kind == Kind::WorldLand && t.band == band) {
            self.query(t, bbox, &["level"], |vals, g| {
                if topo && inside(geom_bounds(&g), TOPO50_AREA) {
                    return;
                }
                // lakes stay land for routing (as before), so their islands add nothing
                let level = vals[0].unwrap_or(1.0) as u8;
                if level == coast::LAKE || level == coast::LAKE_ISLAND {
                    return;
                }
                if let Geom::Polygons(polys) = g {
                    for p in &polys {
                        f(p);
                    }
                }
            });
        }
    }

    /// Depth-area polygons whose shallowest depth (`drval1`) is less than `depth`,
    /// in lon/lat, from the finest band covering each area. For routing.
    pub fn shallow_areas(&self, bbox: [f64; 4], depth: f64, band: u8) -> Vec<Vec<geom::Ring>> {
        let mut out = Vec::new();
        for t in self.tables.iter().filter(|t| t.kind == Kind::DepthArea && t.band == band) {
            self.query(t, bbox, &["drval1"], |vals, g| {
                if vals[0].is_some_and(|d| d < depth) {
                    if let Geom::Polygons(p) = g {
                        out.extend(p);
                    }
                }
            });
        }
        out
    }
}

/// Longitude shifts to query for a bbox near the date line. LINZ stores the
/// Chathams and other places east of 180° as 180..190, GSHHG as -180..-170, while
/// map tiles always ask in -180..180: so a bbox reaching west of -120 is also
/// looked up 360° further east, and one reaching past 180 also 360° further
/// west; what is found is shifted back into the bbox's frame.
pub(crate) fn wrap_shifts(b: [f64; 4]) -> Vec<f64> {
    let mut v = vec![0.0];
    if b[0] < -120.0 {
        v.push(360.0);
    }
    if b[2] > 180.0 {
        v.push(-360.0);
    }
    v
}

/// Add `dlon` to every longitude of a geometry.
pub(crate) fn shift_geom(g: &mut Geom, dlon: f64) {
    if dlon == 0.0 {
        return;
    }
    match g {
        Geom::Points(v) => v.iter_mut().for_each(|p| p[0] += dlon),
        Geom::Lines(v) => v.iter_mut().flatten().for_each(|p| p[0] += dlon),
        Geom::Polygons(v) => v.iter_mut().flatten().flatten().for_each(|p| p[0] += dlon),
    }
}

/// A tile's depth areas (band, DRVAL1, bounds, polygon), to find the water either side
/// of a contour.
#[derive(Default)]
struct DepthSides(Vec<(u8, f64, Option<f64>, [f64; 4], Vec<geom::Ring>)>);

impl DepthSides {
    fn add(&mut self, band: u8, d1: f64, d2: Option<f64>, polys: &[Vec<geom::Ring>]) {
        for rings in polys {
            let Some(outer) = rings.first() else { continue };
            let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
            for p in outer {
                b = [b[0].min(p[0]), b[1].min(p[1]), b[2].max(p[0]), b[3].max(p[1])];
            }
            self.0.push((band, d1, d2, b, rings.clone()));
        }
    }

    /// DRVAL1 of the depth area shown at `p`: the largest-scale band's there, whatever band
    /// it is (the area drawn on top).
    fn at(&self, p: [f64; 2]) -> Option<(u8, f64, Option<f64>)> {
        self.0
            .iter()
            .filter(|(_, _, _, bb, _)| p[0] >= bb[0] && p[0] <= bb[2] && p[1] >= bb[1] && p[1] <= bb[3])
            .filter(|(_, _, _, _, rings)| point_in_polygon(rings, p[0], p[1]))
            .max_by_key(|(b, _, _, _, _)| *b)
            .map(|(b, d1, d2, _, _)| (*b, *d1, *d2))
    }

    /// DRVAL1 of the shallower depth area a contour of value `v` from `band` bounds:
    /// looked for a little to each side of the middle of the contour's longest segment
    /// (S-57 contours lie on the edges of the depth areas). Only where the contour's own
    /// band is the one shown on both sides: a smaller-scale chart's contour showing
    /// through a gap or seam in a larger-scale chart's coverage isn't taken for the safety
    /// contour (a 30 m contour of a 1:3.5M chart drew a bold line across Tasman Bay).
    /// `bbox`: the tile's; only the parts of segments inside it are looked at, so a long
    /// contour is judged where it is drawn.
    fn shallow_side(&self, band: u8, v: f64, g: &Geom, bbox: [f64; 4]) -> Option<f64> {
        let Geom::Lines(lines) = g else { return None };
        let mut best: Option<f64> = None;
        for l in lines {
            let Some((a, b)) = l.windows(2).filter_map(|w| clip_segment(w[0], w[1], bbox)).max_by(|x, y| seg_len2(x).total_cmp(&seg_len2(y))) else {
                continue;
            };
            let len = seg_len2(&(a, b)).sqrt();
            if len == 0.0 {
                continue;
            }
            let m = [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
            let n = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
            // far enough off the line to be clear of rounding, well inside the areas
            let e = (len * 0.05).clamp(1e-7, 2e-5);
            for side in [1.0, -1.0] {
                if let Some((b, d1, d2)) = self.at([m[0] + n[0] * e * side, m[1] + n[1] * e * side]) {
                    if b > band {
                        return None;
                    }
                    // the shallower area the contour bounds ends at its value: [d1, v]
                    if b == band && d1 < v - 0.005 && d2.is_none_or(|d2| (d2 - v).abs() < 0.01) {
                        best = Some(best.map_or(d1, |x: f64| x.min(d1)));
                    }
                }
            }
        }
        best
    }
}

/// The part of segment a-b inside `bbox` [w, s, e, n] (Liang-Barsky), if any.
fn clip_segment(a: [f64; 2], b: [f64; 2], bbox: [f64; 4]) -> Option<([f64; 2], [f64; 2])> {
    let d = [b[0] - a[0], b[1] - a[1]];
    let (mut t0, mut t1) = (0.0f64, 1.0f64);
    for (p, q) in [(-d[0], a[0] - bbox[0]), (d[0], bbox[2] - a[0]), (-d[1], a[1] - bbox[1]), (d[1], bbox[3] - a[1])] {
        if p == 0.0 {
            if q < 0.0 {
                return None;
            }
        } else {
            let r = q / p;
            if p < 0.0 {
                t0 = t0.max(r);
            } else {
                t1 = t1.min(r);
            }
        }
    }
    (t0 < t1).then(|| ([a[0] + d[0] * t0, a[1] + d[1] * t0], [a[0] + d[0] * t1, a[1] + d[1] * t1]))
}

fn seg_len2((a, b): &([f64; 2], [f64; 2])) -> f64 {
    (b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2)
}

pub(crate) fn geom_bounds(g: &Geom) -> [f64; 4] {
    let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    let mut add = |p: &[f64; 2]| b = [b[0].min(p[0]), b[1].min(p[1]), b[2].max(p[0]), b[3].max(p[1])];
    match g {
        Geom::Points(v) => v.iter().for_each(&mut add),
        Geom::Lines(v) => v.iter().flatten().for_each(&mut add),
        Geom::Polygons(v) => v.iter().flatten().flatten().for_each(&mut add),
    }
    b
}

/// LINZ contours are cut at chart cell edges, and some carry a piece running
/// along the edge (a straight east–west or north–south line, often a degree
/// long, drawn across the chart). Split lines at such pieces and drop them:
/// runs of (nearly, 2e-4°) constant latitude or longitude longer than 0.02°,
/// and any segment over a degree long (one in the 1:1.5M band runs 21° along
/// 36.2365°S).
pub fn drop_cell_edges(g: Geom) -> Geom {
    let Geom::Lines(lines) = g else { return g };
    let mut out = Vec::with_capacity(lines.len());
    for l in lines {
        let n = l.len();
        if n < 2 {
            continue;
        }
        // mark segments that belong to a long run of constant latitude or longitude
        let mut edge = vec![false; n - 1];
        for axis in 0..2 {
            let other = 1 - axis;
            let mut i = 0;
            while i < n - 1 {
                let mut j = i;
                while j < n - 1 && (l[j + 1][other] - l[i][other]).abs() < 2e-4 {
                    j += 1;
                }
                if j > i {
                    let (lo, hi) = l[i..=j].iter().fold((f64::MAX, f64::MIN), |(lo, hi), p| (lo.min(p[axis]), hi.max(p[axis])));
                    if hi - lo > 0.02 {
                        for e in edge.iter_mut().take(j).skip(i) {
                            *e = true;
                        }
                    }
                    i = j;
                } else {
                    i += 1;
                }
            }
        }
        // and any single segment over a degree long (no contour runs 60 NM straight)
        for k in 0..n - 1 {
            if (l[k + 1][0] - l[k][0]).abs().max((l[k + 1][1] - l[k][1]).abs()) > 1.0 {
                edge[k] = true;
            }
        }
        let mut cur: Vec<[f64; 2]> = Vec::new();
        for k in 0..n - 1 {
            if edge[k] {
                if cur.len() >= 2 {
                    out.push(std::mem::take(&mut cur));
                }
                cur.clear();
                continue;
            }
            if cur.is_empty() {
                cur.push(l[k]);
            }
            cur.push(l[k + 1]);
        }
        if cur.len() >= 2 {
            out.push(cur);
        }
    }
    Geom::Lines(out)
}

/// Land rings minus water rings, in tile units (exteriors positive, holes
/// negative, as `TileProj::polygons` gives them). Non-zero filling, so
/// overlapping lakes (Topo50 and a chart's own) count once.
/// Drop the bogus strips in some small-scale depth areas: where a polygon crossed the
/// 180° meridian it was cut there, and the part west of it came out as a plain
/// rectangle (four corners, no holes) from 162°E to 180°, land and all. In the LINZ
/// 1:1.35M-1:11.5M layer they are thin bands of deep water across the northern North
/// Island, which cut the land away at small scales. Returns true if nothing is left.
pub(crate) fn drop_seam_strips(g: &mut geom::Geom) -> bool {
    let geom::Geom::Polygons(polys) = g else {
        return false;
    };
    let before = polys.len();
    polys.retain(|p| {
        let Some(ext) = p.first() else { return false };
        if p.len() > 1 || ext.len() > 8 {
            return true;
        }
        let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for q in ext {
            x0 = x0.min(q[0]);
            x1 = x1.max(q[0]);
            y0 = y0.min(q[1]);
            y1 = y1.max(q[1]);
        }
        let at_seam = x1 >= 179.999 || x0 <= -179.999;
        if !at_seam || x1 - x0 < 5.0 {
            return true;
        }
        let n = ext.len();
        let area = (0..n)
            .map(|i| {
                let (a, b) = (ext[i], ext[(i + 1) % n]);
                a[0] * b[1] - b[0] * a[1]
            })
            .sum::<f64>()
            .abs()
            / 2.0;
        // a plain rectangle filling its box
        area < 0.97 * (x1 - x0) * (y1 - y0)
    });
    polys.is_empty() && before > 0
}

pub fn cut_water(land: Vec<Vec<[i32; 2]>>, water: Vec<Vec<[i32; 2]>>) -> Vec<Vec<[i32; 2]>> {
    // Clipper2 (a pure Rust port), in tile units: i_overlay ran away on some tiles,
    // asking for tens of gigabytes
    use clipper2_rust::{boolean_op_tree_64, poly_tree_to_faces64, ClipType, FillRule, Path64, Paths64, Point64, PolyTree64};
    let paths = |v: Vec<Vec<[i32; 2]>>| -> Paths64 {
        v.into_iter()
            .filter_map(|mut r| {
                r.dedup();
                while r.len() > 1 && r.first() == r.last() {
                    r.pop();
                }
                (r.len() >= 3 && signed_area(&r) != 0).then(|| r.into_iter().map(|p| Point64::new(p[0] as i64, p[1] as i64)).collect::<Path64>())
            })
            .collect()
    };
    let (subj, clip) = (paths(land), paths(water));
    let mut tree = PolyTree64::new();
    boolean_op_tree_64(ClipType::Difference, FillRule::NonZero, &subj, &clip, &mut tree);
    let mut out = Vec::new();
    let mut push = |ring: &Path64, outer: bool| {
        let mut q: Vec<[i32; 2]> = ring.iter().map(|p| [p.x as i32, p.y as i32]).collect();
        q.dedup();
        if q.len() < 3 {
            return false;
        }
        let a = signed_area(&q);
        if a == 0 {
            return false;
        }
        // the outer contour positive, holes negative
        if outer != (a > 0) {
            q.reverse();
        }
        out.push(q);
        true
    };
    for face in poly_tree_to_faces64(&tree) {
        if push(&face.outer, true) {
            for h in &face.holes {
                push(h, false);
            }
        }
    }
    out
}

/// One GeoPackage's chart tables (with `db` 0; set by the caller), or None if it has none.
/// For the files TweedPlot makes itself (in `.unzipped` and `.enc` folders) the table
/// details are kept in a `<file>.tables` note beside it, so the next start needn't query
/// every table of thousands of ENC cells again.
/// Where TweedPlot also writes what it logs about the charts (set by the app: its chart log).
pub static LOGGER: std::sync::OnceLock<fn(&str)> = std::sync::OnceLock::new();

/// A line for the chart log (and the terminal).
pub fn log(msg: &str) {
    match LOGGER.get() {
        Some(f) => f(msg),
        None => eprintln!("{msg}"),
    }
}

/// The note of a chart file's tables: beside files TweedPlot made (in its own dot folders),
/// else in a `.notes` folder beside the file. Scanning a big GeoPackage (counting its rows,
/// reading its whole spatial index) takes seconds, so it's done once, not at every start.
fn tables_note(path: &Path) -> PathBuf {
    let ours = path.parent().and_then(|p| p.file_name()).is_some_and(|n| n.to_string_lossy().starts_with('.'));
    if ours {
        return PathBuf::from(format!("{}.tables", path.display()));
    }
    let dir = path.parent().unwrap_or(Path::new(".")).join(".notes");
    let _ = std::fs::create_dir_all(&dir);
    dir.join(format!("{}.tables", path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()))
}

fn open_gpkg(path: &Path) -> Result<Option<(Connection, Vec<TableInfo>)>, ChartError> {
    let note = tables_note(path);
    // the note also records which layers TweedPlot reads (the class list), so a new
    // version that reads more of them (tidal streams, say) looks at every file again
    let stamp = std::fs::metadata(path).ok().map(|m| format!("{} {:?} c{}", m.len(), m.modified().ok(), s57::CLASSES.len()));
    if let (Some(stamp), Ok(text)) = (&stamp, std::fs::read_to_string(&note)) {
        let mut lines = text.lines();
        if lines.next() == Some(stamp.as_str()) {
            let mut tables = Vec::new();
            let mut ok = true;
            for l in lines {
                let f: Vec<&str> = l.split('\t').collect();
                let parsed = (|| {
                    let table = f.first()?.to_string();
                    let (kind, band) = classify(&table)?;
                    let b: Vec<f64> = f.get(4)?.split(',').filter_map(|v| v.parse().ok()).collect();
                    Some(TableInfo {
                        file: path.to_path_buf(),
                        class: if kind == Kind::Feature { s57::class_for(&table) } else { None },
                        rows: f.get(1)?.parse().ok()?,
                        pk: f.get(2)?.to_string(),
                        rtree: f.get(3)?.to_string(),
                        bounds: [*b.first()?, *b.get(1)?, *b.get(2)?, *b.get(3)?],
                        cols: f.get(5)?.split(',').filter(|c| !c.is_empty()).map(str::to_string).collect(),
                        table,
                        kind,
                        band,
                        db: 0,
                    })
                })();
                match parsed {
                    Some(t) => tables.push(t),
                    None => {
                        ok = false;
                        break;
                    }
                }
            }
            if ok {
                if tables.is_empty() {
                    return Ok(None);
                }
                let conn = enc::open_db(path)?;
                return Ok(Some((conn, tables)));
            }
        }
    }
    let got = open_gpkg_scan(path)?;
    if let Some(stamp) = stamp {
        let mut text = format!("{stamp}\n");
        for t in got.iter().flat_map(|g| &g.1) {
            let b = t.bounds;
            text.push_str(&format!("{}\t{}\t{}\t{}\t{},{},{},{}\t{}\n", t.table, t.rows, t.pk, t.rtree, b[0], b[1], b[2], b[3], t.cols.join(",")));
        }
        let _ = std::fs::write(&note, text);
    }
    Ok(got)
}

fn open_gpkg_scan(path: &Path) -> Result<Option<(Connection, Vec<TableInfo>)>, ChartError> {
    let conn = enc::open_db(path)?;
    let found: Vec<(String, String)> = {
        let mut st = conn.prepare(
            "SELECT c.table_name, g.column_name FROM gpkg_contents c
                 JOIN gpkg_geometry_columns g ON g.table_name = c.table_name
                 WHERE c.data_type = 'features'",
        )?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    let db = 0;
    let mut tables = Vec::new();
    let mut any = false;
    for (table, gcol) in found {
        let Some((kind, band)) = classify(&table) else {
            continue;
        };
        let rtree = format!("rtree_{table}_{gcol}");
        let has_rtree: bool = conn.query_row("SELECT count(*) FROM sqlite_master WHERE name = ?1", [&rtree], |r| r.get::<_, i64>(0)).map(|n| n > 0)?;
        if !has_rtree {
            continue;
        }
        let pk: String =
            conn.query_row(&format!("SELECT name FROM pragma_table_info('{table}') WHERE pk = 1"), [], |r| r.get(0)).unwrap_or_else(|_| "fid".into());
        let rows: i64 = conn.query_row(&format!("SELECT count(*) FROM \"{table}\""), [], |r| r.get(0))?;
        let cols: Vec<String> = {
            let mut st = conn.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))?;
            let r = st.query_map([], |r| r.get::<_, String>(0))?;
            r.filter_map(Result::ok).map(|c| c.to_ascii_lowercase()).collect()
        };
        let class = if kind == Kind::Feature { s57::class_for(&table) } else { None };
        let bounds: [f64; 4] = conn
            .query_row(&format!("SELECT min(minx), min(miny), max(maxx), max(maxy) FROM \"{rtree}\""), [], |r| {
                Ok([r.get::<_, Option<f64>>(0)?, r.get(1)?, r.get(2)?, r.get(3)?])
            })
            .map(|v| if v.iter().all(Option::is_some) { [v[0].unwrap(), v[1].unwrap(), v[2].unwrap(), v[3].unwrap()] } else { [0.0, 0.0, -1.0, -1.0] })
            .unwrap_or([-360.0, -90.0, 360.0, 90.0]);
        tables.push(TableInfo { file: path.to_path_buf(), table, kind, band, rows, class, cols, db, rtree, pk, bounds });
        any = true;
    }
    Ok(any.then_some((conn, tables)))
}

/// A point inside a polygon (exterior ring then holes): even-odd over all its rings.
pub fn point_in_polygon(rings: &[geom::Ring], x: f64, y: f64) -> bool {
    let mut c = false;
    for r in rings {
        let n = r.len();
        if n < 3 {
            continue;
        }
        let mut j = n - 1;
        for i in 0..n {
            let (a, b) = (r[i], r[j]);
            if (a[1] > y) != (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
                c = !c;
            }
            j = i;
        }
    }
    c
}

fn classify(table: &str) -> Option<(Kind, u8)> {
    let t = table.to_ascii_lowercase();
    match t.as_str() {
        "wdepth_nelo" => return Some((Kind::WorldDepth, 0)),
        "wdepth_ne" => return Some((Kind::WorldDepth, 1)),
        "wdepth_etopo" => return Some((Kind::WorldDepth, 2)),
        "wdcnt_etopo" => return Some((Kind::WorldContour, 1)),
        _ => {}
    }
    match t.as_str() {
        "mbound_lines" => return Some((Kind::Boundary, 0)),
        "mpi_rules" => return Some((Kind::Rule, 0)),
        "mpi_rules_ln" => return Some((Kind::RuleLine, 0)),
        "mpi_areas_ln" => return Some((Kind::FishArea, 0)),
        _ => {}
    }
    if let Some(r) = t.strip_prefix("gshhs_") {
        let (res, kind) = match r.strip_suffix("_ln") {
            Some(x) => (x, Kind::WorldCoast),
            None => (r, Kind::WorldLand),
        };
        let i = coast::RESOLUTIONS.iter().position(|c| res.starts_with(*c) && res.len() == 1)?;
        return Some((kind, i as u8 + 1));
    }
    // S-57 ENC cells converted by `enc`: "<layer>_enc_b<band>"
    if let Some(i) = t.rfind("_enc_b") {
        let band: u8 = t[i + 6..].parse().ok()?;
        let kind = if t.starts_with("land_area_polygon") {
            Kind::Land
        } else if t.starts_with("lake_polygon") || t.starts_with("river_polygon") {
            Kind::Lake
        } else if t.starts_with("coverage_polygon") {
            Kind::Coverage
        } else if t.starts_with("depth_area") {
            Kind::DepthArea
        } else if t.starts_with("depth_contour") {
            Kind::Contour
        } else if t.starts_with("sounding") {
            Kind::Sounding
        } else if t.starts_with("unsurveyed_area_polygon") {
            Kind::Unsurveyed
        } else if s57::class_for(&t).is_some() {
            Kind::Feature
        } else {
            return None;
        };
        return Some((kind, band));
    }
    if t.contains("coastlines_and_islands") {
        return Some((Kind::Land, 0));
    }
    // Topo50 lakes and rivers: "nz_lake_polygons_topo_150k", "nz_river_polygons_topo_150k"
    if (t.contains("lake_polygons") || t.contains("river_polygons")) && t.contains("topo") {
        return Some((Kind::Lake, 0));
    }
    let kind = if t.starts_with("lake_polygon") || t.starts_with("river_polygon") {
        Kind::Lake
    } else if t.contains("coverage_polygon") {
        Kind::Coverage
    } else if t.contains("depth_area") || t.contains("dredged_area") {
        // dredged channels and berths (S-57 DRGARE): charted with their maintained depth
        // (DRVAL1), and cut out of the depth areas; without them a channel shows whatever a
        // coarser chart has there
        Kind::DepthArea
    } else if t.contains("depth_contour") {
        Kind::Contour
    } else if t.contains("sounding") {
        Kind::Sounding
    } else if t.starts_with("land_area_polygon_hydro") {
        Kind::ChartLand
    } else if t.starts_with("unsurveyed_area_polygon_hydro") {
        Kind::Unsurveyed
    } else if s57::class_for(&t).is_some() {
        Kind::Feature
    } else {
        return None;
    };
    let band = if t.contains("14k_122k") {
        5
    } else if t.contains("122k_190k") {
        4
    } else if t.contains("190k_1350k") {
        3
    } else if t.contains("1350k_11500k") {
        2
    } else if t.contains("115mil") {
        1
    } else {
        return None;
    };
    Some((kind, band))
}

fn unzip_gpkgs(zip_path: &Path, out_dir: &Path) -> Result<Vec<PathBuf>, ChartError> {
    let mut za = zip::ZipArchive::new(std::fs::File::open(zip_path)?)?;
    let mut out = Vec::new();
    for i in 0..za.len() {
        let mut f = za.by_index(i)?;
        let Some(name) = f.enclosed_name().and_then(|p| p.file_name().map(|n| n.to_owned())) else {
            continue;
        };
        if !name.to_string_lossy().to_ascii_lowercase().ends_with(".gpkg") {
            continue;
        }
        let dest = out_dir.join(&name);
        // Which zip each unpacked file came from: a sidecar "<name>.src".
        let src_file = out_dir.join(format!("{}.src", name.to_string_lossy()));
        let zip_name = zip_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let from = std::fs::read_to_string(&src_file).ok();
        // Unpack when missing; when this same zip is newer than the copy (a fresh download of
        // it); or when another zip holds the same layer with more in it. LINZ exports of
        // several layers can be cut to an area, and a small one must not replace the whole
        // country's layer from its own download (or win just by being newer).
        let zip_time = std::fs::metadata(zip_path).and_then(|m| m.modified()).ok();
        let stale = match std::fs::metadata(&dest) {
            Err(_) => true,
            Ok(m) if from.as_deref() == Some(zip_name.as_str()) => match (zip_time, m.modified().ok()) {
                (Some(z), Some(d)) => z > d,
                _ => m.len() != f.size(),
            },
            // unknown origin (unpacked before the sidecar) or another zip: the bigger wins
            Ok(m) => f.size() > m.len(),
        };
        if stale {
            std::fs::create_dir_all(out_dir)?;
            let tmp = dest.with_extension("gpkg.part");
            let mut w = std::fs::File::create(&tmp)?;
            std::io::copy(&mut f, &mut w)?;
            drop(w);
            std::fs::rename(&tmp, &dest)?;
            let _ = std::fs::write(&src_file, &zip_name);
        }
        out.push(dest);
    }
    Ok(out)
}

const BUFFER: f64 = 64.0;

/// Web Mercator projection into one tile's pixel space.
struct TileProj {
    /// Simplification tolerance in tile units (4096 per tile = about 8 per screen pixel).
    tol: f64,
    n: f64,
    x: f64,
    y: f64,
    rect: Rect,
}

impl TileProj {
    fn new(z: u8, x: u32, y: u32) -> Self {
        let e = EXTENT as f64;
        Self {
            tol: if z >= 15 { 1.0 } else { 3.0 },
            n: 2f64.powi(z as i32),
            x: x as f64,
            y: y as f64,
            rect: Rect { x0: -BUFFER, y0: -BUFFER, x1: e + BUFFER, y1: e + BUFFER },
        }
    }

    fn px(&self, p: &[f64; 2]) -> [f64; 2] {
        let e = EXTENT as f64;
        let lat = p[1].clamp(-85.05, 85.05).to_radians();
        let mx = (p[0] + 180.0) / 360.0 * self.n;
        let my = (1.0 - (lat.tan() + 1.0 / lat.cos()).ln() / std::f64::consts::PI) / 2.0 * self.n;
        [(mx - self.x) * e, (my - self.y) * e]
    }

    /// [west, south, east, north] of the tile plus a pixel buffer.
    fn lonlat_bbox(&self, buf: f64) -> [f64; 4] {
        let f = buf / EXTENT as f64;
        let lon = |tx: f64| tx / self.n * 360.0 - 180.0;
        let lat = |ty: f64| {
            let k = std::f64::consts::PI * (1.0 - 2.0 * ty / self.n);
            k.sinh().atan().to_degrees()
        };
        [lon(self.x - f), lat(self.y + 1.0 + f), lon(self.x + 1.0 + f), lat(self.y - f)]
    }

    fn polygons(&self, g: &Geom) -> Option<TileGeom> {
        let Geom::Polygons(polys) = g else {
            return None;
        };
        let mut rings = Vec::new();
        for poly in polys {
            let mut first = true;
            for ring in poly {
                let pts: Vec<[f64; 2]> = ring.iter().map(|p| self.px(p)).collect();
                let mut q = quantise(&clip_ring(&pts, self.rect));
                if q.len() > 2 {
                    q.push(q[0]);
                    q = simplify(&q, self.tol);
                }
                if q.len() > 1 && q.first() == q.last() {
                    q.pop();
                }
                if q.len() < 3 {
                    if first {
                        break; // exterior gone: drop its holes too
                    }
                    continue;
                }
                let a = signed_area(&q);
                if a == 0 {
                    if first {
                        break;
                    }
                    continue;
                }
                if (first && a < 0) || (!first && a > 0) {
                    q.reverse();
                }
                rings.push(q);
                first = false;
            }
        }
        (!rings.is_empty()).then_some(TileGeom::Rings(rings))
    }

    fn lines(&self, g: &Geom) -> Option<TileGeom> {
        let Geom::Lines(lines) = g else { return None };
        let mut out = Vec::new();
        for l in lines {
            let pts: Vec<[f64; 2]> = l.iter().map(|p| self.px(p)).collect();
            for piece in clip_line(&pts, self.rect) {
                let q = simplify(&quantise(&piece), self.tol);
                if q.len() >= 2 {
                    out.push(q);
                }
            }
        }
        (!out.is_empty()).then_some(TileGeom::Lines(out))
    }

    fn points(&self, g: &Geom) -> Option<TileGeom> {
        let Geom::Points(pts) = g else { return None };
        let e = EXTENT as f64;
        let out: Vec<[i32; 2]> = pts
            .iter()
            .map(|p| self.px(p))
            .filter(|p| p[0] >= 0.0 && p[0] < e && p[1] >= 0.0 && p[1] < e)
            .map(|p| [p[0].round() as i32, p[1].round() as i32])
            .collect();
        (!out.is_empty()).then_some(TileGeom::Points(out))
    }
}

#[cfg(test)]
mod edge_tests {
    use super::*;

    #[test]
    fn drops_contour_pieces_along_cell_edges() {
        let g = Geom::Lines(vec![
            vec![[172.9, -36.2365], [172.91, -36.2365], [172.92, -36.2365], [174.4, -36.2365]], // all edge, in short steps: gone
            vec![[174.0, -36.0], [174.01, -36.1], [174.01, -36.3], [174.02, -36.31]],           // a north–south edge in the middle: split
            vec![[174.0, -36.0], [174.01, -36.0], [174.05, -36.02]],                            // short flat piece: kept
            vec![[180.0, -36.2367198], [158.6, -36.2364045]],                                   // the real one: gone
        ]);
        let Geom::Lines(out) = drop_cell_edges(g) else { panic!() };
        assert_eq!(out.len(), 3, "{out:?}");
        assert_eq!(out[0], vec![[174.0, -36.0], [174.01, -36.1]]);
        assert_eq!(out[1], vec![[174.01, -36.3], [174.02, -36.31]]);
        assert_eq!(out[2].len(), 3);
    }
}

#[cfg(test)]
mod tests {

    /// A big area cut to the tile first (clip_big) and then out of a chart's coverage draws the
    /// same in the tile as the whole area cut out of it.
    #[test]
    fn big_areas_cut_to_the_tile_first_draw_the_same() {
        let tp = super::TileProj::new(9, 503, 320);
        let bbox = tp.lonlat_bbox(super::BUFFER);
        let (cx, cy) = ((bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0);
        // an area of 2000 points, ten tiles across, with a hole; a coverage across half the tile
        let ring = |r: f64| -> Vec<[f64; 2]> {
            (0..=2000)
                .map(|i| {
                    let a = i as f64 / 2000.0 * std::f64::consts::TAU;
                    [cx + r * a.cos() * (1.0 + 0.05 * (a * 37.0).sin()), cy + r * 0.7 * a.sin()]
                })
                .collect()
        };
        let span = bbox[2] - bbox[0];
        let area = super::Geom::Polygons(vec![vec![ring(span * 5.0), ring(span * 0.2)]]);
        let cover = geo::MultiPolygon::new(vec![geo::Polygon::new(
            geo::LineString::from(vec![
                (cx, bbox[1] - 1.0),
                (bbox[2] + 1.0, bbox[1] - 1.0),
                (bbox[2] + 1.0, bbox[3] + 1.0),
                (cx, bbox[3] + 1.0),
                (cx, bbox[1] - 1.0),
            ]),
            vec![],
        )]);
        let wide = {
            let (mx, my) = ((bbox[2] - bbox[0]) * 0.1, (bbox[3] - bbox[1]) * 0.1);
            super::clip::Rect { x0: bbox[0] - mx, y0: bbox[1] - my, x1: bbox[2] + mx, y1: bbox[3] + my }
        };
        let near = super::features::clip_big(&area, wide).expect("cut to the tile");
        let size = |g: &super::Geom| match g {
            super::Geom::Polygons(p) => p.iter().flatten().map(Vec::len).sum::<usize>(),
            _ => 0,
        };
        assert!(size(&near) < size(&area) * 6 / 10, "far fewer points to cut (the outer ring is all outside the tile)");
        let drawn = |g: super::Geom| -> f64 {
            let cut = super::features::cut_outside(&g, &cover).unwrap();
            match tp.polygons(&cut) {
                Some(super::TileGeom::Rings(r)) => r.iter().map(|q| super::signed_area(q) as f64).sum(),
                _ => 0.0,
            }
        };
        let (a, b) = (drawn(area.clone()), drawn(near));
        assert!(a.abs() > 1e6, "something drawn ({a})");
        assert!((a - b).abs() / a.abs() < 1e-3, "{a} vs {b}");
    }
    #[test]
    fn drops_seam_strips_only() {
        use geom::Geom;
        let strip = vec![vec![[162.074, -36.2], [180.0, -36.2], [180.0, -35.4], [162.074, -35.4], [162.074, -36.2]]];
        let real = vec![vec![[178.0, -40.0], [180.0, -40.0], [180.0, -38.0], [179.0, -37.5], [178.0, -38.0], [178.0, -40.0]]];
        let small = vec![vec![[179.0, -30.0], [180.0, -30.0], [180.0, -29.0], [179.0, -29.0], [179.0, -30.0]]];
        let mut g = Geom::Polygons(vec![strip.clone(), real.clone(), small.clone()]);
        assert!(!drop_seam_strips(&mut g));
        assert_eq!(g, Geom::Polygons(vec![real, small]));
        let mut only = Geom::Polygons(vec![strip]);
        assert!(drop_seam_strips(&mut only));
    }

    use super::*;

    #[test]
    fn a_small_export_does_not_replace_a_whole_layer() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("racenav-unzip-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mk = |name: &str, bytes: usize| {
            let p = dir.join(name);
            let mut z = zip::ZipWriter::new(std::fs::File::create(&p).unwrap());
            z.start_file("light-points-hydro-122k-190k.gpkg", zip::write::SimpleFileOptions::default()).unwrap();
            z.write_all(&vec![7u8; bytes]).unwrap();
            z.finish().unwrap();
            p
        };
        let out = dir.join(".unzipped");
        let size = || std::fs::metadata(out.join("light-points-hydro-122k-190k.gpkg")).unwrap().len();
        let big = mk("lds-oceania-279layers-GPKG.zip", 5000);
        unzip_gpkgs(&big, &out).unwrap();
        // a later, smaller export holding the same layer: kept out, in either order
        std::thread::sleep(std::time::Duration::from_millis(20));
        let small = mk("lds-oceania-50layers-GPKG.zip", 300);
        unzip_gpkgs(&small, &out).unwrap();
        assert_eq!(size(), 5000);
        unzip_gpkgs(&big, &out).unwrap();
        assert_eq!(size(), 5000);
        // a copy unpacked by an older build (no record of its zip) gives way to a bigger one
        std::fs::remove_file(out.join("light-points-hydro-122k-190k.gpkg.src")).unwrap();
        std::fs::write(out.join("light-points-hydro-122k-190k.gpkg"), vec![1u8; 300]).unwrap();
        unzip_gpkgs(&big, &out).unwrap();
        assert_eq!(size(), 5000);
        // a fresh download of the same zip replaces its own copy, even if smaller
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let big2 = mk("lds-oceania-279layers-GPKG.zip", 4800);
        unzip_gpkgs(&big2, &out).unwrap();
        assert_eq!(size(), 4800);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lakes_are_cut_out_of_land() {
        let sq = |x0: i32, y0: i32, x1: i32, y1: i32| vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        let pos = |mut r: Vec<[i32; 2]>| {
            if signed_area(&r) < 0 {
                r.reverse();
            }
            r
        };
        let land = vec![pos(sq(0, 0, 1000, 1000))];
        // two overlapping lakes (Topo50 and a chart's) and an island in the first
        let mut island = pos(sq(300, 300, 350, 350));
        island.reverse();
        let water = vec![pos(sq(200, 200, 600, 600)), island, pos(sq(500, 500, 700, 700))];
        let out = cut_water(land, water);
        let area: i64 = out.iter().map(|r| signed_area(r)).sum::<i64>() / 2;
        // land 1e6 − (160000 + 40000 − 10000 overlap) + island 2500
        assert_eq!(area, 1_000_000 - 190_000 + 2_500, "{out:?}");
        assert!(out.iter().filter(|r| signed_area(r) > 0).count() == 2); // the land and the island
    }

    #[test]
    fn chart_skin_does_not_draw_far_below_its_scale() {
        assert!(!band_visible(2, 2, 3, Some(SKIN_EARLY)));
        assert!(band_visible(5, 2, 7, Some(SKIN_EARLY)));
        assert!(band_visible(3, 2, 3, None));
        assert!(!band_visible(2, 2, 3, None));
        // ENC skins come SKIN_EARLY_ENC zooms early: band 5 (harbour, zoom 13) from 13 less that
        assert!(band_visible(band_minzoom(5) - SKIN_EARLY_ENC, 5, 15, Some(SKIN_EARLY_ENC)));
        assert!(!band_visible(band_minzoom(5) - SKIN_EARLY_ENC - 1, 5, 15, Some(SKIN_EARLY_ENC)));
    }

    #[test]
    fn classifies_linz_tables() {
        assert_eq!(classify("depth_area_polygon_hydro_14k_122k"), Some((Kind::DepthArea, 5)));
        assert_eq!(classify("dredged_area_polygon_hydro_122k_190k"), Some((Kind::DepthArea, 4)));
        // a square with a square hole: inside the ring, not in the hole
        let sq = |a: f64, b: f64| vec![[a, a], [b, a], [b, b], [a, b], [a, a]];
        let poly = vec![sq(0.0, 10.0), sq(4.0, 6.0)];
        assert!(point_in_polygon(&poly, 1.0, 1.0) && !point_in_polygon(&poly, 5.0, 5.0) && !point_in_polygon(&poly, 11.0, 5.0));
        assert_eq!(classify("depth_contour_polyline_hydro_1350k_11500k"), Some((Kind::Contour, 2)));
        assert_eq!(classify("sounding_points_hydro_115mil_and_smaller"), Some((Kind::Sounding, 1)));
        assert_eq!(classify("nz_coastlines_and_islands_polygons_topo_150k"), Some((Kind::Land, 0)));
        assert_eq!(classify("land_area_polygon_hydro_122k_190k"), Some((Kind::ChartLand, 4)));
        assert_eq!(classify("unsurveyed_area_polygon_hydro_122k_190k"), Some((Kind::Unsurveyed, 4)));
        assert_eq!(classify("unsurveyed_area_polygon_hydro_enc_b5"), Some((Kind::Unsurveyed, 5)));
        assert_eq!(classify("nz_lake_polygons_topo_150k"), Some((Kind::Lake, 0)));
        assert_eq!(classify("nz_river_polygons_topo_150k"), Some((Kind::Lake, 0)));
        assert_eq!(classify("lake_polygon_hydro_14k_122k"), Some((Kind::Lake, 5)));
        assert_eq!(classify("river_polygon_hydro_190k_1350k"), Some((Kind::Lake, 3)));
        assert_eq!(classify("something_else"), None);
        assert_eq!(classify("light_points_hydro_190k_1350k"), Some((Kind::Feature, 3)));
        assert_eq!(classify("building_single_points_hydro_190k_1350k"), None);
    }

    #[test]
    fn date_line_shifts() {
        assert_eq!(wrap_shifts([170.0, -45.0, 175.0, -40.0]), vec![0.0]);
        assert_eq!(wrap_shifts([-177.0, -45.0, -175.0, -43.0]), vec![0.0, 360.0]);
        assert_eq!(wrap_shifts([179.0, -45.0, 180.1, -43.0]), vec![0.0, -360.0]);
        let mut g = Geom::Points(vec![[183.5, -44.0]]);
        shift_geom(&mut g, -360.0);
        assert!(matches!(g, Geom::Points(ref p) if (p[0][0] + 176.5).abs() < 1e-9));
        assert!(inside([-176.9, -44.4, -176.1, -43.6], TOPO50_AREA));
    }

    #[test]
    fn contour_shallow_side() {
        // a 0-2 m area west of x = 1, a 2-5 m area from 1 to 2, 5-10 m east of 2
        let sq = |x0: f64, x1: f64| vec![vec![vec![[x0, 0.0], [x1, 0.0], [x1, 1.0], [x0, 1.0], [x0, 0.0]]]];
        let mut a = DepthSides::default();
        a.add(4, 0.0, Some(2.0), &sq(0.0, 1.0));
        a.add(4, 2.0, Some(5.0), &sq(1.0, 2.0));
        a.add(4, 5.0, Some(10.0), &sq(2.0, 3.0));
        a.add(3, 0.0, Some(3.0), &sq(0.0, 1.5));
        a.add(3, 3.0, Some(10.0), &sq(1.5, 3.0));
        let line = |x: f64| Geom::Lines(vec![vec![[x, 0.2], [x, 0.8]]]);
        assert_eq!(a.shallow_side(4, 2.0, &line(1.0), [-9.0, -9.0, 9.0, 9.0]), Some(0.0));
        assert_eq!(a.shallow_side(4, 5.0, &line(2.0), [-9.0, -9.0, 9.0, 9.0]), Some(2.0));
        // a smaller-scale chart's contour where a larger-scale chart's areas are shown:
        // band 3's 3 m contour at x = 1.5 has band 4's water on both sides, so it isn't
        // the safety contour
        assert_eq!(a.shallow_side(3, 3.0, &line(1.5), [-9.0, -9.0, 9.0, 9.0]), None);
        // nor a contour with no area beside it
        assert_eq!(a.shallow_side(4, 10.0, &line(5.0), [-9.0, -9.0, 9.0, 9.0]), None);
        // safety contour 3: the 5 m contour (2 < 3 <= 5), not the 2 m one
        let is_sc = |v: f64, x: f64| a.shallow_side(4, v, &line(x), [-9.0, -9.0, 9.0, 9.0]).is_some_and(|sh| sh < 3.0 && 3.0 <= v);
        assert!(is_sc(5.0, 2.0) && !is_sc(2.0, 1.0));
        // band 3's contour where band 4 shows on one side only (a seam): not taken either
        let mut b = DepthSides::default();
        b.add(3, 0.0, Some(3.0), &sq(0.0, 1.5));
        b.add(3, 3.0, Some(10.0), &sq(1.5, 3.0));
        b.add(4, 5.0, Some(10.0), &sq(1.5, 3.0));
        assert_eq!(b.shallow_side(3, 3.0, &line(1.5), [-9.0, -9.0, 9.0, 9.0]), None);
        // a long contour is judged where the tile is: band 4's 5 m edge, from far off
        let long = Geom::Lines(vec![vec![[2.0, -50.0], [2.0, 0.9]]]);
        assert_eq!(a.shallow_side(4, 5.0, &long, [1.5, 0.1, 2.5, 0.8]), Some(2.0));
        assert_eq!(clip_segment([0.0, 0.0], [4.0, 0.0], [1.0, -1.0, 2.0, 1.0]), Some(([1.0, 0.0], [2.0, 0.0])));
        assert_eq!(clip_segment([0.0, 5.0], [4.0, 5.0], [1.0, -1.0, 2.0, 1.0]), None);
    }

    #[test]
    fn tile_bbox_round_trip() {
        // Tile containing Nelson at z12.
        let tp = TileProj::new(12, 4019, 2525);
        let b = tp.lonlat_bbox(0.0);
        let sw = tp.px(&[b[0], b[1]]);
        let ne = tp.px(&[b[2], b[3]]);
        assert!(sw[0].abs() < 1e-6 && (sw[1] - 4096.0).abs() < 1e-6);
        assert!((ne[0] - 4096.0).abs() < 1e-6 && ne[1].abs() < 1e-6);
    }
}

/// The marker that says a chart or depth file is to be deleted: Windows can't delete a file
/// another thread still has open, so it is left out from then on and deleted when it can be.
pub fn deleted_marker(p: &Path) -> std::path::PathBuf {
    let mut m = p.as_os_str().to_owned();
    m.push(".deleted");
    std::path::PathBuf::from(m)
}

/// Delete the files in `dir` marked for deletion (and their markers) that can be deleted now.
pub fn purge_deleted(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let m = e.path();
        if m.extension().is_some_and(|x| x == "deleted") {
            let f = m.with_extension("");
            let gone = match std::fs::remove_file(&f) {
                Ok(()) => true,
                Err(e) => e.kind() == std::io::ErrorKind::NotFound,
            };
            if gone {
                let _ = std::fs::remove_file(&m);
            }
        }
    }
}

#[cfg(test)]
mod deleted_tests {
    #[test]
    fn marked_files_are_purged_and_unmarked_ones_kept() {
        let d = std::env::temp_dir().join(format!("tp_purge_{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let a = d.join("a.gpkg");
        let b = d.join("b.gpkg");
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&b, b"x").unwrap();
        std::fs::write(super::deleted_marker(&a), b"").unwrap();
        // a marker whose file is already gone is tidied too
        std::fs::write(super::deleted_marker(&d.join("c.gpkg")), b"").unwrap();
        super::purge_deleted(&d);
        assert!(!a.exists() && !super::deleted_marker(&a).exists());
        assert!(!super::deleted_marker(&d.join("c.gpkg")).exists());
        assert!(b.exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}

/// A coverage (geo) as a chart geometry, for projecting into a tile.
fn multipolygon_geom(mp: &geo::MultiPolygon<f64>) -> Geom {
    let ring = |l: &geo::LineString<f64>| -> geom::Ring { l.coords().map(|c| [c.x, c.y]).collect() };
    Geom::Polygons(mp.0.iter().map(|p| std::iter::once(ring(p.exterior())).chain(p.interiors().iter().map(ring)).collect()).collect())
}
