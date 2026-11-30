//! The look-ahead zone (Alarms › Look-ahead): the water the boat will sweep over the next few
//! minutes, checked against the charts. The zone's shape comes from the data panel side
//! (lookahead.js): a path along the predicted track (course over ground curved by the rate of
//! turn), each point with the zone's half-width there (a cone widens along it, a frame doesn't).
//! Here it is swept across at about the raster's cell size, nearest the boat first, for:
//!  - water shallower than the safety contour, land, and rocks, wrecks and obstructions with less
//!    water than the safety contour (the IHO's isolated dangers): the alarm;
//!  - marine farms: a warning;
//!  - areas the IMO ECDIS standard asks to be told of (restricted, caution, traffic separation,
//!    anchorage, military practice…): a caution, only for an area the boat is not already in.
//!
//! The charts first, as an ECDIS does: wherever a chart covers the water (its coverage, depth
//! areas or land), only the chart says what is there: its depth areas and land, the largest-scale
//! chart over a smaller-scale one. Topo50 and the world coastline (GSHHG) stand in only where no
//! chart covers the place, and a hit on them is told apart ("coastline": land from the coastline
//! data, not charted here).

use routing::raster::{Raster, BLOCKED, FREE};
use serde::Serialize;

/// The IMO areas with special conditions (MSC.232(82) appendix 5), as S-57 classes.
const AREAS: &[&str] =
    &["TSSLPT", "TSEZNE", "TSSCRS", "TSSRON", "ISTZNE", "PRCARE", "RESARE", "CTNARE", "OSPARE", "MIPARE", "SPLARE", "SUBTLN", "ACHARE", "DWRTPT"];

#[derive(Serialize, Debug, Clone)]
pub struct Hit {
    /// "land" (charted land), "coastline" (land from Topo50 or the world coastline where no chart
    /// covers the place), "shallow", "danger", "farm" or the area's S-57 class
    pub kind: String,
    /// the area's class name (Restricted area…) and its name, for areas
    pub class: Option<String>,
    pub name: Option<String>,
    /// along the predicted track to the hit, metres
    pub dist_m: f64,
    pub lon: f64,
    pub lat: f64,
}

#[derive(Serialize, Debug, Default)]
pub struct LookAhead {
    pub hazard: Option<Hit>,
    pub farm: Option<Hit>,
    pub area: Option<Hit>,
}

const M_PER_DEG: f64 = 111_320.0;

/// The point `off` metres to starboard (negative: port) of a path point heading `hdg`.
fn beside(p: [f64; 4], off: f64) -> [f64; 2] {
    let k = p[1].to_radians().cos().max(0.01);
    let a = (p[2] + 90.0).to_radians();
    [p[0] + off * a.sin() / (M_PER_DEG * k), p[1] + off * a.cos() / M_PER_DEG]
}

/// Along-track distance of each path point from the first, metres.
fn along(path: &[[f64; 4]]) -> Vec<f64> {
    let mut d = vec![0.0; path.len()];
    for i in 1..path.len() {
        let k = path[i][1].to_radians().cos();
        let dx = (path[i][0] - path[i - 1][0]) * M_PER_DEG * k;
        let dy = (path[i][1] - path[i - 1][1]) * M_PER_DEG;
        d[i] = d[i - 1] + dx.hypot(dy);
    }
    d
}

/// The zone swept nearest the boat first: `test(lon, lat)` at each point across each path point,
/// from `skip_m` along; the first one it is true for.
fn sweep(path: &[[f64; 4]], dist: &[f64], step_m: f64, skip_m: f64, mut test: impl FnMut([f64; 2]) -> bool) -> Option<(f64, [f64; 2])> {
    for (i, p) in path.iter().enumerate() {
        if dist[i] < skip_m {
            continue;
        }
        let w = p[3].max(0.0);
        let n = ((2.0 * w / step_m).ceil() as usize).clamp(1, 120);
        // the centre first, then outwards both sides: the nearest the track wins at a tie
        let mut offs = vec![0.0];
        for j in 1..=n / 2 + 1 {
            let o = (j as f64 * 2.0 * w / n as f64).min(w);
            offs.push(o);
            offs.push(-o);
        }
        for o in offs {
            let q = beside(*p, o);
            if test(q) {
                return Some((dist[i], q));
            }
        }
    }
    None
}

fn bbox(path: &[[f64; 4]]) -> [f64; 4] {
    let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for p in path {
        for o in [-p[3], p[3]] {
            let q = beside(*p, o);
            b = [b[0].min(q[0]), b[1].min(q[1]), b[2].max(q[0]), b[3].max(q[1])];
        }
    }
    let pad = 50.0 / M_PER_DEG;
    [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad]
}

// The chart-first hazard map's cells (beside routing's UNKNOWN, FREE and BLOCKED)
const SHALLOW: u8 = 10;
const CHART_LAND: u8 = 11;
const COAST_LAND: u8 = 12;
const DANGER: u8 = 13;

/// The hazards in `b`, charts first: each cell SHALLOW, CHART_LAND, COAST_LAND, DANGER, or
/// FREE/UNKNOWN (water, or nothing known). See the module's note.
fn hazard_map(store: &chart::ChartStore, b: [f64; 4], contour: f64, cell: f64) -> Raster {
    const MAX: usize = 3_000_000;
    let mut r = Raster::new(b, cell, MAX);
    // where a chart covers the place: its coverage, its depth areas, its land
    let mut charted = Raster::new(b, cell, MAX);
    store.for_each_coverage(b, |_, rings| charted.fill(rings, BLOCKED));
    // depth areas and the charts' own land, band by band from the smallest scale: a larger-scale
    // chart's water or land replaces a smaller-scale one's where it has them
    let mut by_band: std::collections::BTreeMap<u8, (Vec<(bool, Vec<chart::geom::Ring>)>, Vec<Vec<chart::geom::Ring>>)> = Default::default();
    store.for_each_depth_area(b, |band, drval1, rings| {
        by_band.entry(band).or_default().0.push((drval1.is_none_or(|d| d < contour), rings.to_vec()));
    });
    store.for_each_chart_land(b, |band, rings| by_band.entry(band).or_default().1.push(rings.to_vec()));
    for (depths, lands) in by_band.values() {
        for (shallow, rings) in depths {
            r.fill(rings, if *shallow { SHALLOW } else { FREE });
            charted.fill(rings, BLOCKED);
        }
        for rings in lands {
            r.fill(rings, CHART_LAND);
            charted.fill(rings, BLOCKED);
        }
        // edges last, so a spit or a shoal thinner than a cell isn't slipped through
        for (shallow, rings) in depths {
            if *shallow {
                r.outline(rings, SHALLOW);
            }
        }
        for rings in lands {
            r.outline(rings, CHART_LAND);
        }
    }
    // Topo50 and the world coastline only where no chart covers the place (lakes left as water)
    let mut coast = Raster::new(b, cell, MAX);
    store.for_each_land(b, |rings| {
        // for_each_land also gives the ENC cells' land (band > 0): that is charted, done above
        coast.fill(rings, BLOCKED);
        coast.outline(rings, BLOCKED);
    });
    let c = coast.cell_size_m();
    store.for_each_world_land(b, c, |rings| {
        coast.fill(rings, BLOCKED);
        coast.outline(rings, BLOCKED);
    });
    store.for_each_lake(b, false, |rings| coast.fill(rings, FREE));
    merge_uncharted(&mut r, &charted, &coast);
    // the charts' rocks, wrecks and obstructions with less water than the contour
    store.for_each_danger(b, contour, true, false, |g| match g {
        chart::geom::Geom::Points(pts) => pts.iter().for_each(|p| r.mark_point(p, DANGER)),
        chart::geom::Geom::Polygons(polys) => {
            for p in polys {
                r.fill(p, DANGER);
                r.outline(p, DANGER);
            }
        }
        chart::geom::Geom::Lines(_) => {}
    });
    r
}

/// Land from the coastline data, only in cells no chart covers. The three rasters share a grid.
fn merge_uncharted(r: &mut Raster, charted: &Raster, coast: &Raster) {
    for i in 0..r.cells.len().min(charted.cells.len()).min(coast.cells.len()) {
        if charted.cells[i] != BLOCKED && coast.cells[i] == BLOCKED {
            r.cells[i] = COAST_LAND;
        }
    }
}

/// Check the zone (`path`: [lon, lat, heading °T, half-width m], from the boat outwards) against
/// the charts for a boat needing `contour` metres (the safety contour).
pub fn check(store: &chart::ChartStore, path: &[[f64; 4]], contour: f64, areas: bool) -> LookAhead {
    let mut out = LookAhead::default();
    if path.len() < 2 {
        return out;
    }
    let dist = along(path);
    let b = bbox(path);
    // a cell size to suit the zone: 10 m close in, coarser for a long fast one
    let span = ((b[2] - b[0]) * M_PER_DEG * b[1].to_radians().cos()).max((b[3] - b[1]) * M_PER_DEG);
    let cell = (span / 600.0).clamp(10.0, 40.0);
    // start a little ahead: the boat may be lying just over the contour's edge (alongside, say)
    let skip = 20.0;
    let map = hazard_map(store, b, contour, cell);
    let mut kind = 0u8;
    if let Some((d, q)) = sweep(path, &dist, cell, skip, |q| {
        kind = map.at(q[1], q[0]);
        kind >= SHALLOW
    }) {
        let kind = match kind {
            CHART_LAND => "land",
            COAST_LAND => "coastline",
            DANGER => "danger",
            _ => "shallow",
        };
        out.hazard = Some(Hit { kind: kind.into(), class: None, name: None, dist_m: d, lon: q[0], lat: q[1] });
    }
    // marine farms
    let mut farms = Raster::new(b, cell, 3_000_000);
    let mut any = false;
    store.for_each_danger(b, contour, false, true, |g| {
        if let chart::geom::Geom::Polygons(polys) = g {
            for p in polys {
                farms.fill(p, BLOCKED);
                farms.block_outline(p);
                any = true;
            }
        }
    });
    if any {
        if let Some((d, q)) = sweep(path, &dist, cell, skip, |q| farms.at(q[1], q[0]) == BLOCKED) {
            out.farm = Some(Hit { kind: "farm".into(), class: Some("Marine farm".into()), name: None, dist_m: d, lon: q[0], lat: q[1] });
        }
    }
    if areas {
        let boat = [path[0][0], path[0][1]];
        let mut list: Vec<(String, String, Option<String>, Vec<Vec<chart::geom::Ring>>)> = Vec::new();
        store.for_each_area(b, AREAS, |code, class, name, g| {
            if let chart::geom::Geom::Polygons(polys) = g {
                for p in polys {
                    // an area the boat is already in isn't ahead of it
                    if !chart::point_in_polygon(p, boat[0], boat[1]) {
                        list.push((code.to_string(), class.to_string(), name.map(str::to_string), vec![p.clone()]));
                    }
                }
            }
        });
        if !list.is_empty() {
            let mut found: Option<usize> = None;
            if let Some((d, q)) = sweep(path, &dist, cell, skip, |q| {
                found = list.iter().position(|(_, _, _, ps)| ps.iter().any(|p| chart::point_in_polygon(p, q[0], q[1])));
                found.is_some()
            }) {
                let (code, class, name, _) = &list[found.unwrap_or(0)];
                out.area = Some(Hit { kind: code.clone(), class: Some(class.clone()), name: name.clone(), dist_m: d, lon: q[0], lat: q[1] });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coastline_only_where_no_chart() {
        let b = [174.0, -41.0, 174.01, -40.99];
        let mut r = Raster::new(b, 100.0, 10_000);
        let mut charted = Raster::new(b, 100.0, 10_000);
        let mut coast = Raster::new(b, 100.0, 10_000);
        let n = r.cells.len();
        // the coastline data says land everywhere; a chart covers the first half and says water there
        coast.cells.iter_mut().for_each(|c| *c = BLOCKED);
        for i in 0..n / 2 {
            charted.cells[i] = BLOCKED;
            r.cells[i] = FREE;
        }
        merge_uncharted(&mut r, &charted, &coast);
        assert!(r.cells[..n / 2].iter().all(|&c| c == FREE), "the chart's water stands");
        assert!(r.cells[n / 2..].iter().all(|&c| c == COAST_LAND), "coastline land only off the charts");
    }

    #[test]
    fn sweeps_nearest_first_and_across() {
        // a straight path north, 100 m wide each side
        let path: Vec<[f64; 4]> = (0..=10).map(|i| [174.0, -41.0 + i as f64 * 100.0 / M_PER_DEG, 0.0, 100.0]).collect();
        let dist = along(&path);
        assert!((dist[10] - 1000.0).abs() < 1.0);
        // something 60 m to port, 500 m on: found there, not at the far end
        let target_lat = -41.0 + 500.0 / M_PER_DEG;
        let hit = sweep(&path, &dist, 10.0, 20.0, |q| {
            let dx = (q[0] - 174.0) * M_PER_DEG * (-41f64).to_radians().cos();
            (q[1] - target_lat).abs() * M_PER_DEG < 5.0 && (dx + 60.0).abs() < 15.0
        });
        let (d, q) = hit.expect("found");
        assert!((d - 500.0).abs() < 1.0);
        assert!(q[0] < 174.0, "to port");
        // nothing outside the width
        assert!(sweep(&path, &dist, 10.0, 20.0, |q| ((q[0] - 174.0) * M_PER_DEG).abs() > 150.0).is_none());
    }
}
