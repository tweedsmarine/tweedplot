//! Drawing LINZ hydrographic features (lights, buoys, beacons, dangers, areas)
//! into the vector tiles, looking one up for its details, and listing the
//! dangers a route must avoid.
//!
//! MVT layers added:
//!
//! | Layer | Content | Properties |
//! | --- | --- | --- |
//! | `fpt`  | point features | `cls` (S-57 class), `icon`, `lbl`, `name`, `t`, `fid`, `band`, `minz` |
//! | `fln`  | lines (cables, pipelines, leading lines, tracks) | `cls`, `name`, `t`, `fid`, `band`, `minz` |
//! | `far`  | areas (restricted, farms, anchorages, ...) | `cls`, `cat`, `name`, `t`, `fid`, `band`, `minz` |
//! | `lsec` | light sector arcs and limits | `col` (r, g, w, o), `k` (arc, leg), `minz` |
//!
//! A feature class may exist in several scale bands: points from a coarser
//! band are left out where the finer band has one of the same class within
//! 150 m, and a line or area from a coarser band where the finer band charts
//! the water (its depth areas cover most of the feature). That is decided feature by feature, not tile by
//! tile, so a feature never changes shape at a tile edge.
//!
//! Hazards to the vessel (rocks, wrecks, obstructions, piles, platforms, marine
//! farms, hulks, bridges, overhead cables and pipelines) are never hidden by
//! zoom: every band is searched at every zoom, SCAMIN is ignored for them (it
//! still comes through as `minz`, for those deeper than the safety contour), and
//! they carry `hz` = 1 so the chart draws them whatever else is switched off.
//! Where they would pile up at small scales they are thinned to one per few
//! pixels, keeping the most dangerous, and an area too small to see is also
//! drawn as its symbol. (IMO's ECDIS performance standard keeps isolated
//! dangers in the display base, which can't be removed; small-scale chart
//! displays dropping a reef were behind the Vestas Wind stranding in 2014.)
//! Marine farms are the exception: they follow their SCAMIN, from `FARM_ZOOM` at
//! the latest, and carry no `hz` (see `FARM_ZOOM`).
//!
//! Other properties: `db` = 1 on what IMO's ECDIS performance standard puts in the
//! display base besides dangers (buoys and beacons, ships' routeing); `wd` on a rock,
//! wreck or obstruction is the least DRVAL1 of the depth areas at and just around it
//! (its own band; land counts as 0), so the chart can
//! give an isolated danger (shallower than the safety contour, in water deeper than
//! it: S-52 UDWHAZ05) the isolated danger symbol, and `nd` = 1 marks one charted as
//! not dangerous; `rot` turns a symbol with the chart (a traffic lane's arrow).

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use rstar::{
    primitives::{GeomWithData, Rectangle},
    RTree, AABB,
};

use crate::clip::{clip_line, quantise};
use crate::geom::{parse_gpkg, Geom, Ring};
use crate::mvt::{Layer, TileGeom, Value, EXTENT};

/// The IHO symbols that only say "there is information or a restriction here" at an area's middle:
/// information area (INFARE51), entry restricted or prohibited (ENTRES51, 61, 71), and caution
/// area (CTNARE51). Several of one of these within [`INFO_AREA_SPACING`] are drawn as one.
const INFO_AREA_SYMBOLS: [&str; 5] = ["INFARE51", "ENTRES51", "ENTRES61", "ENTRES71", "CTNARE51"];
/// About 7 mm on the screen, in tile units (4096 to a 512 px tile, at about 4 px a millimetre).
const INFO_AREA_SPACING: f64 = 7.0 * 4.0 * 8.0;
use crate::s57::{self, Attrs, Geo, Light, TILE_COLS};
use crate::{band_minzoom, geom_bounds, ChartStore, Kind, TableInfo, TileProj};

type CoveragePolygon = (u8, [f64; 4], geo::Polygon<f64>);
type FeatureBoundsTree = RTree<GeomWithData<Rectangle<(f64, f64)>, (u8, f64)>>;

fn bounds_tree(entries: impl IntoIterator<Item = ([f64; 4], (u8, f64))>) -> FeatureBoundsTree {
    RTree::bulk_load(entries.into_iter().map(|(b, data)| GeomWithData::new(Rectangle::from_corners((b[0], b[1]), (b[2], b[3])), data)).collect())
}

fn bounds_envelope(b: [f64; 4]) -> AABB<(f64, f64)> {
    AABB::from_corners((b[0], b[1]), (b[2], b[3]))
}

pub(crate) struct CoverageIndex {
    pub polygons: Vec<CoveragePolygon>,
    tree: RTree<GeomWithData<Rectangle<(f64, f64)>, usize>>,
}

impl CoverageIndex {
    fn new(polygons: Vec<CoveragePolygon>) -> Self {
        let tree = RTree::bulk_load(
            polygons.iter().enumerate().map(|(i, (_, b, _))| GeomWithData::new(Rectangle::from_corners((b[0], b[1]), (b[2], b[3])), i)).collect(),
        );
        Self { polygons, tree }
    }

    pub(crate) fn intersecting(&self, b: [f64; 4]) -> impl Iterator<Item = &CoveragePolygon> {
        let envelope = AABB::from_corners((b[0], b[1]), (b[2], b[3]));
        self.tree.locate_in_envelope_intersecting(&envelope).map(|entry| &self.polygons[entry.data])
    }
}

/// Area classes the app outlines itself when the IHO rules don't (chartfeatures.js: f-area-dash,
/// f-area-grey).
fn outlined_class(code: &str) -> bool {
    matches!(
        code,
        "RESARE"
            | "ACHARE"
            | "MARCUL"
            | "CBLARE"
            | "CTNARE"
            | "PRCARE"
            | "ISTZNE"
            | "TSSCRS"
            | "TSSRON"
            | "FAIRWY"
            | "FERYRT"
            | "UNKNWN"
            | "DMPGRD"
            | "OBSTRN"
            | "WEDKLP"
    )
}

/// How close (degrees, about half a metre) a boundary has to run to a chart limit to be taken
/// for it.
const EDGE_TOL: f64 = 5e-6;

/// The chart limits near a tile: every cell's coverage outline (S-57 M_COVR), whatever its
/// band. An area is cut at its cell's limit (where the next cell carries on with it) and, from
/// a coarser chart, at a finer chart's coverage: those cuts are not the area's boundary, and an
/// ECDIS doesn't draw them (S-57 masks such edges).
pub(crate) struct CoverEdges(RTree<GeomWithData<Rectangle<(f64, f64)>, ([f64; 2], [f64; 2])>>);

impl CoverEdges {
    pub(crate) fn new(store: &ChartStore, bbox: [f64; 4]) -> Self {
        let mut segs = Vec::new();
        for (_, _, poly) in store.coverage().intersecting(bbox) {
            for ring in std::iter::once(poly.exterior()).chain(poly.interiors()) {
                for w in ring.0.windows(2) {
                    let (a, b) = ([w[0].x, w[0].y], [w[1].x, w[1].y]);
                    // only the edges reaching the tile (with the tolerance)
                    if a[0].max(b[0]) + EDGE_TOL < bbox[0]
                        || a[0].min(b[0]) - EDGE_TOL > bbox[2]
                        || a[1].max(b[1]) + EDGE_TOL < bbox[1]
                        || a[1].min(b[1]) - EDGE_TOL > bbox[3]
                    {
                        continue;
                    }
                    segs.push(GeomWithData::new(
                        Rectangle::from_corners((a[0].min(b[0]) - EDGE_TOL, a[1].min(b[1]) - EDGE_TOL), (a[0].max(b[0]) + EDGE_TOL, a[1].max(b[1]) + EDGE_TOL)),
                        (a, b),
                    ));
                }
            }
        }
        Self(RTree::bulk_load(segs))
    }

    #[cfg(test)]
    fn from_rings(rings: &[Ring]) -> Self {
        let mut segs = Vec::new();
        for r in rings {
            for w in r.windows(2) {
                let (a, b) = (w[0], w[1]);
                segs.push(GeomWithData::new(
                    Rectangle::from_corners((a[0].min(b[0]) - EDGE_TOL, a[1].min(b[1]) - EDGE_TOL), (a[0].max(b[0]) + EDGE_TOL, a[1].max(b[1]) + EDGE_TOL)),
                    (a, b),
                ));
            }
        }
        Self(RTree::bulk_load(segs))
    }

    /// Whether `p` lies on a chart limit.
    fn on(&self, p: [f64; 2]) -> bool {
        let env = AABB::from_corners((p[0] - EDGE_TOL, p[1] - EDGE_TOL), (p[0] + EDGE_TOL, p[1] + EDGE_TOL));
        self.0.locate_in_envelope_intersecting(&env).any(|s| seg_dist(p, s.data.0, s.data.1) <= EDGE_TOL)
    }

    /// Whether the segment a-b runs along a chart limit (its ends and middle all on one).
    fn along(&self, a: [f64; 2], b: [f64; 2]) -> bool {
        self.0.size() > 0 && self.on(a) && self.on(b) && self.on([(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0])
    }
}

/// Distance from p to the segment a-b (degrees, flat: only compared with a tiny tolerance).
fn seg_dist(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> f64 {
    let d = [b[0] - a[0], b[1] - a[1]];
    let l2 = d[0] * d[0] + d[1] * d[1];
    let t = if l2 == 0.0 { 0.0 } else { (((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / l2).clamp(0.0, 1.0) };
    let q = [a[0] + d[0] * t, a[1] + d[1] * t];
    ((p[0] - q[0]).powi(2) + (p[1] - q[1]).powi(2)).sqrt()
}

/// An area's boundary as lines, without the pieces along chart limits (cell limits and the
/// cuts at a finer chart's coverage): those would draw the charts' outlines across the sea
/// wherever the area is split between charts.
pub(crate) fn real_outline(g: &Geom, edges: &CoverEdges) -> Geom {
    let Geom::Polygons(polys) = g else { return Geom::Lines(vec![]) };
    let mut out: Vec<Vec<[f64; 2]>> = Vec::new();
    for rings in polys {
        for r in rings {
            let n = r.len();
            if n < 2 {
                continue;
            }
            let keep: Vec<bool> = r.windows(2).map(|w| !edges.along(w[0], w[1])).collect();
            if keep.iter().all(|k| *k) {
                out.push(r.clone());
                continue;
            }
            // the runs of kept segments, joined round the ring's start
            let m = keep.len();
            let Some(start) = (0..m).find(|&i| !keep[i]) else { continue };
            let mut cur: Vec<[f64; 2]> = Vec::new();
            for k in 1..=m {
                let i = (start + k) % m;
                if keep[i] {
                    if cur.is_empty() {
                        cur.push(r[i]);
                    }
                    cur.push(r[i + 1]);
                } else if cur.len() >= 2 {
                    out.push(std::mem::take(&mut cur));
                } else {
                    cur.clear();
                }
            }
            if cur.len() >= 2 {
                out.push(cur);
            }
        }
    }
    Geom::Lines(out)
}

/// Hazards to the vessel: shown at every zoom (see the module notes).
pub fn is_hazard(code: &str) -> bool {
    matches!(code, "UWTROC" | "WRECKS" | "OBSTRN" | "PILPNT" | "OFSPLF" | "MARCUL" | "HULKES" | "BRIDGE" | "CBLOHD" | "PIPOHD")
}

/// Information a stranger entering port needs to find early (pilot boarding, radio
/// calling-in points, signal and rescue stations): shown from `INFO_ZOOM` whatever the
/// chart's SCAMIN, which often hides them until the harbour chart.
/// Classes IMO's ECDIS performance standard puts in the display base (with the dangers):
/// buoys and beacons, whether aids to navigation or not, and traffic routeing systems.
pub fn is_display_base(code: &str) -> bool {
    code.starts_with("BOY") || code.starts_with("BCN") || matches!(code, "TSSLPT" | "TSSBND" | "TSSCRS" | "TSSRON" | "TSEZNE" | "TSELNE" | "ISTZNE")
}

/// Charted as not dangerous to surface navigation (S-52 leaves these out of the
/// isolated-danger test): a non-dangerous wreck or distributed remains, foul ground.
fn not_dangerous(code: &str, a: &Attrs) -> bool {
    match code {
        "WRECKS" => matches!(a.first("catwrk"), Some(1 | 3)),
        "OBSTRN" => matches!(a.first("catobs"), Some(5..=7)),
        _ => false,
    }
}

/// The depth areas of a tile, to find the water a danger lies in.
pub(crate) struct DepthAreas(Vec<(u8, f64, [f64; 4], Vec<Ring>)>);

impl DepthAreas {
    /// One band's depth areas in `bbox`.
    pub(crate) fn load_band(store: &ChartStore, band: u8, bbox: [f64; 4]) -> Self {
        let mut v = Vec::new();
        for t in store.tables.iter().filter(|t| t.kind == Kind::DepthArea && t.band == band) {
            store.query(t, bbox, &["drval1"], |vals, g| {
                if let (Some(d1), Geom::Polygons(polys)) = (vals[0], g) {
                    for rings in polys {
                        let Some(outer) = rings.first() else { continue };
                        let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
                        for p in outer {
                            b = [b[0].min(p[0]), b[1].min(p[1]), b[2].max(p[0]), b[3].max(p[1])];
                        }
                        v.push((band, d1, b, rings));
                    }
                }
            });
        }
        DepthAreas(v)
    }

    fn load(store: &ChartStore, bbox: [f64; 4]) -> Self {
        let mut v = Vec::new();
        store.for_each_depth_band(bbox, |band, d1, _, rings| {
            if let (Some(d1), Some(outer)) = (d1, rings.first()) {
                let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
                for p in outer {
                    b = [b[0].min(p[0]), b[1].min(p[1]), b[2].max(p[0]), b[3].max(p[1])];
                }
                v.push((band, d1, b, rings.to_vec()));
            }
        });
        DepthAreas(v)
    }

    /// DRVAL1 of the depth area at `p` in the band, if any.
    fn at(&self, band: u8, p: [f64; 2]) -> Option<f64> {
        self.0
            .iter()
            .filter(|(b, _, bb, _)| *b == band && p[0] >= bb[0] && p[0] <= bb[2] && p[1] >= bb[1] && p[1] <= bb[3])
            .find(|(_, _, _, rings)| crate::point_in_polygon(rings, p[0], p[1]))
            .map(|(_, d1, _, _)| *d1)
    }

    /// The water a danger lies in, for the isolated danger test: the least DRVAL1 of the
    /// danger's own band at it and around it, about half a millimetre away at the band's
    /// scale. As S-52 looks in the danger's own cell, other bands don't count. Land or no
    /// depth area there counts as dry, so a rock at the foot of a cliff, or one on the
    /// edge of shallower water the shading already shows, isn't an isolated danger; one
    /// with deep water all round is. None where the band has no depth area at the danger.
    pub(crate) fn around(&self, band: u8, p: [f64; 2]) -> Option<f64> {
        let mut least = self.at(band, p)?;
        let r_m = match band {
            0 | 1 => 2500.0,
            2 => 700.0,
            3 => 200.0,
            4 => 50.0,
            5 => 20.0,
            _ => 10.0,
        };
        let (dlat, dlon) = (r_m / 111_320.0, r_m / (111_320.0 * p[1].to_radians().cos().max(0.05)));
        for k in 0..8 {
            let a = k as f64 * std::f64::consts::FRAC_PI_4;
            let q = [p[0] + dlon * a.cos(), p[1] + dlat * a.sin()];
            least = least.min(self.at(band, q).unwrap_or(0.0));
        }
        Some(least)
    }
}

pub fn is_info(code: &str) -> bool {
    matches!(code, "PILBOP" | "RDOCAL" | "SISTAT" | "RSCSTA")
}
pub const INFO_ZOOM: f64 = 9.0;
/// Marine farms: hazards, but drawn from their chart's SCAMIN as on an ECDIS, not at every zoom
/// (the Marlborough Sounds' hundreds of farms, each charted on several charts, buried the
/// small-scale chart), and from this zoom (about 1:70,000) at the latest whatever their SCAMIN.
/// Routing keeps off them at every zoom (`for_each_danger`).
pub const FARM_ZOOM: f64 = 12.0;

/// A hazard shown at every zoom, whatever its chart's SCAMIN (a marine farm follows it).
fn always_shown(code: &str) -> bool {
    is_hazard(code) && code != "MARCUL"
}
const HAZARD_CLIP_MIN_ZOOM: u8 = 7;

thread_local! {
    /// Where the features part of the tile drawn on this thread went (for the tile log).
    pub(crate) static FEATURE_TIMES: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
}

/// Below this zoom (smaller than about 1:1,500,000 in New Zealand waters) lights are drawn
/// without their sectors, characteristics and labels, and the tide and tidal stream symbols are
/// left out: at those scales they only cover each other (a 20 mm sector circle per light).
pub(crate) const SMALL_SCALE_ZOOM: u8 = 7;

/// Hazards at small scales (zoom 11 and out). Where several would stand on top of each other
/// (their symbols are about 5 mm across), only the most dangerous of them is drawn; out to zoom
/// 9, none within [`HAZARD_COAST_PX`] of the land, where the coast itself is the danger. A
/// danger standing on its own in open water is always drawn. From zoom 12 every one is.
fn thin_hazards<P>(z: u8, mut cand: Vec<(f64, [i32; 2], P)>, land: &[Vec<[i32; 2]>]) -> Vec<([i32; 2], P)> {
    // tile units, 8 per screen pixel
    let spread: i64 = if z >= 12 {
        0
    } else if z >= 9 {
        120
    } else {
        160
    };
    if spread == 0 {
        return cand.into_iter().map(|(_, q, p)| (q, p)).collect();
    }
    cand.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
    let near_land = z < HAZARD_COAST_ZOOM && !land.is_empty();
    let rings: Vec<([i32; 4], &Vec<[i32; 2]>)> = if near_land {
        land.iter()
            .filter(|r| r.len() >= 3)
            .map(|r| {
                let b = r.iter().fold([i32::MAX, i32::MAX, i32::MIN, i32::MIN], |b, p| [b[0].min(p[0]), b[1].min(p[1]), b[2].max(p[0]), b[3].max(p[1])]);
                (b, r)
            })
            .collect()
    } else {
        Vec::new()
    };
    let d = (HAZARD_COAST_PX * 8) as i64;
    let by_land = |q: [i32; 2]| {
        rings.iter().any(|(b, r)| {
            let (x, y) = (q[0] as i64, q[1] as i64);
            if x < b[0] as i64 - d || x > b[2] as i64 + d || y < b[1] as i64 - d || y > b[3] as i64 + d {
                return false;
            }
            point_in_ring(q, r) || ring_within(q, r, d)
        })
    };
    let mut grid: HashMap<(i64, i64), Vec<[i32; 2]>> = HashMap::new();
    let mut out = Vec::new();
    for (_, q, p) in cand {
        let (cx, cy) = (q[0] as i64 / spread, q[1] as i64 / spread);
        let crowded = (-1..=1).any(|dx| {
            (-1..=1).any(|dy| {
                grid.get(&(cx + dx, cy + dy)).is_some_and(|v| {
                    v.iter().any(|k| {
                        let (ex, ey) = ((k[0] - q[0]) as i64, (k[1] - q[1]) as i64);
                        ex * ex + ey * ey < spread * spread
                    })
                })
            })
        });
        if crowded || (near_land && by_land(q)) {
            continue;
        }
        grid.entry((cx, cy)).or_default().push(q);
        out.push((q, p));
    }
    out
}

/// Out to this zoom hazards next to the land are left out (see [`thin_hazards`]).
const HAZARD_COAST_ZOOM: u8 = 10;
/// How near the land (screen pixels) a hazard is left out at those zooms.
const HAZARD_COAST_PX: i32 = 10;

/// A line or area of more than [`BIG_POINTS`] points that reaches outside `r`, cut to `r`
/// (None: leave it as it is). Lines become the pieces inside; an area whose outside ring is cut
/// away entirely is left out, with its holes.
pub(crate) fn clip_big(g: &Geom, r: crate::clip::Rect) -> Option<Geom> {
    let n = match g {
        Geom::Points(_) => return None,
        Geom::Lines(l) => l.iter().map(Vec::len).sum::<usize>(),
        Geom::Polygons(p) => p.iter().flatten().map(Vec::len).sum::<usize>(),
    };
    let b = geom_bounds(g);
    if n <= BIG_POINTS || (b[0] >= r.x0 && b[2] <= r.x1 && b[1] >= r.y0 && b[3] <= r.y1) {
        return None;
    }
    Some(match g {
        Geom::Points(_) => return None,
        Geom::Lines(l) => Geom::Lines(l.iter().flat_map(|line| crate::clip::clip_line(line, r)).filter(|p| p.len() >= 2).collect()),
        Geom::Polygons(p) => Geom::Polygons(
            p.iter()
                .filter_map(|rings| {
                    let outer = crate::clip::clip_ring(rings.first()?, r);
                    (outer.len() >= 3)
                        .then(|| std::iter::once(outer).chain(rings[1..].iter().map(|h| crate::clip::clip_ring(h, r)).filter(|h| h.len() >= 3)).collect())
                })
                .collect(),
        ),
    })
}

/// A ring with the points that move it less than `tol` left out (Douglas–Peucker, kept closed
/// as given). Rings of a few points, and a `tol` of 0, are left as they are.
pub(crate) fn thin_ring(ring: &[[f64; 2]], tol: f64) -> Vec<[f64; 2]> {
    let n = ring.len();
    if n <= 8 || tol <= 0.0 {
        return ring.to_vec();
    }
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;
    // the far point from the first splits the ring, so the two halves are open lines
    let far = (1..n - 1).max_by(|&a, &b| d2(ring[0], ring[a]).total_cmp(&d2(ring[0], ring[b]))).unwrap_or(n / 2);
    keep[far] = true;
    let mut todo = vec![(0usize, far), (far, n - 1)];
    let t2 = tol * tol;
    while let Some((i, j)) = todo.pop() {
        if j <= i + 1 {
            continue;
        }
        let (a, b) = (ring[i], ring[j]);
        let (mut best, mut at) = (0.0, 0);
        for (k, p) in ring.iter().enumerate().take(j).skip(i + 1) {
            let d = seg_d2(*p, a, b);
            if d > best {
                best = d;
                at = k;
            }
        }
        if best > t2 {
            keep[at] = true;
            todo.push((i, at));
            todo.push((at, j));
        }
    }
    ring.iter().zip(keep).filter(|(_, k)| *k).map(|(p, _)| *p).collect()
}

fn d2(a: [f64; 2], b: [f64; 2]) -> f64 {
    (a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)
}

/// The squared distance from `p` to the segment `a`–`b`.
fn seg_d2(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> f64 {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let l2 = dx * dx + dy * dy;
    if l2 == 0.0 {
        return d2(p, a);
    }
    let t = (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2).clamp(0.0, 1.0);
    d2(p, [a[0] + t * dx, a[1] + t * dy])
}

/// Lines and areas with more points than this are cut to the tile before the coverage cut.
const BIG_POINTS: usize = plugin_api::protocol::CLIP_POINTS;

fn point_in_ring(q: [i32; 2], r: &[[i32; 2]]) -> bool {
    let (x, y) = (q[0] as f64, q[1] as f64);
    let mut inside = false;
    let mut j = r.len() - 1;
    for i in 0..r.len() {
        let (xi, yi, xj, yj) = (r[i][0] as f64, r[i][1] as f64, r[j][0] as f64, r[j][1] as f64);
        if (yi > y) != (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Whether any edge of the ring passes within `d` tile units of `q`.
fn ring_within(q: [i32; 2], r: &[[i32; 2]], d: i64) -> bool {
    let (px, py) = (q[0] as f64, q[1] as f64);
    let d2 = (d * d) as f64;
    r.iter().zip(r.iter().cycle().skip(1)).any(|(a, b)| {
        let (ax, ay, bx, by) = (a[0] as f64, a[1] as f64, b[0] as f64, b[1] as f64);
        let (vx, vy) = (bx - ax, by - ay);
        let l2 = vx * vx + vy * vy;
        let t = if l2 == 0.0 { 0.0 } else { (((px - ax) * vx + (py - ay) * vy) / l2).clamp(0.0, 1.0) };
        let (cx, cy) = (ax + t * vx - px, ay + t * vy - py);
        cx * cx + cy * cy <= d2
    })
}

fn clip_coverage_for(hazard: bool, z: u8) -> bool {
    !hazard || z >= HAZARD_CLIP_MIN_ZOOM
}

/// A finer chart's lines and areas are read two zooms before that chart is drawn, for
/// the ones a coarser chart already shows (its copy can be cut off at its cell's edge):
/// see `shown_from`.
fn early_band(z: u8, t: &TableInfo) -> bool {
    z < band_minzoom(t.band) && z + 2 >= band_minzoom(t.band) && t.class.is_some_and(|c| c.geo != Geo::Point)
}

/// How dangerous a hazard point is, lower first: drying or awash, then of unknown
/// depth, then by depth over it; other hazards after.
fn hazard_rank(code: &str, a: &Attrs) -> f64 {
    match code {
        "UWTROC" | "WRECKS" | "OBSTRN" => match a.first("watlev") {
            Some(1) | Some(2) | Some(4) | Some(5) => -2.0,
            _ => a.num("valsou").unwrap_or(-1.0),
        },
        _ => 1000.0,
    }
}

// Shape operations with Clipper2 (a pure Rust port) on lon/lat scaled to integers:
// i_overlay (inside the geo crate's BooleanOps) ran away on some charts, asking for
// tens of gigabytes.
const SCALE: f64 = 1e7;

fn to_path(r: &[[f64; 2]], outer: bool) -> clipper2_rust::Path64 {
    let mut p: clipper2_rust::Path64 = r.iter().map(|q| clipper2_rust::Point64::new((q[0] * SCALE).round() as i64, (q[1] * SCALE).round() as i64)).collect();
    p.dedup();
    while p.len() > 1 && p.first() == p.last() {
        p.pop();
    }
    // outer rings anticlockwise, holes clockwise, so the non-zero rule merges overlaps
    let a: f64 = (0..p.len())
        .map(|k| {
            let (u, v) = (p[k], p[(k + 1) % p.len()]);
            u.x as f64 * v.y as f64 - v.x as f64 * u.y as f64
        })
        .sum();
    if (a > 0.0) != outer {
        p.reverse();
    }
    p
}

fn polys_to_paths(polys: &[Vec<Ring>]) -> clipper2_rust::Paths64 {
    let mut out = clipper2_rust::Paths64::new();
    for rings in polys {
        for (k, r) in rings.iter().enumerate() {
            if r.len() >= 3 {
                out.push(to_path(r, k == 0));
            }
        }
    }
    out
}

fn cover_paths(cover: &geo::MultiPolygon<f64>) -> clipper2_rust::Paths64 {
    let mut out = clipper2_rust::Paths64::new();
    for p in &cover.0 {
        let r = |l: &geo::LineString<f64>| -> Ring { l.coords().map(|c| [c.x, c.y]).collect() };
        out.push(to_path(&r(p.exterior()), true));
        for h in p.interiors() {
            out.push(to_path(&r(h), false));
        }
    }
    out
}

fn from_path(p: &clipper2_rust::Path64) -> Ring {
    let mut r: Ring = p.iter().map(|q| [q.x as f64 / SCALE, q.y as f64 / SCALE]).collect();
    if let Some(f) = r.first().copied() {
        r.push(f);
    }
    r
}

/// Polygons (as faces with their holes) from a Clipper tree.
fn tree_polys(tree: &clipper2_rust::PolyTree64) -> Vec<Vec<Ring>> {
    clipper2_rust::poly_tree_to_faces64(tree)
        .into_iter()
        .filter(|f| f.outer.len() >= 3)
        .map(|f| std::iter::once(from_path(&f.outer)).chain(f.holes.iter().filter(|h| h.len() >= 3).map(from_path)).collect())
        .collect()
}

fn clip_geom(g: &Geom, cover: &geo::MultiPolygon<f64>, outside: bool) -> Option<Geom> {
    clip_geom_paths(g, &cover_paths(cover), outside)
}

fn clip_geom_paths(g: &Geom, clip: &clipper2_rust::Paths64, outside: bool) -> Option<Geom> {
    use clipper2_rust::{ClipType, Clipper64, FillRule, Paths64, PolyTree64};
    let ct = if outside { ClipType::Difference } else { ClipType::Intersection };
    match g {
        Geom::Polygons(polys) => {
            let mut tree = PolyTree64::new();
            clipper2_rust::boolean_op_tree_64(ct, FillRule::NonZero, &polys_to_paths(polys), clip, &mut tree);
            let out: Vec<Vec<Ring>> = tree_polys(&tree)
                .into_iter()
                .filter(|p| {
                    let b = geom_bounds(&Geom::Polygons(vec![vec![p[0].clone()]]));
                    (b[2] - b[0]) * (b[3] - b[1]) > 1e-12
                })
                .collect();
            (!out.is_empty()).then_some(Geom::Polygons(out))
        }
        Geom::Lines(lines) => {
            let open: Paths64 = lines
                .iter()
                .filter(|l| l.len() >= 2)
                .map(|l| l.iter().map(|q| clipper2_rust::Point64::new((q[0] * SCALE).round() as i64, (q[1] * SCALE).round() as i64)).collect())
                .collect();
            let mut c = Clipper64::new();
            c.add_open_subject(&open);
            c.add_clip(clip);
            let mut closed = Paths64::new();
            let mut res = Paths64::new();
            c.execute(ct, FillRule::NonZero, &mut closed, Some(&mut res));
            let out: Vec<Ring> = res.iter().filter(|p| p.len() >= 2).map(|p| p.iter().map(|q| [q.x as f64 / SCALE, q.y as f64 / SCALE]).collect()).collect();
            (!out.is_empty()).then_some(Geom::Lines(out))
        }
        Geom::Points(_) => None,
    }
}

pub(crate) struct CoverageClip {
    bounds: Option<[f64; 4]>,
    paths: clipper2_rust::Paths64,
}

impl CoverageClip {
    pub(crate) fn new(cover: &geo::MultiPolygon<f64>) -> Self {
        use geo::BoundingRect;
        let bounds = cover.bounding_rect().map(|r| [r.min().x, r.min().y, r.max().x, r.max().y]);
        Self { bounds, paths: cover_paths(cover) }
    }

    /// Whether a point is inside the coverage.
    pub(crate) fn contains(&self, p: [f64; 2]) -> bool {
        use clipper2_rust::core::{point_in_polygon, Point64, PointInPolygonResult};
        let Some(b) = self.bounds else { return false };
        if p[0] < b[0] || p[0] > b[2] || p[1] < b[1] || p[1] > b[3] {
            return false;
        }
        let q = Point64::new((p[0] * SCALE).round() as i64, (p[1] * SCALE).round() as i64);
        self.paths.iter().filter(|path| point_in_polygon(q, path) != PointInPolygonResult::IsOutside).count() % 2 == 1
    }

    fn reaches(&self, g: &Geom) -> bool {
        let Some(b) = self.bounds else { return false };
        let gb = geom_bounds(g);
        b[0] <= gb[2] && b[2] >= gb[0] && b[1] <= gb[3] && b[3] >= gb[1]
    }
}

pub(crate) fn cut_outside_cached(g: &Geom, cover: &CoverageClip) -> Option<Geom> {
    if matches!(g, Geom::Points(_)) || !cover.reaches(g) {
        return Some(g.clone());
    }
    clip_geom_paths(g, &cover.paths, true)
}

pub(crate) fn cut_inside_cached(g: &Geom, cover: &CoverageClip) -> Option<Geom> {
    if matches!(g, Geom::Points(_)) || !cover.reaches(g) {
        return None;
    }
    clip_geom_paths(g, &cover.paths, false)
}

/// The part of a line or area geometry outside `cover`: None when nothing is left,
/// the geometry itself when it doesn't reach the cover.
pub(crate) fn cut_outside(g: &Geom, cover: &geo::MultiPolygon<f64>) -> Option<Geom> {
    if matches!(g, Geom::Points(_)) || !reaches(g, cover) {
        return Some(g.clone());
    }
    clip_geom(g, cover, true)
}

/// Whether the geometry's box meets the cover's box (a quick test before clipping).
fn reaches(g: &Geom, cover: &geo::MultiPolygon<f64>) -> bool {
    use geo::BoundingRect;
    let b = geom_bounds(g);
    cover.bounding_rect().is_some_and(|r| r.min().x <= b[2] && r.max().x >= b[0] && r.min().y <= b[3] && r.max().y >= b[1])
}

/// Light sector radius and limit-line length in tile units (4096 per tile, 8 per pixel).
const ARC_R: f64 = 440.0;
const LEG_R: f64 = 760.0;
const SAME_M: f64 = 150.0;
/// [`SAME_M`] in latitude, a quick test before the distance.
const SAME_DEG: f64 = SAME_M / 111_000.0;

/// One row of a feature table.
pub(crate) struct Row {
    pub fid: i64,
    pub vals: Vec<Option<String>>,
    pub geom: Geom,
}

/// A feature's details for people.
#[derive(Debug, Clone)]
pub struct FeatureInfo {
    pub code: &'static str,
    pub class_name: &'static str,
    pub band: u8,
    /// [lon, lat] of the first point.
    pub position: Option<[f64; 2]>,
    /// (attribute in words, value in words), empty values left out.
    pub attrs: Vec<(String, String)>,
}

/// Fixed structures that small-scale charts show generalised, sometimes as another class (a
/// beacon on one chart, a landmark on another): matched across bands by name. Buoys are not:
/// a buoy named after the same reef as a beacon is a different mark and must never be hidden.
fn is_structure(code: &str) -> bool {
    matches!(code, "LNDMRK" | "BCNSPP" | "BCNLAT" | "BCNCAR" | "BCNISD" | "BCNSAW" | "SILTNK" | "BUISGL")
}

/// How far from a finer chart's copy of a light or structure a coarser band's copy of it may be
/// placed (metres): the smaller the scale, the more its positions are generalised.
fn light_match_metres(band: u8) -> f64 {
    match band {
        0 | 1 => 3000.0,
        2 => 1000.0,
        3 => 500.0,
        _ => SAME_M,
    }
}

/// What identifies a light across scale bands, whatever its position: the character, colour,
/// range and sectors of each of its records.
fn light_signature<'a>(lights: impl Iterator<Item = &'a Light>) -> String {
    let mut parts: Vec<String> = lights.map(|l| format!("{:?}|{:?}|{:?}|{:?}|{:?}", l.litchr, l.siggrp, l.sigper, l.colours, l.range)).collect();
    parts.sort();
    parts.dedup();
    parts.join(";")
}

fn metres(a: [f64; 2], b: [f64; 2]) -> f64 {
    let k = 111_320.0;
    let dx = (a[0] - b[0]) * k * a[1].to_radians().cos();
    let dy = (a[1] - b[1]) * k;
    (dx * dx + dy * dy).sqrt()
}

fn text(v: rusqlite::types::ValueRef) -> Option<String> {
    use rusqlite::types::ValueRef::*;
    match v {
        Null => None,
        Integer(i) => Some(i.to_string()),
        Real(f) => Some(if f.fract() == 0.0 && f.abs() < 1e15 { format!("{}", f as i64) } else { format!("{f}") }),
        Text(t) => Some(String::from_utf8_lossy(t).into_owned()),
        Blob(_) => None,
    }
}

impl ChartStore {
    /// Rows of a feature table in `b` [w, s, e, n], with the columns asked for
    /// (None where the table hasn't that column).
    pub(crate) fn query_text(&self, t: &TableInfo, b: [f64; 4], cols: &[&str], mut f: impl FnMut(Row)) {
        if !t.touches(b) {
            return;
        }
        let conn = match &self.dbs[t.db] {
            crate::remote::Db::Local(c) => c.lock().unwrap_or_else(|e| e.into_inner()),
            crate::remote::Db::Remote(src, db) => {
                for shift in crate::wrap_shifts(b) {
                    let sb = [b[0] + shift, b[1], b[2] + shift, b[3]];
                    for r in crate::remote::memo_rows(t.db, &t.table, sb, cols).unwrap_or_else(|| src.rows(*db, &t.table, sb, cols)) {
                        let vals: Vec<Option<String>> = r.vals.iter().map(plugin_api::Value::as_text).collect();
                        if let Some(mut geom) = parse_gpkg(&r.geom) {
                            crate::shift_geom(&mut geom, -shift);
                            f(Row { fid: r.fid, vals, geom });
                        }
                    }
                }
                return;
            }
        };
        let gcol = t.rtree.trim_start_matches(&format!("rtree_{}_", t.table)).to_string();
        let have: Vec<bool> = cols.iter().map(|c| t.cols.iter().any(|x| x == c)).collect();
        let sel: String = cols.iter().zip(&have).map(|(c, h)| if *h { format!("t.\"{c}\", ") } else { "NULL, ".into() }).collect();
        let sql = format!(
            "SELECT t.\"{pk}\", {sel}t.\"{gcol}\" FROM \"{tbl}\" t JOIN \"{rt}\" r ON t.\"{pk}\" = r.id
             WHERE r.maxx >= ?1 AND r.minx <= ?2 AND r.maxy >= ?3 AND r.miny <= ?4",
            tbl = t.table,
            rt = t.rtree,
            pk = t.pk
        );
        let Ok(mut st) = conn.prepare_cached(&sql) else {
            return;
        };
        // data east of 180° may be stored as 180..190: look there too (see crate::wrap_shifts)
        for shift in crate::wrap_shifts(b) {
            let Ok(mut rows) = st.query(rusqlite::params![b[0] + shift, b[2] + shift, b[1], b[3]]) else {
                continue;
            };
            while let Ok(Some(r)) = rows.next() {
                let fid: i64 = r.get(0).unwrap_or(0);
                let vals: Vec<Option<String>> = (0..cols.len()).map(|i| r.get_ref(i + 1).ok().and_then(text)).collect();
                let Ok(blob) = r.get_ref(cols.len() + 1).and_then(|v| v.as_blob().map_err(Into::into)) else {
                    continue;
                };
                if let Some(mut geom) = parse_gpkg(blob) {
                    crate::shift_geom(&mut geom, -shift);
                    f(Row { fid, vals, geom });
                }
            }
        }
    }

    /// The zoom from which a table's features usually show at latitude `lat`: from its
    /// median SCAMIN, else its band's.
    fn takeover_zoom(&self, ti: usize, t: &TableInfo, lat: f64) -> f64 {
        let median = self.scamin_median.lock().unwrap_or_else(|e| e.into_inner()).entry(ti).or_insert_with(|| Arc::new(OnceLock::new())).clone();
        let med = *median.get_or_init(|| {
            if !t.cols.iter().any(|c| c == "scamin") {
                return None;
            }
            let conn = match &self.dbs[t.db] {
                crate::remote::Db::Local(c) => c.lock().unwrap_or_else(|e| e.into_inner()),
                crate::remote::Db::Remote(src, db) => return src.median(*db, &t.table, "scamin"),
            };
            let n: i64 = conn.query_row(&format!("SELECT count(scamin) FROM \"{}\"", t.table), [], |r| r.get(0)).unwrap_or(0);
            if n == 0 {
                return None;
            }
            conn.query_row(&format!("SELECT scamin FROM \"{}\" WHERE scamin IS NOT NULL ORDER BY scamin LIMIT 1 OFFSET {}", t.table, n / 2), [], |r| {
                r.get::<_, f64>(0)
            })
            .ok()
        });
        med.map_or(band_minzoom(t.band) as f64, |s| s57::scamin_zoom(s, lat))
    }

    pub(crate) fn feature_tables(&self, z: u8, bbox: [f64; 4], starts: &[u8; 8]) -> Vec<(usize, &TableInfo)> {
        self.tables
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                t.kind == Kind::Feature
                    && t.touches(bbox)
                    // tide and tidal stream symbols: not at small scales
                    && !(z < SMALL_SCALE_ZOOM && t.class.is_some_and(|c| c.code.starts_with("T_") || c.code.starts_with("TS_")))
                    && (z >= starts[(t.band as usize).min(7)]
                        || early_band(z, t)
                        || t.class.is_some_and(|c| is_hazard(c.code) || (is_info(c.code) && z as f64 >= INFO_ZOOM)))
            })
            .collect()
    }

    /// Every band's coverage polygons (data areas, CATCOV 1), loaded once.
    pub(crate) fn coverage(&self) -> &CoverageIndex {
        self.coverage_with_progress(&mut |_, _| {})
    }

    pub(crate) fn coverage_with_progress(&self, progress: &mut dyn FnMut(usize, usize)) -> &CoverageIndex {
        self.coverage.get_or_init(|| {
            let tables: Vec<_> = self.tables.iter().filter(|t| t.kind == Kind::Coverage).collect();
            let total = tables.len();
            progress(0, total);
            let mut out = Vec::new();
            for (index, t) in tables.into_iter().enumerate() {
                self.query_text(t, [-180.0, -90.0, 190.0, 90.0], &["catcov"], |row| {
                    if row.vals[0].as_deref().is_some_and(|c| c.trim() == "2") {
                        return; // "no coverage available"
                    }
                    if let Geom::Polygons(polys) = &row.geom {
                        for rings in polys {
                            let Some(outer) = rings.first() else { continue };
                            let ls = |r: &Ring| geo::LineString::from(r.iter().map(|p| (p[0], p[1])).collect::<Vec<_>>());
                            let poly = geo::Polygon::new(ls(outer), rings[1..].iter().map(ls).collect());
                            let b = geom_bounds(&Geom::Polygons(vec![vec![outer.clone()]]));
                            out.push((t.band, b, poly));
                        }
                    }
                });
                progress(index + 1, total);
            }
            CoverageIndex::new(out)
        })
    }

    /// The coverage of bands in `bands` that touches `b`, merged.
    pub(crate) fn cover_in(&self, bands: &[u8], b: [f64; 4]) -> Option<geo::MultiPolygon<f64>> {
        let polys: Vec<&geo::Polygon<f64>> = self
            .coverage()
            .intersecting(b)
            .filter(|(band, cb, _)| bands.contains(band) && cb[2] >= b[0] && cb[0] <= b[2] && cb[3] >= b[1] && cb[1] <= b[3])
            .map(|(_, _, p)| p)
            .collect();
        if polys.is_empty() {
            return None;
        }
        // merged with Clipper2 (see clip_geom), each cut to the area first (a little wider): a
        // small-scale chart's coverage can run to thousands of points round the whole country,
        // and merging all of them took much of each tile's time; only the area is ever used
        let (mx, my) = ((b[2] - b[0]) * 0.02, (b[3] - b[1]) * 0.02);
        let rect = crate::clip::Rect { x0: b[0] - mx, y0: b[1] - my, x1: b[2] + mx, y1: b[3] + my };
        // and thinned to about one tile unit (an eighth of a screen pixel): at the smallest zooms
        // the merge of hundreds of cells' full-detail coverage took seconds a tile
        let tol = (b[2] - b[0]) / crate::EXTENT as f64;
        let r = |l: &geo::LineString<f64>| -> Ring {
            let ring: Ring = l.coords().map(|c| [c.x, c.y]).collect();
            let inside = ring.iter().all(|p| p[0] >= rect.x0 && p[0] <= rect.x1 && p[1] >= rect.y0 && p[1] <= rect.y1);
            let ring = if inside { ring } else { crate::clip::clip_ring(&ring, rect) };
            thin_ring(&ring, tol)
        };
        let subj: Vec<Vec<Ring>> = polys
            .iter()
            .filter_map(|p| {
                let outer = r(p.exterior());
                // (a ring cut to nothing: a hole left alone would be taken for the outside)
                (outer.len() >= 3).then(|| std::iter::once(outer).chain(p.interiors().iter().map(r).filter(|ring| ring.len() >= 3)).collect::<Vec<Ring>>())
            })
            .collect();
        if subj.is_empty() {
            return None;
        }
        let mut tree = clipper2_rust::PolyTree64::new();
        clipper2_rust::boolean_op_tree_64(
            clipper2_rust::ClipType::Union,
            clipper2_rust::FillRule::NonZero,
            &polys_to_paths(&subj),
            &clipper2_rust::Paths64::new(),
            &mut tree,
        );
        let ls = |r: &Ring| geo::LineString::from(r.iter().map(|p| (p[0], p[1])).collect::<Vec<_>>());
        let m = geo::MultiPolygon::new(tree_polys(&tree).iter().map(|rings| geo::Polygon::new(ls(&rings[0]), rings[1..].iter().map(ls).collect())).collect());
        Some(m)
    }

    /// The feature layers of one tile: [areas, lines, points, light sectors, IHO texts, area
    /// outlines]. The outlines ("fab") are the areas' boundaries without the pieces along a
    /// chart's limits or a finer chart's coverage (see [`real_outline`]).
    /// `land`: the charts' land drawn in this tile (tile units), for thinning the hazards.
    pub(crate) fn render_features(&self, tp: &TileProj, z: u8, starts: &[u8; 8], land: &[Vec<[i32; 2]>]) -> [Layer; 6] {
        let mut far = Layer::new("far");
        let mut fab = Layer::new("fab");
        let mut fln = Layer::new("fln");
        let mut fpt = Layer::new("fpt");
        // the information-type symbols put at areas' middles in this tile, to draw one where
        // several would stand on top of each other (see INFO_AREA_SYMBOLS)
        let mut info_marks: Vec<(String, [f64; 2], (f64, f64))> = Vec::new();
        let mut lsec = Layer::new("lsec");
        let mut ftx = Layer::new("ftx");
        let bbox = tp.lonlat_bbox(crate::BUFFER);
        let all = self.feature_tables(z, bbox, starts);
        if all.is_empty() {
            return [far, fln, fpt, lsec, ftx, fab];
        }
        // classes in the order of s57::CLASSES, tables finest band first
        let mut groups: Vec<(&'static s57::FeatureClass, Vec<(usize, &TableInfo)>)> = Vec::new();
        for (i, t) in &all {
            let c = t.class.unwrap();
            match groups.iter_mut().find(|(g, _)| std::ptr::eq(*g, c)) {
                Some((_, v)) => v.push((*i, t)),
                None => groups.push((c, vec![(*i, t)])),
            }
        }
        for (_, v) in groups.iter_mut() {
            v.sort_by_key(|(_, t)| std::cmp::Reverse(t.band));
        }
        let t_prep = std::time::Instant::now();
        let mut coverage_clips = HashMap::new();
        for (_, tables) in &groups {
            for (k, (_, table)) in tables.iter().enumerate() {
                let mut finer_bands: Vec<u8> = tables[..k].iter().map(|(_, finer)| finer.band).filter(|band| *band > table.band).collect();
                finer_bands.dedup();
                if !finer_bands.is_empty() {
                    coverage_clips.entry(finer_bands.clone()).or_insert_with(|| self.cover_in(&finer_bands, bbox).map(|cover| CoverageClip::new(&cover)));
                }
            }
        }
        // the chart limits near the tile: an area's boundary along them isn't drawn
        let edges = CoverEdges::new(self, bbox);
        // the tile and well beyond its buffer: big geometry is cut to this (clip_big); the cut's own
        // edges then lie outside what the tile keeps
        let wide = {
            let (mx, my) = ((bbox[2] - bbox[0]) * 0.1, (bbox[3] - bbox[1]) * 0.1);
            crate::clip::Rect { x0: bbox[0] - mx, y0: bbox[1] - my, x1: bbox[2] + mx, y1: bbox[3] + my }
        };
        let keep = |minz: f64| z >= 16 || (z as f64 + 1.0) > minz;
        let e = EXTENT as f64;
        let inside = |p: [f64; 2]| p[0] >= 0.0 && p[0] < e && p[1] >= 0.0 && p[1] < e;
        type Props = Vec<(&'static str, Value)>;
        // the hazards in this tile, with how dangerous each is (thinned at the end)
        // with (band, position) where the water round it is still to be found: only for the
        // dangers kept after thinning (at small scales most of hundreds aren't drawn, and the
        // nine depth-area tests each cost the most of a danger's work)
        let mut hz_cand: Vec<(f64, [i32; 2], (Props, Option<(u8, [f64; 2])>))> = Vec::new();
        let mut put_hazard = |px: [f64; 2], rank: f64, props: Props, water: Option<(u8, [f64; 2])>| {
            hz_cand.push((rank, [px[0].round() as i32, px[1].round() as i32], (props, water)));
        };

        // buoys, beacons and other marks drawn in this tile: (position, band, minz)
        let mut marks: Vec<([f64; 2], u8, f64)> = Vec::new();
        // named structures (any class) drawn in this tile: (name, position, band, minz)
        let mut named: Vec<(String, [f64; 2], u8, f64)> = Vec::new();
        // the depth areas, read the first time a danger needs them
        let mut depth_areas: Option<DepthAreas> = None;
        let prep_ms = t_prep.elapsed().as_millis();
        let mut class_ms: Vec<(&'static str, u128)> = Vec::new();
        for (class, tables) in &groups {
            let t_class = std::time::Instant::now();
            match class.geo {
                // lights last, so they can follow the marks they stand on (below)
                Geo::Point if class.code == "LIGHTS" => {}
                Geo::Point => {
                    // finer-band copies in this tile: (position, band, minz)
                    let mut taken: Vec<([f64; 2], u8, f64)> = Vec::new();
                    for (k, (ti, t)) in tables.iter().enumerate() {
                        let mut finer_bands: Vec<u8> = tables[..k].iter().map(|(_, ft)| ft.band).filter(|b| *b > t.band).collect();
                        finer_bands.dedup();
                        let mut mine = Vec::new();
                        // the IHO portrayal of this table (worked out before reading it)
                        let syms = self.s52_table(*ti);
                        // Everything else read from the charts is read before the table is: an
                        // ENC band file holds all its tables in one database, which is locked
                        // while the table is read (reading the depth areas or the coverage from
                        // inside, as this did, waited on itself for ever with ENC cells)
                        if matches!(class.code, "UWTROC" | "WRECKS" | "OBSTRN") && depth_areas.is_none() {
                            depth_areas = Some(DepthAreas::load(self, [bbox[0] - 0.01, bbox[1] - 0.01, bbox[2] + 0.01, bbox[3] + 0.01]));
                        }
                        let _ = self.coverage();
                        self.query_text(t, bbox, TILE_COLS, |row| {
                            let Geom::Points(pts) = &row.geom else { return };
                            let a = Attrs(&row.vals);
                            for &p in pts {
                                // not drawn at this zoom (its SCAMIN): nothing else about it matters, so
                                // it is passed over first (at small scales most dangers are, and the tests
                                // below cost the most of a tile's time there)
                                if !always_shown(class.code) {
                                    let mut minz = a.num("scamin").map_or(0.0, |s| s57::scamin_zoom(s, p[1]));
                                    if is_info(class.code) {
                                        minz = minz.min(INFO_ZOOM);
                                    }
                                    if class.code == "MARCUL" {
                                        minz = minz.min(FARM_ZOOM);
                                    }
                                    if !keep(minz) {
                                        continue;
                                    }
                                }
                                // a finer chart's copy of this mark: it stands from its own zoom; this
                                // coarser copy fills in until then (maxz), so the mark never goes missing
                                let finer = taken
                                    .iter()
                                    .filter(|(q, b, _)| *b > t.band && (q[1] - p[1]).abs() < SAME_DEG && metres(p, *q) < SAME_M)
                                    .map(|(_, _, m)| *m)
                                    .fold(f64::MAX, f64::min);
                                // the same named mark (a landmark, a beacon) from a finer chart, even of
                                // another class and generalised some way off by the smaller-scale chart
                                // (structures only; classes are read in CLASSES order, so a coarse beacon
                                // whose finer copy is a landmark is not matched: it shows twice, never not at all)
                                let name = a.get("objnam").filter(|_| is_structure(class.code));
                                let finer = name
                                    .map_or(f64::MAX, |n| {
                                        named
                                            .iter()
                                            .filter(|(m, q, b, _)| *b > t.band && m.as_str() == n && metres(p, *q) < light_match_metres(t.band))
                                            .map(|(_, _, _, mz)| *mz)
                                            .fold(f64::MAX, f64::min)
                                    })
                                    .min(finer);
                                if finer <= z as f64 {
                                    continue;
                                }
                                // a hazard where a finer band charts the water: the finer band's copy
                                // (or its absence) stands, even if the coarse copy was moved when the
                                // smaller-scale chart was drawn. (Other marks keep the coarser copy
                                // until the finer one shows, as lights do, so a buoy and its light
                                // always come together.)
                                // (the finer bands' coverage cut to this tile, made once above: the
                                // charts' whole coverage polygons cost hundreds of ms a tile at small scales)
                                if (is_hazard(class.code) || is_info(class.code))
                                    && !finer_bands.is_empty()
                                    && coverage_clips.get(&finer_bands).is_some_and(|c| c.as_ref().is_some_and(|c| c.contains(p)))
                                {
                                    continue;
                                }
                                let mut minz = a.num("scamin").map_or(0.0, |s| s57::scamin_zoom(s, p[1]));
                                if is_info(class.code) {
                                    minz = minz.min(INFO_ZOOM);
                                }
                                if class.code == "MARCUL" {
                                    minz = minz.min(FARM_ZOOM);
                                }
                                let hazard = is_hazard(class.code);
                                if !always_shown(class.code) && !keep(minz) {
                                    continue;
                                }
                                // only a feature actually drawn at this zoom hides a coarser band's copy
                                mine.push((p, t.band, minz));
                                if let Some(n) = name {
                                    named.push((n.to_string(), p, t.band, minz));
                                }
                                if !hazard {
                                    marks.push((p, t.band, minz));
                                }
                                let px = tp.px(&p);
                                if !inside(px) {
                                    continue;
                                }
                                // the IHO rules' texts (a light's description, a seabed's nature...)
                                if let Some(e) = syms.as_ref().and_then(|m| m.get(&row.fid)) {
                                    let tx = crate::s52::entry_texts(e);
                                    if !tx.is_empty() {
                                        let mut base = vec![
                                            ("cls", Value::Str(class.code.into())),
                                            ("band", Value::UInt(t.band as u64)),
                                            ("minz", Value::F64((minz * 10.0).round() / 10.0)),
                                        ];
                                        base.extend(date_props(|k| a.get(k).map(str::to_string)));
                                        if finer < f64::MAX {
                                            base.push(("maxz", Value::F64((finer * 10.0).round() / 10.0)));
                                        }
                                        if crate::s52::entry_lit(e) {
                                            base.push(("lt", Value::UInt(1)));
                                        }
                                        put_texts(&mut ftx, px, &tx, &base);
                                    }
                                }
                                // no symbol of TweedPlot's: drawn only by the IHO rules, if they draw it
                                // (`ac`: as an area's IHO symbol, shown with the IHO symbols only)
                                let icon = s57::icon(class.code, &a);
                                let iho_sy = syms.as_ref().and_then(|m| m.get(&row.fid)).is_some_and(|e| !crate::s52::split_info(e).0.is_empty());
                                if icon.is_none() && !iho_sy {
                                    continue;
                                }
                                let mut props = vec![
                                    ("cls", Value::Str(class.code.into())),
                                    ("t", Value::UInt(*ti as u64)),
                                    ("fid", Value::UInt(row.fid.max(0) as u64)),
                                    ("band", Value::UInt(t.band as u64)),
                                    ("minz", Value::F64((minz * 10.0).round() / 10.0)),
                                ];
                                match icon {
                                    Some(i) => props.push(("icon", Value::Str(i))),
                                    None => props.push(("ac", Value::UInt(1))),
                                }
                                props.extend(date_props(|k| a.get(k).map(str::to_string)));
                                // TweedPlot's "?" of an object the IHO rules portray but draw
                                // nothing for (S-52 shows nothing there either)
                                if class.code == s57::UNKNOWN
                                    && syms
                                        .as_ref()
                                        .and_then(|m| m.get(&row.fid))
                                        .is_some_and(|e| crate::s52::entry_category(e) > 0 && e.split('|').take(3).all(str::is_empty))
                                {
                                    props.push(("po", Value::UInt(1)));
                                }
                                if finer < f64::MAX {
                                    props.push(("maxz", Value::F64((finer * 10.0).round() / 10.0)));
                                }
                                if let Some(l) = s57::label(class.code, &a) {
                                    props.push(("lbl", Value::Str(l)));
                                }
                                // depth over a rock, wreck or obstruction, so the chart can leave
                                // the danger symbol off those deeper than the safety contour
                                if matches!(class.code, "UWTROC" | "WRECKS" | "OBSTRN") && matches!(a.first("watlev"), None | Some(3)) {
                                    if let Some(d) = a.num("valsou") {
                                        props.push(("dep", Value::F64(d)));
                                    }
                                }
                                // the water it lies in, for the isolated danger test (S-52 UDWHAZ05):
                                // looked up once the hazards are thinned (below)
                                let water = matches!(class.code, "UWTROC" | "WRECKS" | "OBSTRN").then_some((t.band, p));
                                if water.is_some() && not_dangerous(class.code, &a) {
                                    props.push(("nd", Value::UInt(1)));
                                }
                                if is_display_base(class.code) {
                                    props.push(("db", Value::UInt(1)));
                                }
                                // the IHO portrayal's symbols, when it is on
                                if let Some(e) = syms.as_ref().and_then(|m| m.get(&row.fid)) {
                                    let (sy, si) = crate::s52::split_info(e);
                                    match crate::s52::entry_category(e) {
                                        0 => {}
                                        c => props.push(("vg", Value::UInt(c as u64))),
                                    }
                                    // a light's structure: shown with its light
                                    if crate::s52::entry_lit(e) {
                                        props.push(("lt", Value::UInt(1)));
                                    }
                                    if let Some(p) = crate::s52::entry_priority(e) {
                                        props.push(("pp", Value::UInt(p as u64)));
                                    }
                                    if !sy.is_empty() {
                                        props.push(("sy", Value::Str(sy.into())));
                                        // its depth in a circle, or the plain symbol where there's no room (below)
                                        if matches!(class.code, "UWTROC" | "WRECKS" | "OBSTRN") {
                                            if let Some(c) = crate::s52::compact_danger(class.code, sy) {
                                                props.push(("syc", Value::Str(c)));
                                            }
                                        }
                                    }
                                    if !si.is_empty() {
                                        props.extend(info_props(si));
                                    }
                                }
                                if let Some(n) = a.get("objnam") {
                                    props.push(("name", Value::Str(n.into())));
                                }
                                if hazard {
                                    if always_shown(class.code) {
                                        props.push(("hz", Value::UInt(1)));
                                    }
                                    put_hazard(px, hazard_rank(class.code, &a), props, water);
                                } else {
                                    fpt.add(&TileGeom::Points(vec![[px[0].round() as i32, px[1].round() as i32]]), &props);
                                }
                            }
                        });
                        taken.extend(mine);
                    }
                }
                Geo::Line | Geo::Area => {
                    let hazard = is_hazard(class.code);
                    let layer = if class.geo == Geo::Line { &mut fln } else { &mut far };
                    // every copy of this class met so far (finer bands first): bounds, minz
                    let mut seen: Vec<([f64; 4], f64)> = Vec::new();
                    // every copy's bounds and SCAMIN zoom, by band: a finer copy of a feature a
                    // coarser chart already shows here shows from that zoom too, not its own later
                    // SCAMIN (a coarser chart's copy is often cut off at the edge of its cell, as
                    // Lyttelton's dumping grounds are, so the finer whole one has to stand in)
                    let lat_m = (bbox[1] + bbox[3]) / 2.0;
                    // the IHO portrayal's results for these tables (before the queries: each
                    // holds the table's database while it runs)
                    let s52: Vec<Option<crate::s52::TableSymbols>> = tables.iter().map(|(ti, _)| self.s52_table(*ti)).collect();
                    let rows_by_table: Vec<Vec<Row>> = tables
                        .iter()
                        .map(|(_, t)| {
                            let mut rows = Vec::new();
                            self.query_text(
                                t,
                                bbox,
                                &[
                                    "objnam", "scamin", "catrea", "restrn", "catmfa", "orient", "watlev", "datsta", "datend", "persta", "perend", "objl",
                                    "valmag", "valacm", "ryrmgv",
                                ],
                                |row| rows.push(row),
                            );
                            rows
                        })
                        .collect();
                    let all_copies = bounds_tree(tables.iter().enumerate().flat_map(|(k, (_, t))| {
                        rows_by_table[k].iter().map(move |row| {
                            let minz = row.vals[1].as_deref().and_then(|s| s.parse().ok()).map_or(0.0, |s| s57::scamin_zoom(s, lat_m));
                            (geom_bounds(&row.geom), (t.band, minz))
                        })
                    }));
                    let shown_from = |band: u8, gb: &[f64; 4], minz: f64| {
                        all_copies
                            .locate_in_envelope_intersecting(&bounds_envelope(*gb))
                            .filter(|copy| copy.data.0 < band)
                            .map(|copy| copy.data.1)
                            .fold(minz, f64::min)
                    };
                    for (k, (ti, t)) in tables.iter().enumerate() {
                        // the finer bands drawn here: those of this class's tables (finest first)
                        let mut finer_bands: Vec<u8> = tables[..k].iter().map(|(_, ft)| ft.band).filter(|b| *b > t.band).collect();
                        finer_bands.dedup();
                        let cover = coverage_clips.get(&finer_bands).and_then(Option::as_ref);
                        // At small scales, per-feature hazard clipping against chart coverage
                        // dominates tile time. Keep the geometry intact until it is legible.
                        let cover = cover.filter(|_| clip_coverage_for(hazard, z));
                        // when the finer bands' copies of this class start to show here: until
                        // then this band's copy stands inside their coverage too (maxz)
                        let lat_c = (bbox[1] + bbox[3]) / 2.0;
                        let general =
                            tables[..k].iter().filter(|(_, ft)| ft.band > t.band).map(|(fi, ft)| self.takeover_zoom(*fi, ft, lat_c)).fold(f64::MAX, f64::min);
                        let finer_seen: Vec<([f64; 4], f64)> = std::mem::take(&mut seen);
                        let finer_index = bounds_tree(finer_seen.iter().map(|(bounds, minz)| (*bounds, (0, *minz))));
                        let mut mine_seen: Vec<([f64; 4], f64)> = Vec::new();
                        for row in &rows_by_table[k] {
                            // Inside a finer band's coverage that band's features are the ones
                            // to show (a farm or cable is often drawn differently at each scale):
                            // a coarser band's feature is cut back to outside it, as an ECDIS does,
                            // from the zoom the finer copies show; before that the inside part stays.
                            let gb = geom_bounds(&row.geom);
                            let lat0 = (bbox[1] + bbox[3]) / 2.0;
                            let own = row.vals[1]
                                .as_deref()
                                .and_then(|s| s.parse().ok())
                                .map_or(0.0, |s| s57::scamin_zoom(s, lat0))
                                .min(if is_info(class.code) { INFO_ZOOM } else { f64::MAX });
                            mine_seen.push((gb, shown_from(t.band, &gb, own)));
                            // the finer copies of this feature (those overlapping it) show from the
                            // latest of their zooms; with none here, from when that band's usually do
                            let local = finer_index.locate_in_envelope_intersecting(&bounds_envelope(gb)).map(|copy| copy.data.1).fold(f64::MIN, f64::max);
                            let takeover = if local > f64::MIN { local } else { general };
                            let mut geom_cut = None;
                            let mut inside_part = None;
                            if let Some(cover) = cover {
                                // a big area or line (a sea area's or a territorial sea's, thousands
                                // of points round the coast) cut to the tile first: cutting all of it
                                // against the coverage, in every tile it reaches, was most of the time
                                let near = clip_big(&row.geom, wide);
                                let whole = near.as_ref().unwrap_or(&row.geom);
                                if !hazard && takeover > z as f64 && takeover < f64::MAX {
                                    inside_part = cut_inside_cached(whole, cover);
                                }
                                match cut_outside_cached(whole, cover) {
                                    Some(g) => geom_cut = Some(g),
                                    None if inside_part.is_none() => continue, // all of it inside
                                    None => geom_cut = Some(Geom::Lines(vec![])),
                                }
                            }
                            let geom = geom_cut.as_ref().unwrap_or(&row.geom);
                            let tg = if class.geo == Geo::Line { tp.lines(geom) } else { tp.polygons(geom) };
                            let lat = (bbox[1] + bbox[3]) / 2.0;
                            let mut minz = row.vals[1].as_deref().and_then(|s| s.parse().ok()).map_or(0.0, |s| s57::scamin_zoom(s, lat));
                            if is_info(class.code) {
                                minz = minz.min(INFO_ZOOM);
                            }
                            if class.code == "MARCUL" {
                                minz = minz.min(FARM_ZOOM);
                            }
                            let own_minz = minz;
                            minz = shown_from(t.band, &gb, minz);
                            if !always_shown(class.code) && !keep(minz) {
                                continue;
                            }
                            // a chart read early: only its copies of what a coarser chart shows
                            if early_band(z, t) && z < starts[(t.band as usize).min(7)] && minz >= own_minz {
                                continue;
                            }
                            let mut props = vec![
                                ("cls", Value::Str(class.code.into())),
                                ("t", Value::UInt(*ti as u64)),
                                ("fid", Value::UInt(row.fid.max(0) as u64)),
                                ("band", Value::UInt(t.band as u64)),
                                ("minz", Value::F64((minz * 10.0).round() / 10.0)),
                            ];
                            if always_shown(class.code) {
                                props.push(("hz", Value::UInt(1)));
                            }
                            if is_display_base(class.code) {
                                props.push(("db", Value::UInt(1)));
                            }
                            const DATE_COLS: [&str; 4] = ["datsta", "datend", "persta", "perend"];
                            props.extend(date_props(|k| {
                                let i = DATE_COLS.iter().position(|c| *c == k)? + 7;
                                row.vals.get(i)?.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string)
                            }));
                            if let Some(n) = row.vals[0].as_deref().filter(|s| !s.trim().is_empty()) {
                                props.push(("name", Value::Str(n.trim().into())));
                            }
                            if class.code == "MAGVAR" && class.geo == Geo::Line {
                                let num = |i: usize| row.vals[i].as_deref().and_then(|v| v.trim().parse::<f64>().ok());
                                if let Some(l) = s57::magvar_label(num(12), num(13), row.vals[14].as_deref().map(str::trim)) {
                                    props.push(("lbl", Value::Str(l)));
                                }
                            }
                            // how the IHO rules draw it (`s5`: they do)
                            let drawn = s52[k].as_ref().and_then(|m| m.get(&row.fid)).filter(|e| !e.is_empty());
                            let mut centre_symbol = None;
                            let mut centre_info = None;
                            let mut centre_texts = Vec::new();
                            if let Some(e) = drawn {
                                props.push(("s5", Value::UInt(1)));
                                for (key, v) in crate::s52::props(e) {
                                    match key {
                                        "slw" | "ct" | "lw" => props.push((key, Value::F64(v.parse().unwrap_or(0.0)))),
                                        "vg" => props.push((key, Value::UInt(v.parse().unwrap_or(3)))),
                                        "pf" | "pl" => props.push((key, Value::UInt(v.parse().unwrap_or(0)))),
                                        "sy" => centre_symbol = Some(v.to_string()),
                                        "tx" => centre_texts = crate::s52::decode_texts(v),
                                        "si" => centre_info = Some(v.to_string()),
                                        _ => props.push((key, Value::Str(v.into()))),
                                    }
                                }
                            }
                            // restrictions that matter to a yacht: entry prohibited / restricted, area to be avoided
                            if let Some(r) = row.vals[3].as_deref() {
                                if r.split(',').any(|c| matches!(c.trim(), "7" | "8" | "14")) {
                                    props.push(("entry", Value::UInt(1)));
                                }
                            }
                            // a hazard area too small to see at this scale: its symbol as well
                            if hazard && class.geo == Geo::Area {
                                let g = geom_bounds(geom);
                                let (p0, p1) = (tp.px(&[g[0], g[1]]), tp.px(&[g[2], g[3]]));
                                if (p1[0] - p0[0]).abs().max((p1[1] - p0[1]).abs()) < 64.0 {
                                    let c = tp.px(&[(g[0] + g[2]) / 2.0, (g[1] + g[3]) / 2.0]);
                                    let icon = match class.code {
                                        "MARCUL" => Some("mf".to_string()),
                                        "OBSTRN" => Some(format!(
                                            "o|{}",
                                            row.vals[6].as_deref().and_then(|v| v.split(',').next()?.trim().parse::<u32>().ok()).unwrap_or(3)
                                        )),
                                        _ => None,
                                    };
                                    if let (Some(icon), true) = (icon, inside(c)) {
                                        let mut pp = props.clone();
                                        pp.push(("icon", Value::Str(icon)));
                                        if centre_symbol.is_some() {
                                            // the IHO symbol at its middle stands in for it (below)
                                            pp.push(("po", Value::UInt(1)));
                                        }
                                        put_hazard(c, 500.0, pp, None);
                                    }
                                }
                            }
                            // an area's symbol at its middle: a traffic lane's direction arrow (S-52
                            // TSSLPT51, turned to its ORIENT), a magnetic variation's half arrow, or the
                            // "?" of an object without a symbol
                            let magvar =
                                class.code == "MAGVAR" || (class.code == s57::CHART_OBJECT && row.vals[11].as_deref().map(str::trim) == Some("MAGVAR"));
                            if class.geo == Geo::Area && (magvar || matches!(class.code, "TSSLPT" | s57::UNKNOWN)) {
                                let g = geom_bounds(geom);
                                let mid = [(g[0] + g[2]) / 2.0, (g[1] + g[3]) / 2.0];
                                // the middle of the bounds may fall outside an odd shape: then a vertex
                                let at = match geom {
                                    Geom::Polygons(p) if !p.iter().any(|r| crate::point_in_polygon(r, mid[0], mid[1])) => {
                                        p.first().and_then(|r| r.first()).and_then(|r| r.first()).copied().unwrap_or(mid)
                                    }
                                    _ => mid,
                                };
                                let c = tp.px(&at);
                                // (only a traffic lane's orientation is its arrow: an unknown object's
                                // ORIENT is something else)
                                let orient = row.vals[5].as_deref().and_then(|v| v.trim().parse::<f64>().ok()).filter(|_| class.code == "TSSLPT");
                                if inside(c) && (class.code != "TSSLPT" || orient.is_some()) {
                                    let mut pp: Vec<(&str, Value)> =
                                        props.iter().filter(|(k, _)| !matches!(*k, "sl" | "slw" | "lc" | "lw" | "cf" | "ct" | "af")).cloned().collect();
                                    if drawn.is_some() {
                                        // the IHO rules draw the area: theirs stands in for it
                                        pp.push(("po", Value::UInt(1)));
                                    }
                                    if let Some(o) = orient {
                                        pp.push(("icon", Value::Str("ts".into())));
                                        pp.push(("rot", Value::F64(o)));
                                    } else if magvar {
                                        pp.push(("icon", Value::Str("mv".into())));
                                        let num = |i: usize| row.vals[i].as_deref().and_then(|v| v.trim().parse::<f64>().ok());
                                        if let Some(l) = s57::magvar_label(num(12), num(13), row.vals[14].as_deref().map(str::trim)) {
                                            pp.push(("lbl", Value::Str(l)));
                                        }
                                    } else {
                                        pp.push(("icon", Value::Str("uk".into())));
                                    }
                                    fpt.add(&TileGeom::Points(vec![[c[0].round() as i32, c[1].round() as i32]]), &pp);
                                }
                            }
                            // the IHO rules' symbol at an area's middle (its anchorage anchor, the
                            // "i" of an area with notes, ...), and at a line's
                            // (from the whole feature: a coarser chart's copy cut back to outside a
                            // finer chart's coverage keeps its symbol only where the finer copy
                            // doesn't show yet, so one feature has one symbol)
                            if centre_symbol.is_some() || centre_info.is_some() || !centre_texts.is_empty() {
                                let geom = &row.geom;
                                let at = match geom {
                                    Geom::Polygons(p) => {
                                        let g = geom_bounds(geom);
                                        let mid = [(g[0] + g[2]) / 2.0, (g[1] + g[3]) / 2.0];
                                        if p.iter().any(|r| crate::point_in_polygon(r, mid[0], mid[1])) {
                                            Some(mid)
                                        } else {
                                            p.first().and_then(|r| r.first()).and_then(|r| r.first()).copied()
                                        }
                                    }
                                    Geom::Lines(l) => l.iter().max_by_key(|l| l.len()).and_then(|l| l.get(l.len() / 2)).copied(),
                                    Geom::Points(_) => None,
                                };
                                // where a finer chart covers the middle: only until its copy shows
                                let finer = at.and_then(|at| cover.filter(|c| c.contains(at)).map(|_| takeover));
                                let shown = finer.is_none_or(|tz| tz > z as f64 && tz < f64::MAX);
                                if let (Some(at), true) = (at, shown) {
                                    let c = tp.px(&at);
                                    if inside(c) {
                                        let mut pp: Vec<(&str, Value)> = props
                                            .iter()
                                            .filter(|(k, _)| !matches!(*k, "sl" | "slw" | "lc" | "lw" | "cf" | "ct" | "af" | "maxz"))
                                            .cloned()
                                            .collect();
                                        if let Some(sy) = &centre_symbol {
                                            pp.push(("sy", Value::Str(sy.clone())));
                                        }
                                        if let Some(si) = &centre_info {
                                            pp.extend(info_props(si));
                                        }
                                        if let Some(tz) = finer {
                                            pp.push(("maxz", Value::F64((tz.min(30.0) * 10.0).round() / 10.0)));
                                        }
                                        pp.push(("ac", Value::UInt(1)));
                                        if !centre_texts.is_empty() {
                                            let base: Vec<(&str, Value)> = pp
                                                .iter()
                                                .filter(|(k, _)| matches!(*k, "cls" | "band" | "minz" | "maxz" | "ds" | "de" | "ps" | "pe"))
                                                .cloned()
                                                .collect();
                                            put_texts(&mut ftx, c, &centre_texts, &base);
                                        }
                                        // a symbol that only says "there is information or a restriction here"
                                        // (the IHO "i" of a feature with notes, INFORM01; an information or
                                        // restricted area's square) where the same symbol already stands within
                                        // a few millimetres, shown at these zooms: left out. ENCs chart one marine
                                        // farm or reserve on every chart that covers it, and often as several
                                        // overlapping areas, one for each restriction; the copies' middles are a
                                        // little apart, and one symbol says it all (a click lists them all).
                                        let zr = (prop_f64(&pp, "minz").unwrap_or(0.0), prop_f64(&pp, "maxz").unwrap_or(f64::MAX));
                                        let mut place = |key: String| {
                                            let near = info_marks.iter().any(|(s, p, r)| {
                                                *s == key && (p[0] - c[0]).hypot(p[1] - c[1]) < INFO_AREA_SPACING && r.0 <= zr.0 && r.1 >= zr.1
                                            });
                                            if !near {
                                                info_marks.push((key, c, zr));
                                            }
                                            near
                                        };
                                        let crowded =
                                            centre_symbol.as_deref().filter(|sy| INFO_AREA_SYMBOLS.contains(sy)).is_some_and(|sy| place(sy.to_string()));
                                        if centre_info.as_deref().is_some_and(|si| place(format!("i:{si}"))) {
                                            pp.retain(|(k, _)| *k != "si");
                                        }
                                        if crowded {
                                            pp.retain(|(k, _)| *k != "sy");
                                        }
                                        if pp.iter().any(|(k, _)| matches!(*k, "sy" | "si" | "sd")) {
                                            fpt.add(&TileGeom::Points(vec![[c[0].round() as i32, c[1].round() as i32]]), &pp);
                                        }
                                    }
                                }
                            }
                            let outlined = class.geo == Geo::Area && (outlined_class(class.code) || props.iter().any(|(k, _)| matches!(*k, "sl" | "lc")));
                            if let Some(tg) = tg {
                                layer.add(&tg, &props);
                                if outlined {
                                    if let Some(ot) = tp.lines(&real_outline(geom, &edges)) {
                                        fab.add(&ot, &props);
                                    }
                                }
                            }
                            // the part a finer chart covers, until its copy shows
                            if let Some(ig) = inside_part {
                                let itg = if class.geo == Geo::Line { tp.lines(&ig) } else { tp.polygons(&ig) };
                                if let Some(itg) = itg {
                                    let mut pp = props.clone();
                                    pp.push(("maxz", Value::F64((takeover.min(30.0) * 10.0).round() / 10.0)));
                                    layer.add(&itg, &pp);
                                    if outlined {
                                        if let Some(ot) = tp.lines(&real_outline(&ig, &edges)) {
                                            fab.add(&ot, &pp);
                                        }
                                    }
                                }
                            }
                        }
                        seen = finer_seen;
                        seen.extend(mine_seen);
                    }
                }
            }
            class_ms.push((class.code, t_class.elapsed().as_millis()));
        }
        let hz_all: Vec<([i32; 2], Props)> = thin_hazards(z, hz_cand, land)
            .into_iter()
            .map(|(q, (mut props, water))| {
                if let Some((band, p)) = water {
                    let da = depth_areas.get_or_insert_with(|| DepthAreas::load(self, [bbox[0] - 0.01, bbox[1] - 0.01, bbox[2] + 0.01, bbox[3] + 0.01]));
                    if let Some(wd) = da.around(band, p) {
                        props.push(("wd", Value::F64(wd)));
                    }
                }
                (q, props)
            })
            .collect();
        // the room round a danger whose depth is written in a circle: how far (tile units) to
        // the nearest other hazard or mark drawn in this tile, so the app can draw the plain
        // symbol where the circle would crowd its neighbours
        let others: Vec<[i32; 2]> = hz_all
            .iter()
            .map(|(q, _)| *q)
            .chain(
                marks
                    .iter()
                    .filter(|(_, _, mz)| keep(*mz))
                    .map(|(p, _, _)| tp.px(p))
                    .filter(|q| inside(*q))
                    .map(|q| [q[0].round() as i32, q[1].round() as i32]),
            )
            .collect();
        let rooms = room_around(&hz_all, &others);
        for ((q, mut props), rm) in hz_all.into_iter().zip(rooms) {
            if let Some(rm) = rm {
                props.push(("rm", Value::UInt(rm as u64)));
            }
            fpt.add(&TileGeom::Points(vec![q]), &props);
        }
        let t_lights = std::time::Instant::now();
        if let Some((_, tables)) = groups.iter().find(|(c, _)| c.code == "LIGHTS") {
            self.render_lights(tp, z, tables, &marks, &mut fpt, &mut lsec, &mut ftx);
        }
        // for the tile log: the coverage work, the slowest classes, the lights
        class_ms.sort_by_key(|c| std::cmp::Reverse(c.1));
        let top: Vec<String> = class_ms.iter().take(4).filter(|(_, ms)| *ms > 0).map(|(c, ms)| format!("{c}={ms}")).collect();
        FEATURE_TIMES.with(|f| *f.borrow_mut() = format!("coverage={prep_ms} {} LIGHTS={}", top.join(" "), t_lights.elapsed().as_millis()));
        [far, fln, fpt, lsec, ftx, fab]
    }

    /// `marks`: the buoys and beacons drawn in this tile. A light whose mark comes from
    /// a finer chart (which may not carry the light itself: LINZ's layers are not always
    /// complete in every band) shows from the same zoom as that mark, so a light's flare
    /// never stands on the chart without its buoy or beacon.
    #[allow(clippy::too_many_arguments)]
    fn render_lights(
        &self,
        tp: &TileProj,
        z: u8,
        tables: &[(usize, &TableInfo)],
        marks: &[([f64; 2], u8, f64)],
        fpt: &mut Layer,
        lsec: &mut Layer,
        ftx: &mut Layer,
    ) {
        // lights a little outside the tile still throw sectors into it
        let mut bbox = tp.lonlat_bbox(LEG_R + 48.0);
        // full light lines: lights up to about 30 M away reach into the tile
        if self.s52_full_light_lines() {
            let dlat = 30.0 * 1852.0 / 111_320.0;
            let dlon = dlat / ((bbox[1] + bbox[3]) / 2.0).to_radians().cos().max(0.1);
            bbox = [bbox[0] - dlon, (bbox[1] - dlat).max(-85.0), bbox[2] + dlon, (bbox[3] + dlat).min(85.0)];
        }
        struct Rec {
            p: [f64; 2],
            band: u8,
            t: usize,
            fid: i64,
            light: Light,
            minz: f64,
            dates: Vec<(&'static str, Value)>,
        }
        let mut recs: Vec<Rec> = Vec::new();
        for (ti, t) in tables {
            self.query_text(t, bbox, TILE_COLS, |row| {
                let Geom::Points(pts) = &row.geom else { return };
                let a = Attrs(&row.vals);
                for &p in pts {
                    let minz = a.num("scamin").map_or(0.0, |s| s57::scamin_zoom(s, p[1]));
                    let dates = date_props(|k| a.get(k).map(str::to_string));
                    recs.push(Rec { p, band: t.band, t: *ti, fid: row.fid, light: Light::from_attrs(&a), minz, dates });
                }
            });
        }
        // group the records at one spot (sector lights are one record per sector)
        let mut groups: HashMap<(i64, i64, u8), Vec<usize>> = HashMap::new();
        for (i, r) in recs.iter().enumerate() {
            groups.entry(((r.p[0] * 1e5).round() as i64, (r.p[1] * 1e5).round() as i64, r.band)).or_default().push(i);
        }
        let mut keys: Vec<_> = groups.keys().copied().collect();
        keys.sort_by_key(|k| (std::cmp::Reverse(k.2), k.0, k.1));
        let mut kept: Vec<([f64; 2], u8, f64, String)> = Vec::new();
        let e = EXTENT as f64;
        // small scales: the lights alone, no sectors, characteristics or labels
        let small = z < SMALL_SCALE_ZOOM;
        let keep = |minz: f64| z >= 16 || (z as f64 + 1.0) > minz;
        for k in keys {
            let idx = &groups[&k];
            let first = &recs[idx[0]];
            let sig = light_signature(idx.iter().map(|&i| &recs[i].light));
            // a finer chart's copy of this light stands from its own zoom; this one until then. Small-scale
            // charts place a light generalised, up to kilometres off, so the same light (same character,
            // colour and range) is matched over a distance that grows with the coarser band
            let reach = light_match_metres(first.band);
            let finer = kept
                .iter()
                .filter(|(q, b, _, s)| *b > first.band && (metres(first.p, *q) < SAME_M || (metres(first.p, *q) < reach && *s == sig)))
                .map(|(_, _, m, _)| *m)
                .fold(f64::MAX, f64::min);
            if finer <= z as f64 {
                continue;
            }
            let mut minz = idx.iter().map(|&i| recs[i].minz).fold(f64::MAX, f64::min);
            // on a mark: appear no sooner than the first copy of the mark drawn here (a finer
            // chart may carry the buoy but not its light)
            let mark = marks.iter().filter(|(q, _, _)| metres(first.p, *q) < SAME_M).map(|(_, _, m)| *m).fold(f64::MAX, f64::min);
            if mark < f64::MAX {
                minz = minz.max(mark);
            }
            if !keep(minz) {
                continue;
            }
            kept.push((first.p, first.band, minz, sig));
            let c = tp.px(&first.p);
            // the IHO portrayal of this light (symbols, and its sectors as S-52 draws them)
            let s52 = self.s52_table(first.t).and_then(|m| m.get(&first.fid).cloned()).filter(|e| !e.is_empty());
            let s52_sectors = s52.as_deref().map(crate::s52::sectors).unwrap_or_default();
            let lights: Vec<Light> = idx.iter().map(|&i| recs[i].light.clone()).collect();
            let cols: Vec<&str> = lights.iter().map(|l| s57::light_colour(&l.colours)).collect();
            let col = if cols.iter().all(|x| *x == cols[0]) { cols[0] } else { "m" };
            if c[0] >= 0.0 && c[0] < e && c[1] >= 0.0 && c[1] < e {
                let mut props = vec![
                    ("cls", Value::Str("LIGHTS".into())),
                    ("icon", Value::Str(format!("l|{col}"))),
                    ("t", Value::UInt(first.t as u64)),
                    ("fid", Value::UInt(first.fid.max(0) as u64)),
                    ("band", Value::UInt(first.band as u64)),
                    ("minz", Value::F64((minz * 10.0).round() / 10.0)),
                ];
                if finer < f64::MAX {
                    props.push(("maxz", Value::F64((finer * 10.0).round() / 10.0)));
                }
                props.extend(first.dates.iter().cloned());
                // S-52 sector arcs and limits of fixed size on the screen (20 mm arcs, 25 mm
                // legs): an image the chart draws at the light (`sec`), so they keep their
                // size at every zoom; limits of a length on the ground stay lines (below)
                let on_screen: Vec<crate::s52::SectorPart> =
                    s52_sectors.iter().filter(|p| !matches!(p, crate::s52::SectorPart::Leg { metres: Some(_), .. })).cloned().collect();
                if !on_screen.is_empty() && !small {
                    props.push(("sec", Value::Str(crate::s52::encode_sectors(&on_screen))));
                }
                if let Some(e) = &s52 {
                    props.push(("s5", Value::UInt(1)));
                    match crate::s52::entry_category(e) {
                        0 => {}
                        c => props.push(("vg", Value::UInt(c as u64))),
                    }
                    let (sy, si) = crate::s52::split_info(e);
                    if !sy.is_empty() {
                        props.push(("sy", Value::Str(sy.into())));
                    }
                    if !si.is_empty() {
                        props.extend(info_props(si));
                    }
                    // its description as the IHO rules write it (`itx`: TweedPlot's own label
                    // gives way to it)
                    let tx = crate::s52::entry_texts(e);
                    if !tx.is_empty() && !small {
                        props.push(("itx", Value::UInt(1)));
                        let base: Vec<(&str, Value)> =
                            props.iter().filter(|(k, _)| matches!(*k, "cls" | "band" | "minz" | "maxz" | "ds" | "de" | "ps" | "pe")).cloned().collect();
                        put_texts(ftx, c, &tx, &base);
                    }
                }
                let lbl = s57::light_label(&lights);
                if !lbl.is_empty() && !small {
                    props.push(("lbl", Value::Str(lbl)));
                }
                fpt.add(&TileGeom::Points(vec![[c[0].round() as i32, c[1].round() as i32]]), &props);
            }
            let mz = Value::F64((minz * 10.0).round() / 10.0);
            // no finer copy: shown at every zoom from minz
            let mx = Value::F64(if finer < f64::MAX { (finer * 10.0).round() / 10.0 } else { 99.0 });
            // S-52 sectors (drawn with the IHO symbols): the arcs (20 mm round the light in its
            // colour over black, thin dashed where it is obscured) and 25 mm legs are in the
            // light's `sec` image; legs of a length on the ground (full light lines, or
            // charted) are dashed lines here
            for part in s52_sectors.iter().filter(|_| !small) {
                match part {
                    // (fixed on the screen: in the light's `sec` image)
                    crate::s52::SectorPart::Leg { metres: None, .. } | crate::s52::SectorPart::Arc { .. } => {}
                    crate::s52::SectorPart::Leg { bearing, metres: Some(m), .. } => {
                        let end = {
                            let br = bearing.to_radians();
                            let q = [first.p[0] + m * br.sin() / (111_320.0 * first.p[1].to_radians().cos().max(0.05)), first.p[1] + m * br.cos() / 111_320.0];
                            tp.px(&q)
                        };
                        add_line(
                            lsec,
                            tp,
                            &[c, end],
                            &[
                                &[("k", Value::Str("sdash".into())), ("tok", Value::Str("CHBLK".into())), ("minz", mz.clone()), ("maxz", mx.clone())][..],
                                &first.dates[..],
                            ]
                            .concat(),
                        );
                    }
                }
            }
            // sectors: limits are bearings from seaward, so the light shines the opposite way
            // (TweedPlot's own drawing; `s5`: the IHO one above stands in for it)
            for l in lights.iter().filter(|_| !small) {
                let Some((s1, s2)) = l.sectors else { continue };
                let (a0, mut a1) = ((s1 + 180.0) % 360.0, (s2 + 180.0) % 360.0);
                if a1 <= a0 {
                    a1 += 360.0;
                }
                if a1 - a0 >= 359.0 || a1 - a0 < 0.5 {
                    continue;
                }
                let at = |b: f64, r: f64| {
                    let br = b.to_radians();
                    [c[0] + r * br.sin(), c[1] - r * br.cos()]
                };
                let n = ((a1 - a0) / 3.0).ceil().max(2.0) as usize;
                let arc: Vec<[f64; 2]> = (0..=n).map(|i| at(a0 + (a1 - a0) * i as f64 / n as f64, ARC_R)).collect();
                let col = s57::light_colour(&l.colours);
                let mut pa = vec![("col", Value::Str(col.into())), ("k", Value::Str("arc".into())), ("minz", mz.clone()), ("maxz", mx.clone())];
                pa.extend(first.dates.iter().cloned());
                if !s52_sectors.is_empty() {
                    pa.push(("s5", Value::UInt(1)));
                }
                add_line(lsec, tp, &arc, &pa);
                for b in [a0, a1] {
                    let mut pl = pa.clone();
                    pl[1] = ("k", Value::Str("leg".into()));
                    add_line(lsec, tp, &[c, at(b, LEG_R)], &pl);
                }
            }
        }
    }

    /// Bridges, overhead cables and pipelines within `radius_m` of `at`
    /// ([lon, lat]) that give a vertical clearance: the nearest point of each,
    /// for an air-draft alarm. Clearance is the charted VERCLR (or the safe
    /// clearance VERCSA of a power line when it is lower), metres above HAT.
    pub fn clearances(&self, at: [f64; 2], radius_m: f64) -> Vec<Clearance> {
        let dlat = radius_m / 111_320.0;
        let dlon = dlat / at[1].to_radians().cos().max(0.05);
        let bbox = [at[0] - dlon, at[1] - dlat, at[0] + dlon, at[1] + dlat];
        let mut out: Vec<Clearance> = Vec::new();
        for t in self.tables.iter().filter(|t| t.kind == Kind::Feature && t.class.is_some_and(|c| matches!(c.code, "BRIDGE" | "CBLOHD" | "PIPOHD"))) {
            let class = t.class.unwrap();
            self.query_text(t, bbox, &["objnam", "verclr", "vercsa"], |row| {
                let num = |i: usize| row.vals[i].as_deref().and_then(|s| s.trim().parse::<f64>().ok()).filter(|v| *v > 0.0);
                let Some(clear) = [num(1), num(2)].into_iter().flatten().reduce(f64::min) else {
                    return;
                };
                let pts: Vec<[f64; 2]> = match &row.geom {
                    Geom::Lines(ls) => ls.iter().flatten().copied().collect(),
                    Geom::Polygons(ps) => ps.iter().flatten().flatten().copied().collect(),
                    Geom::Points(p) => p.clone(),
                };
                // nearest point on the outline (segments), in local metres
                let k = at[1].to_radians().cos();
                let xy = |p: [f64; 2]| [(p[0] - at[0]) * 111_320.0 * k, (p[1] - at[1]) * 111_320.0];
                let mut best = (f64::INFINITY, [0.0, 0.0]);
                let segs: Vec<([f64; 2], [f64; 2])> = match &row.geom {
                    Geom::Lines(ls) => ls.iter().flat_map(|l| l.windows(2).map(|w| (w[0], w[1]))).collect(),
                    Geom::Polygons(ps) => ps.iter().flatten().flat_map(|r| r.windows(2).map(|w| (w[0], w[1]))).collect(),
                    Geom::Points(_) => pts.iter().map(|p| (*p, *p)).collect(),
                };
                for (a, b) in segs {
                    let (a, b) = (xy(a), xy(b));
                    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
                    let l2 = dx * dx + dy * dy;
                    let u = if l2 > 0.0 { ((-a[0]) * dx + (-a[1]) * dy) / l2 } else { 0.0 }.clamp(0.0, 1.0);
                    let q = [a[0] + u * dx, a[1] + u * dy];
                    let d = q[0].hypot(q[1]);
                    if d < best.0 {
                        best = (d, q);
                    }
                }
                if best.0 > radius_m {
                    return;
                }
                let bearing = best.1[0].atan2(best.1[1]).to_degrees().rem_euclid(360.0);
                out.push(Clearance {
                    code: class.code,
                    class: class.name,
                    name: row.vals[0].clone().filter(|s| !s.trim().is_empty()),
                    clearance_m: clear,
                    distance_m: best.0,
                    bearing,
                });
            });
        }
        out.sort_by(|a, b| a.distance_m.total_cmp(&b.distance_m));
        out
    }

    /// All the attributes of one feature (table index and fid from the tile), in words.
    pub fn feature(&self, table: usize, fid: i64) -> Option<FeatureInfo> {
        let t = self.tables.get(table)?;
        let class = t.class?;
        let gcol = t.rtree.trim_start_matches(&format!("rtree_{}_", t.table)).to_string();
        let cols: Vec<&String> = t.cols.iter().filter(|c| **c != gcol.to_ascii_lowercase() && *c != "fid" && *c != "fidn" && **c != t.pk).collect();
        // the row's values in words, and its geometry
        let (vals, geom): (Vec<Option<String>>, Vec<u8>) = match &self.dbs[t.db] {
            crate::remote::Db::Remote(src, db) => {
                let names: Vec<&str> = cols.iter().map(|c| c.as_str()).collect();
                let r = src.feature(*db, &t.table, fid, &names)?;
                (r.vals.iter().map(plugin_api::Value::as_text).collect(), r.geom)
            }
            crate::remote::Db::Local(c) => {
                let conn = c.lock().unwrap_or_else(|e| e.into_inner());
                let sel: String = cols.iter().map(|c| format!("\"{c}\", ")).collect();
                let sql = format!("SELECT {sel}\"{gcol}\" FROM \"{}\" WHERE \"{}\" = ?1", t.table, t.pk);
                let mut st = conn.prepare(&sql).ok()?;
                let mut rows = st.query([fid]).ok()?;
                let r = rows.next().ok()??;
                let vals = (0..cols.len()).map(|i| r.get_ref(i).ok().and_then(text)).collect();
                let geom = r.get_ref(cols.len()).ok().and_then(|v| v.as_blob().ok()).map(<[u8]>::to_vec).unwrap_or_default();
                (vals, geom)
            }
        };
        let mut attrs = Vec::new();
        let mut raw: Vec<(String, String)> = Vec::new();
        for (c, v) in cols.iter().zip(vals) {
            let Some(v) = v else {
                continue;
            };
            if v.trim().is_empty() {
                continue;
            }
            attrs.push((s57::attr_name(c), s57::describe(c, &v)));
            raw.push((c.to_ascii_lowercase(), v));
        }
        // a light: its chart characteristic first ("Fl(4) W 30s 29m 14M")
        if class.code == "LIGHTS" {
            let vals: Vec<Option<String>> = s57::TILE_COLS.iter().map(|n| raw.iter().find(|(k, _)| k == n).map(|(_, v)| v.clone())).collect();
            let lbl = s57::light_label(&[s57::Light::from_attrs(&s57::Attrs(&vals))]);
            if !lbl.is_empty() {
                attrs.insert(0, ("Characteristic".to_string(), lbl));
            }
        }
        // a magnetic variation area: what the chart's figures give today (they are often years old)
        if let Some(valmag) = raw.iter().find(|(k, _)| k == "valmag").and_then(|(_, v)| v.parse::<f64>().ok()) {
            let num = |name: &str| raw.iter().find(|(k, _)| k == name).and_then(|(_, v)| v.parse::<f64>().ok());
            // RYRMGV is a year ("2019"); take the first four characters, as the chart label does
            let ref_year = raw.iter().find(|(k, _)| k == "ryrmgv").and_then(|(_, v)| v.trim().get(..4)?.parse::<f64>().ok());
            if let Some(ref_year) = ref_year {
                let now = s57::variation_at(valmag, num("valacm").unwrap_or(0.0), ref_year, s57::now_year());
                attrs.push(("Charted variation today".to_string(), s57::fmt_variation(now)));
            }
        }
        if let Some(i) = attrs.iter().position(|(k, _)| k == "Name") {
            let n = attrs.remove(i);
            attrs.insert(0, n);
        }
        let position = parse_gpkg(&geom).and_then(|g| match g {
            Geom::Points(p) => p.first().copied(),
            Geom::Lines(l) => l.first().and_then(|x| x.first().copied()),
            Geom::Polygons(p) => p.first().and_then(|x| x.first()).and_then(|x| x.first().copied()),
        });
        Some(FeatureInfo { code: class.code, class_name: class.name, band: t.band, position, attrs })
    }

    /// Charted dangers in `bbox` a boat drawing `safety_depth` must keep off:
    /// rocks, wrecks and obstructions that dry, are awash, or have less water
    /// (or an unknown depth); and, if `farms`, marine farms. Points and polygons.
    pub fn for_each_danger(&self, bbox: [f64; 4], safety_depth: f64, dangers: bool, farms: bool, mut f: impl FnMut(&Geom)) {
        for t in self.tables.iter().filter(|t| t.kind == Kind::Feature) {
            let code = t.class.unwrap().code;
            let want = match code {
                "UWTROC" | "WRECKS" | "OBSTRN" => dangers,
                "MARCUL" => farms,
                _ => false,
            };
            if !want {
                continue;
            }
            self.query_text(t, bbox, TILE_COLS, |row| {
                let a = Attrs(&row.vals);
                if code == "MARCUL" || is_danger(code, &a, safety_depth) {
                    f(&row.geom);
                }
            });
        }
    }
}

impl ChartStore {
    /// Charted areas of the S-57 classes `codes` in `bbox` (restricted and caution areas, traffic
    /// separation zones…): `f(code, class name, name, geometry)`, polygons only.
    pub fn for_each_area(&self, bbox: [f64; 4], codes: &[&str], mut f: impl FnMut(&str, &str, Option<&str>, &Geom)) {
        for t in self.tables.iter().filter(|t| t.kind == Kind::Feature) {
            let Some(class) = t.class else { continue };
            if !codes.contains(&class.code) {
                continue;
            }
            self.query_text(t, bbox, TILE_COLS, |row| {
                if matches!(row.geom, Geom::Polygons(_)) {
                    f(class.code, class.name, Attrs(&row.vals).get("objnam"), &row.geom);
                }
            });
        }
    }
}

/// Whether a rock, wreck or obstruction is a danger to a boat needing `safety_depth`.
pub fn is_danger(code: &str, a: &Attrs, safety_depth: f64) -> bool {
    if matches!(a.first("watlev"), Some(1 | 2 | 4 | 5 | 7)) {
        return true;
    }
    if let Some(d) = a.num("valsou") {
        return d < safety_depth;
    }
    match code {
        "WRECKS" => !matches!(a.first("catwrk"), Some(1 | 3)),
        // foul ground and fish havens are not a danger to surface navigation
        "OBSTRN" => !matches!(a.get("catobs").and_then(|s| s.split(',').next()).and_then(|s| s.trim().parse::<u32>().ok()), Some(5..=7)),
        _ => true,
    }
}

fn add_line(layer: &mut Layer, tp: &TileProj, pts: &[[f64; 2]], props: &[(&str, Value)]) {
    let mut out = Vec::new();
    for piece in clip_line(pts, tp.rect) {
        let q = quantise(&piece);
        if q.len() >= 2 {
            out.push(q);
        }
    }
    if !out.is_empty() {
        layer.add(&TileGeom::Lines(out), props);
    }
}

/// Rings of a polygon geometry (for callers that only want areas).
pub fn polygons(g: &Geom) -> &[Vec<Ring>] {
    match g {
        Geom::Polygons(p) => p,
        _ => &[],
    }
}

#[cfg(test)]
mod tests {

    /// At small scales a run of dangers becomes the most dangerous one, dangers by the coast
    /// are left out, and one alone in open water always stays; from zoom 12 every one shows.
    #[test]
    fn coverage_rings_thinned() {
        // a square with many points along its sides: the corners stay, the rest go
        let mut ring = Vec::new();
        for i in 0..100 {
            ring.push([i as f64 / 100.0, 0.0]);
        }
        for i in 0..100 {
            ring.push([1.0, i as f64 / 100.0]);
        }
        for i in 0..100 {
            ring.push([1.0 - i as f64 / 100.0, 1.0]);
        }
        for i in 0..100 {
            ring.push([0.0, 1.0 - i as f64 / 100.0]);
        }
        ring.push([0.0, 0.0]);
        let t = super::thin_ring(&ring, 0.001);
        assert_eq!(t.len(), 5, "{t:?}");
        assert_eq!(t.first(), t.last());
        assert!(t.contains(&[1.0, 0.0]) && t.contains(&[1.0, 1.0]) && t.contains(&[0.0, 1.0]));
        assert_eq!(super::thin_ring(&ring, 0.0).len(), ring.len());
    }

    #[test]
    fn hazards_thinned_at_small_scales() {
        // land: a square at the left of the tile
        let land = vec![vec![[0, 0], [1000, 0], [1000, 4096], [0, 4096]]];
        let cand = || {
            vec![
                (5.0, [2000, 2000], "run deep"),
                (-2.0, [2050, 2010], "run awash"),
                (3.0, [2100, 1990], "run 3 m"),
                (8.0, [3500, 600], "alone offshore"),
                (-2.0, [1040, 3000], "by the coast"),
            ]
        };
        let names = |v: Vec<([i32; 2], &'static str)>| {
            let mut n: Vec<&str> = v.into_iter().map(|(_, p)| p).collect();
            n.sort();
            n
        };
        assert_eq!(names(super::thin_hazards(8, cand(), &land)), vec!["alone offshore", "run awash"]);
        assert_eq!(names(super::thin_hazards(10, cand(), &land)), vec!["alone offshore", "by the coast", "run awash"]);
        assert_eq!(super::thin_hazards(12, cand(), &land).len(), 5);
    }
    #[test]
    fn date_ranges_filled_out() {
        let v = |m: &[(&str, &str)]| {
            super::date_props(|k| m.iter().find(|(a, _)| *a == k).map(|(_, b)| b.to_string()))
                .into_iter()
                .map(|(k, v)| match v {
                    super::Value::Str(s) => format!("{k}={s}"),
                    _ => String::new(),
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(v(&[("datsta", "20120816"), ("datend", "2086")]), ["ds=20120816", "de=20869999"]);
        assert_eq!(v(&[("persta", "--10"), ("perend", "--1215")]), ["ps=1000", "pe=1215"]);
        assert_eq!(v(&[("perend", "--03")]), ["ps=0000", "pe=0399"]);
        assert!(v(&[]).is_empty());
        let i = super::info_props("INFORM01,CHDATD01");
        assert_eq!(i.len(), 2);
    }

    #[test]
    fn one_light_in_several_bands_has_one_signature() {
        let l = |range: f64| Light {
            litchr: Some(2),
            siggrp: Some("(1)".into()),
            sigper: Some(10.0),
            colours: vec![1],
            height: None,
            range: Some(range),
            sectors: None,
            orient: None,
        };
        let (a, b) = (l(9.0), l(9.0));
        assert_eq!(light_signature([&a].into_iter()), light_signature([&a, &b].into_iter()));
        assert_ne!(light_signature([&a].into_iter()), light_signature([&l(7.0)].into_iter()));
        // Point Durham: 415 m between the 1:1.35M and 1:190k copies, 1.8 km to the 1:1.15M one
        assert!(415.0 < light_match_metres(2) && 1800.0 < light_match_metres(1));
        assert_eq!(light_match_metres(5), SAME_M);
    }

    use super::*;

    #[test]
    fn hazard_coverage_clipping_starts_at_chart_scales() {
        assert!(!clip_coverage_for(true, 6));
        assert!(clip_coverage_for(true, HAZARD_CLIP_MIN_ZOOM));
        assert!(clip_coverage_for(false, 0));
    }

    #[test]
    fn coverage_index_returns_only_intersecting_bounds() {
        let polygon = geo::Polygon::new(geo::LineString::from(vec![(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0), (0.0, 0.0)]), vec![]);
        let index = CoverageIndex::new(vec![
            (2, [0.0, 0.0, 1.0, 1.0], polygon.clone()),
            (3, [10.0, 10.0, 11.0, 11.0], polygon.clone()),
            (4, [1.5, 1.5, 2.5, 2.5], polygon),
        ]);
        let mut found: Vec<(u8, [f64; 4])> = index.intersecting([0.5, 0.5, 2.0, 2.0]).map(|(band, bounds, _)| (*band, *bounds)).collect();
        found.sort_by_key(|(band, _)| *band);
        assert_eq!(found, vec![(2, [0.0, 0.0, 1.0, 1.0]), (4, [1.5, 1.5, 2.5, 2.5])]);
    }

    #[test]
    fn feature_bounds_tree_returns_only_intersecting_copies() {
        let index = bounds_tree([([0.0, 0.0, 1.0, 1.0], (2, 4.0)), ([10.0, 10.0, 11.0, 11.0], (3, 5.0)), ([1.5, 1.5, 2.5, 2.5], (4, 6.0))]);
        let mut found: Vec<(u8, f64)> = index.locate_in_envelope_intersecting(&bounds_envelope([0.5, 0.5, 2.0, 2.0])).map(|copy| copy.data).collect();
        found.sort_by_key(|a| a.0);
        assert_eq!(found, vec![(2, 4.0), (4, 6.0)]);
    }

    #[test]
    fn cached_coverage_clip_matches_uncached_clip() {
        let ring = |x0, y0, x1, y1| vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
        let cover = geo::MultiPolygon::new(vec![geo::Polygon::new(geo::LineString::from(ring(0.0, 0.0, 1.0, 1.0)), vec![])]);
        let geom = Geom::Polygons(vec![vec![ring(-0.5, -0.5, 1.5, 1.5)]]);
        let cached = CoverageClip::new(&cover);
        assert_eq!(cut_inside_cached(&geom, &cached), clip_geom(&geom, &cover, false));
        assert_eq!(cut_outside_cached(&geom, &cached), cut_outside(&geom, &cover));
    }

    fn attrs(pairs: &[(&str, &str)]) -> Vec<Option<String>> {
        TILE_COLS.iter().map(|c| pairs.iter().find(|(k, _)| k == c).map(|(_, v)| v.to_string())).collect()
    }

    #[test]
    fn room_round_depth_circles() {
        let d = |x, y| ([x, y], vec![("syc", Value::Str("UWTROC03".into()))]);
        let plain = ([5000, 5000], vec![]);
        let hz = vec![d(100, 100), d(130, 140), d(3000, 3000), plain];
        let others: Vec<[i32; 2]> = hz.iter().map(|(q, _)| *q).collect();
        let r = super::room_around(&hz, &others);
        assert_eq!(r, vec![Some(50), Some(50), Some(1024), None]);
    }

    #[test]
    fn dangers() {
        let v = attrs(&[("watlev", "4")]);
        assert!(is_danger("UWTROC", &Attrs(&v), 3.0));
        let v = attrs(&[("watlev", "3"), ("valsou", "12")]);
        assert!(!is_danger("UWTROC", &Attrs(&v), 3.0));
        let v = attrs(&[("watlev", "3"), ("valsou", "1.8")]);
        assert!(is_danger("UWTROC", &Attrs(&v), 3.0));
        let v = attrs(&[("catwrk", "1")]);
        assert!(!is_danger("WRECKS", &Attrs(&v), 3.0));
        let v = attrs(&[("catobs", "7")]);
        assert!(!is_danger("OBSTRN", &Attrs(&v), 3.0));
        let v = attrs(&[]);
        assert!(is_danger("UWTROC", &Attrs(&v), 3.0));
    }
}

/// A charted vertical clearance near the boat (see [`ChartStore::clearances`]).
#[derive(Debug, Clone, serde::Serialize)]
pub struct Clearance {
    pub code: &'static str,
    pub class: &'static str,
    pub name: Option<String>,
    pub clearance_m: f64,
    pub distance_m: f64,
    /// True bearing from the boat to the nearest point.
    pub bearing: f64,
}

/// The IHO rules' texts at a point (tile pixels), one feature each in the text layer
/// (`ftx`): `txt`, alignment `h` (S/C/E) and `v` (T/C/B), offset `dx` `dy` (mm, y up),
/// colour token `c`, size `fs` (pt), text group `g`, display category `vg`, rotation
/// `rot`, with the feature's `base` properties (class, band, zooms).
fn put_texts(ftx: &mut Layer, at: [f64; 2], texts: &[crate::s52::Text], base: &[(&str, Value)]) {
    for t in texts {
        let mut p: Vec<(&str, Value)> = base.to_vec();
        p.push(("txt", Value::Str(t.text.clone())));
        p.push(("h", Value::Str(t.h.to_string())));
        p.push(("v", Value::Str(t.v.to_string())));
        if t.dx != 0.0 {
            p.push(("dx", Value::F64(t.dx)));
        }
        if t.dy != 0.0 {
            p.push(("dy", Value::F64(t.dy)));
        }
        p.push(("c", Value::Str(t.colour.clone())));
        p.push(("fs", Value::F64(t.size)));
        p.push(("g", Value::UInt(t.group as u64)));
        p.push(("vg", Value::UInt(t.category as u64)));
        if t.rot != 0.0 {
            p.push(("rot", Value::F64(t.rot)));
        }
        ftx.add(&TileGeom::Points(vec![[at[0].round() as i32, at[1].round() as i32]]), &p);
    }
}

/// When a feature is charted for (S-57 DATSTA/DATEND, and each year PERSTA/PEREND) as tile
/// properties the chart filters on the viewing date: `ds` and `de` (CCYYMMDD, a partial
/// date filled out to its first or last day), `ps` and `pe` (MMDD, likewise).
fn date_props(get: impl Fn(&str) -> Option<String>) -> Vec<(&'static str, Value)> {
    let digits = |v: String| -> String { v.chars().filter(char::is_ascii_digit).collect() };
    let fill = |d: String, n: usize, c: char| -> Option<String> {
        if d.is_empty() || d.len() > n {
            return None;
        }
        Some(format!("{d}{}", c.to_string().repeat(n - d.len())))
    };
    let mut out = Vec::new();
    if let Some(v) = get("datsta").map(digits).and_then(|d| fill(d, 8, '0')) {
        out.push(("ds", Value::Str(v)));
    }
    if let Some(v) = get("datend").map(digits).and_then(|d| fill(d, 8, '9')) {
        out.push(("de", Value::Str(v)));
    }
    let ps = get("persta").map(digits).and_then(|d| fill(d, 4, '0'));
    let pe = get("perend").map(digits).and_then(|d| fill(d, 4, '9'));
    if ps.is_some() || pe.is_some() {
        out.push(("ps", Value::Str(ps.unwrap_or_else(|| "0000".into()))));
        out.push(("pe", Value::Str(pe.unwrap_or_else(|| "1299".into()))));
    }
    out
}

/// The IHO information symbols as tile properties: `si` the chart notes' ("i" and the
/// like), `sd` the date-dependent symbol (CHDATD01), each shown when the mariner asks.
/// A number property's value.
fn prop_f64(props: &[(&str, Value)], key: &str) -> Option<f64> {
    props.iter().find(|(k, _)| *k == key).and_then(|(_, v)| match v {
        Value::F64(f) => Some(*f),
        Value::UInt(u) => Some(*u as f64),
        Value::Str(_) => None,
    })
}

fn info_props(si: &str) -> Vec<(&'static str, Value)> {
    let (date, info): (Vec<&str>, Vec<&str>) = si.split(',').filter(|x| !x.is_empty()).partition(|x| x.starts_with("CHDATD"));
    let mut out = Vec::new();
    if !info.is_empty() {
        out.push(("si", Value::Str(info.join(","))));
    }
    if !date.is_empty() {
        out.push(("sd", Value::Str(date.join(","))));
    }
    out
}

/// For each hazard with a depth circle (`syc`), the distance in tile units to the nearest
/// point of `others` (hazards and marks, itself left out), up to ROOM_MAX.
fn room_around(hz: &[([i32; 2], Vec<(&'static str, Value)>)], others: &[[i32; 2]]) -> Vec<Option<u32>> {
    const ROOM_MAX: i32 = 1024;
    const CELL: i32 = 256;
    let mut grid: HashMap<(i32, i32), Vec<[i32; 2]>> = HashMap::new();
    for q in others {
        grid.entry((q[0].div_euclid(CELL), q[1].div_euclid(CELL))).or_default().push(*q);
    }
    let reach = ROOM_MAX / CELL;
    hz.iter()
        .map(|(q, props)| {
            if !props.iter().any(|(k, _)| *k == "syc") {
                return None;
            }
            let (cx, cy) = (q[0].div_euclid(CELL), q[1].div_euclid(CELL));
            let mut best = (ROOM_MAX as i64).pow(2);
            for gx in cx - reach..=cx + reach {
                for gy in cy - reach..=cy + reach {
                    for o in grid.get(&(gx, gy)).into_iter().flatten() {
                        let d = ((o[0] - q[0]) as i64).pow(2) + ((o[1] - q[1]) as i64).pow(2);
                        if d > 0 && d < best {
                            best = d;
                        }
                    }
                }
            }
            Some((best as f64).sqrt().round() as u32)
        })
        .collect()
}

#[cfg(test)]
mod outline_tests {
    use super::*;

    #[test]
    fn an_area_cut_at_a_chart_limit_has_no_boundary_along_it() {
        // a chart covering x 0..1; an area running past its east limit, cut there
        let edges = CoverEdges::from_rings(&[vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0], [0.0, 0.0]]]);
        let area = Geom::Polygons(vec![vec![vec![[0.5, 0.2], [1.0, 0.2], [1.0, 0.6], [0.5, 0.6], [0.5, 0.2]]]]);
        let Geom::Lines(l) = real_outline(&area, &edges) else { panic!() };
        // one line round the three real sides, from the limit back to it
        assert_eq!(l, vec![vec![[1.0, 0.6], [0.5, 0.6], [0.5, 0.2], [1.0, 0.2]]]);
    }

    #[test]
    fn an_area_inside_the_chart_keeps_its_whole_boundary() {
        let edges = CoverEdges::from_rings(&[vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0], [0.0, 0.0]]]);
        let ring = vec![[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.2]];
        let Geom::Lines(l) = real_outline(&Geom::Polygons(vec![vec![ring.clone()]]), &edges) else { panic!() };
        assert_eq!(l, vec![ring]);
    }

    #[test]
    fn a_chord_between_two_points_on_the_limit_is_kept() {
        // a boundary leaving the limit at (1, 0.2) and coming back at (1, 0.6) in one straight
        // line across the chart is real (its middle is off the limit)
        let edges = CoverEdges::from_rings(&[vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0], [0.0, 0.0]]]);
        assert!(!edges.along([1.0, 0.2], [0.0, 0.6]));
        assert!(edges.along([1.0, 0.2], [1.0, 0.6]));
        // a stepped limit, cut into pieces that span two of its segments
        let steps = CoverEdges::from_rings(&[vec![[0.0, 0.0], [0.5, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 0.0]]]);
        assert!(steps.along([0.25, 0.0], [0.75, 0.0]));
    }
}
