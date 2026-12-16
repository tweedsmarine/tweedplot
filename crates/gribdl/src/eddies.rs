//! Eddies from sea surface height: outlines each day and tracks from day to day.
//!
//! An eddy shows in the sea surface height as a closed hill (warm core: the water turns
//! anticlockwise round it in the Southern Hemisphere) or a closed hollow (cold core). After the
//! large-scale slope is taken out, each hill top is grown outwards a centimetre at a time for as
//! long as the patch stays closed (not reaching the edge of the area), holds no higher top of its
//! own, stays roughly round and no wider than a big eddy: the last such patch is the eddy (the
//! closed-contour method of Chelton et al. 2011 and py-eddy-tracker, Mason et al. 2014, simplified).
//! Hollows the same way, upside down. Then each day's eddies are joined to the day before's nearest
//! of the same kind, so an eddy keeps its number as it drifts.
//!
//! Written out as one grid a day: 0 outside eddies, +n inside warm-core eddy number n, −n inside
//! cold-core eddy n. The app draws the outlines and joins the centres into tracks.

/// Sea surface height (m) on a regular grid, rows south to north; NaN on land.
pub struct Ssh<'a> {
    pub lon0: f64,
    pub lat0: f64,
    pub dlon: f64,
    pub dlat: f64,
    pub ni: usize,
    pub nj: usize,
    pub h: &'a [f32],
}

/// One eddy on one day.
#[derive(Debug, Clone)]
pub struct Eddy {
    /// +1 warm core (a hill), −1 cold core (a hollow).
    pub sign: i32,
    /// Centre (the patch's centroid), degrees.
    pub lon: f64,
    pub lat: f64,
    /// Height of the top above (or the bottom below) the outline, m.
    pub amp: f64,
    /// Radius of a circle of the same area, km.
    pub radius_km: f64,
    /// The cells inside (indices j·ni + i).
    pub cells: Vec<usize>,
}

/// The smallest eddy kept: amplitude (m) and radius (km). A model at about 9 km shows eddies
/// from about 20 km across.
pub const MIN_AMP: f64 = 0.02;
pub const MIN_RADIUS_KM: f64 = 12.0;
/// The largest: radius (km).
pub const MAX_RADIUS_KM: f64 = 200.0;
/// Height step while growing a patch (m).
const STEP: f64 = 0.01;
/// How round a patch must be: its area over the area of the circle through its furthest cell.
const MIN_ROUND: f64 = 0.4;
/// Width (km) of the smoothing that gives the large-scale slope taken out first.
pub const SMOOTH_KM: f64 = 300.0;

fn km_per_deg() -> f64 {
    111.32
}

/// The height with the large-scale slope taken out: each cell less the mean of the water within
/// about `SMOOTH_KM` / 2 of it (a box mean, done separably).
pub fn anomaly(s: &Ssh) -> Vec<f64> {
    let (ni, nj) = (s.ni, s.nj);
    let mid = (s.lat0 + s.dlat * nj as f64 / 2.0).to_radians().cos().max(0.2);
    let rx = ((SMOOTH_KM / 2.0) / (s.dlon * km_per_deg() * mid)).round().max(1.0) as isize;
    let ry = ((SMOOTH_KM / 2.0) / (s.dlat * km_per_deg())).round().max(1.0) as isize;
    let ok = |k: usize| s.h[k].is_finite();
    // rows, then columns: sums and counts of the water cells
    let mut sx = vec![0.0f64; ni * nj];
    let mut cx = vec![0.0f64; ni * nj];
    for j in 0..nj {
        for i in 0..ni {
            let (mut a, mut c) = (0.0, 0.0);
            for d in -rx..=rx {
                let ii = i as isize + d;
                if ii >= 0 && (ii as usize) < ni && ok(j * ni + ii as usize) {
                    a += s.h[j * ni + ii as usize] as f64;
                    c += 1.0;
                }
            }
            sx[j * ni + i] = a;
            cx[j * ni + i] = c;
        }
    }
    let mut out = vec![f64::NAN; ni * nj];
    for j in 0..nj {
        for i in 0..ni {
            if !ok(j * ni + i) {
                continue;
            }
            let (mut a, mut c) = (0.0, 0.0);
            for d in -ry..=ry {
                let jj = j as isize + d;
                if jj >= 0 && (jj as usize) < nj {
                    a += sx[jj as usize * ni + i];
                    c += cx[jj as usize * ni + i];
                }
            }
            out[j * ni + i] = s.h[j * ni + i] as f64 - if c > 0.0 { a / c } else { 0.0 };
        }
    }
    out
}

/// The eddies in one day's height.
pub fn detect(s: &Ssh) -> Vec<Eddy> {
    let a = anomaly(s);
    let mut out = detect_kind(s, &a, 1);
    let neg: Vec<f64> = a.iter().map(|x| -x).collect();
    out.extend(detect_kind(s, &neg, -1));
    out
}

fn neighbours(k: usize, ni: usize, nj: usize) -> impl Iterator<Item = usize> {
    let (i, j) = ((k % ni) as isize, (k / ni) as isize);
    [(1isize, 0isize), (-1, 0), (0, 1), (0, -1)].into_iter().filter_map(move |(a, b)| {
        let (ii, jj) = (i + a, j + b);
        (ii >= 0 && jj >= 0 && (ii as usize) < ni && (jj as usize) < nj).then(|| jj as usize * ni + ii as usize)
    })
}

/// Hills of `a` (for hollows, pass −a): grown from each top as described in the module notes.
fn detect_kind(s: &Ssh, a: &[f64], sign: i32) -> Vec<Eddy> {
    let (ni, nj) = (s.ni, s.nj);
    let n = ni * nj;
    // the tops: higher than all eight neighbours (all water)
    let mut tops: Vec<usize> = (0..n)
        .filter(|&k| {
            let v = a[k];
            if !v.is_finite() {
                return false;
            }
            let (i, j) = ((k % ni) as isize, (k / ni) as isize);
            for b in -1..=1isize {
                for c in -1..=1isize {
                    if b == 0 && c == 0 {
                        continue;
                    }
                    let (ii, jj) = (i + c, j + b);
                    if ii < 0 || jj < 0 || ii as usize >= ni || jj as usize >= nj {
                        return false;
                    }
                    let w = a[jj as usize * ni + ii as usize];
                    if !w.is_finite() || w >= v {
                        return false;
                    }
                }
            }
            true
        })
        .collect();
    // the highest first: a lower top inside a higher one's patch is part of it
    tops.sort_by(|&x, &y| a[y].partial_cmp(&a[x]).unwrap_or(std::cmp::Ordering::Equal));
    let mut taken = vec![false; n];
    let mut out = Vec::new();
    let cell_km2 = |j: usize| {
        let lat = s.lat0 + j as f64 * s.dlat;
        (s.dlon * km_per_deg() * lat.to_radians().cos().max(0.05)) * (s.dlat * km_per_deg())
    };
    let mut mark = vec![u32::MAX; n];
    for (ti, &top) in tops.iter().enumerate() {
        if taken[top] {
            continue;
        }
        let peak = a[top];
        let mut best: Option<(Vec<usize>, f64)> = None;
        let mut level = peak - STEP;
        loop {
            // the patch at this level: water at or above it, joined to the top
            let mut patch = vec![top];
            mark[top] = ti as u32;
            let mut q = 0;
            let mut ok = true;
            while q < patch.len() {
                let k = patch[q];
                q += 1;
                let (i, j) = (k % ni, k / ni);
                // reaching the edge: not closed in this area
                if i == 0 || j == 0 || i + 1 == ni || j + 1 == nj {
                    ok = false;
                    break;
                }
                for m in neighbours(k, ni, nj) {
                    if mark[m] != ti as u32 && a[m].is_finite() && a[m] >= level {
                        // another eddy's cells, or a higher top of its own: two eddies joined
                        if taken[m] || a[m] > peak {
                            ok = false;
                            break;
                        }
                        mark[m] = ti as u32;
                        patch.push(m);
                    }
                }
                if !ok {
                    break;
                }
            }
            // clear the marks for the next level (they must not leak into the next top)
            for &k in &patch {
                mark[k] = u32::MAX;
            }
            if !ok {
                break;
            }
            let area: f64 = patch.iter().map(|&k| cell_km2(k / ni)).sum();
            let r = (area / std::f64::consts::PI).sqrt();
            if r > MAX_RADIUS_KM {
                break;
            }
            // roundness: the area against the circle through the furthest cell from the centroid
            let (cx, cy) = centroid(s, &patch);
            let cos = cy.to_radians().cos().max(0.05);
            let far = patch
                .iter()
                .map(|&k| {
                    let (lon, lat) = (s.lon0 + (k % ni) as f64 * s.dlon, s.lat0 + (k / ni) as f64 * s.dlat);
                    (((lon - cx) * cos).powi(2) + (lat - cy).powi(2)).sqrt() * km_per_deg()
                })
                .fold(0.0f64, f64::max)
                .max(1e-6);
            if patch.len() > 4 && area / (std::f64::consts::PI * far * far) < MIN_ROUND {
                break;
            }
            best = Some((patch, peak - level));
            level -= STEP;
        }
        let Some((cells, amp)) = best else { continue };
        let area: f64 = cells.iter().map(|&k| cell_km2(k / ni)).sum();
        let radius_km = (area / std::f64::consts::PI).sqrt();
        if amp < MIN_AMP || radius_km < MIN_RADIUS_KM {
            continue;
        }
        for &k in &cells {
            taken[k] = true;
        }
        let (lon, lat) = centroid(s, &cells);
        out.push(Eddy { sign, lon, lat, amp, radius_km, cells });
    }
    out
}

fn centroid(s: &Ssh, cells: &[usize]) -> (f64, f64) {
    let n = cells.len().max(1) as f64;
    let (x, y) = cells.iter().fold((0.0, 0.0), |(x, y), &k| (x + (k % s.ni) as f64, y + (k / s.ni) as f64));
    (s.lon0 + x / n * s.dlon, s.lat0 + y / n * s.dlat)
}

/// Number the eddies of successive days into tracks: an eddy takes the number of the day before's
/// eddy of the same kind whose centre is nearest, if within `max(30 km, its radius)`; otherwise a
/// new number. Returns the numbers, day by day (1, 2, …).
pub fn track(days: &[Vec<Eddy>]) -> Vec<Vec<u32>> {
    let mut next = 1u32;
    let mut out: Vec<Vec<u32>> = Vec::new();
    for (d, eds) in days.iter().enumerate() {
        let mut ids = vec![0u32; eds.len()];
        let mut used = std::collections::HashSet::new();
        if d > 0 {
            let prev = &days[d - 1];
            let prev_ids = &out[d - 1];
            // the closest pairs first
            let mut pairs: Vec<(f64, usize, usize)> = Vec::new();
            for (a, e) in eds.iter().enumerate() {
                for (b, p) in prev.iter().enumerate() {
                    if p.sign != e.sign {
                        continue;
                    }
                    let km = ((e.lon - p.lon) * e.lat.to_radians().cos()).hypot(e.lat - p.lat) * km_per_deg();
                    if km <= 30f64.max(p.radius_km.max(e.radius_km)) {
                        pairs.push((km, a, b));
                    }
                }
            }
            pairs.sort_by(|x, y| x.0.partial_cmp(&y.0).unwrap_or(std::cmp::Ordering::Equal));
            for (_, a, b) in pairs {
                if ids[a] == 0 && !used.contains(&b) {
                    ids[a] = prev_ids[b];
                    used.insert(b);
                }
            }
        }
        for id in ids.iter_mut() {
            if *id == 0 {
                *id = next;
                next += 1;
            }
        }
        out.push(ids);
    }
    out
}

/// One day's grid: 0 outside, ±track number inside (+ warm core, − cold core); NaN on land.
pub fn grid(s: &Ssh, eddies: &[Eddy], ids: &[u32]) -> Vec<f32> {
    let mut g: Vec<f32> = s.h.iter().map(|x| if x.is_finite() { 0.0 } else { f32::NAN }).collect();
    for (e, &id) in eddies.iter().zip(ids) {
        for &k in &e.cells {
            g[k] = (e.sign as f32) * id as f32;
        }
    }
    g
}

/// Days of history kept for the tracks before the first day shown.
pub const DAYS_HISTORY: i64 = 10;

/// How far beyond the area the height is needed (degrees): eddies cut by the edge are left out,
/// so a margin keeps those near it.
pub const PAD_DEG: f64 = 1.5;

#[cfg(test)]
mod tests {
    use super::*;

    /// A 30 km Gaussian hill (8 cm) and a hollow, on a gentle slope, 0.05° grid.
    fn field(dx: f64) -> (Vec<f32>, usize, usize) {
        let (ni, nj) = (120, 100);
        let mut h = vec![0f32; ni * nj];
        for j in 0..nj {
            for i in 0..ni {
                let (lon, lat) = (170.0 + i as f64 * 0.05, -44.0 + j as f64 * 0.05);
                let g = |x0: f64, y0: f64, r: f64| {
                    let d = (((lon - x0) * 0.73).powi(2) + (lat - y0).powi(2)).sqrt() * 111.32;
                    (-(d * d) / (2.0 * r * r)).exp()
                };
                h[j * ni + i] = (0.002 * (lat + 44.0) + 0.08 * g(172.0 + dx, -42.0, 30.0) - 0.06 * g(174.5, -41.5, 25.0)) as f32;
            }
        }
        (h, ni, nj)
    }

    #[test]
    fn finds_a_warm_and_a_cold_eddy_and_tracks_them() {
        let (h0, ni, nj) = field(0.0);
        let (h1, _, _) = field(0.1); // a day later the hill has moved ~8 km east
        let s0 = Ssh { lon0: 170.0, lat0: -44.0, dlon: 0.05, dlat: 0.05, ni, nj, h: &h0 };
        let s1 = Ssh { h: &h1, ..s0 };
        let (d0, d1) = (detect(&s0), detect(&s1));
        assert_eq!(d0.len(), 2, "{d0:?}");
        let warm = d0.iter().find(|e| e.sign == 1).unwrap();
        assert!((warm.lon - 172.0).abs() < 0.1 && (warm.lat + 42.0).abs() < 0.1, "{} {}", warm.lon, warm.lat);
        assert!(warm.amp > 0.04 && warm.radius_km > 20.0 && warm.radius_km < 90.0, "{} {}", warm.amp, warm.radius_km);
        let cold = d0.iter().find(|e| e.sign == -1).unwrap();
        assert!((cold.lon - 174.5).abs() < 0.1, "{}", cold.lon);
        let ids = track(&[d0.clone(), d1.clone()]);
        // the same two numbers both days, each with its own kind
        let num = |d: &[Eddy], ids: &[u32], sign: i32| ids[d.iter().position(|e| e.sign == sign).unwrap()];
        assert_eq!(num(&d0, &ids[0], 1), num(&d1, &ids[1], 1));
        assert_eq!(num(&d0, &ids[0], -1), num(&d1, &ids[1], -1));
        assert_ne!(num(&d0, &ids[0], 1), num(&d0, &ids[0], -1));
        let g = grid(&s0, &d0, &ids[0]);
        let at = |lon: f64, lat: f64| g[(((lat + 44.0) / 0.05).round() as usize) * ni + ((lon - 170.0) / 0.05).round() as usize];
        assert_eq!(at(172.0, -42.0), num(&d0, &ids[0], 1) as f32);
        assert_eq!(at(174.5, -41.5), -(num(&d0, &ids[0], -1) as f32));
        assert_eq!(at(170.5, -43.5), 0.0);
    }

    #[test]
    fn a_flat_or_sloping_sea_has_no_eddies() {
        let (ni, nj) = (60, 60);
        let h: Vec<f32> = (0..ni * nj).map(|k| (0.003 * (k / ni) as f64) as f32).collect();
        let s = Ssh { lon0: 170.0, lat0: -44.0, dlon: 0.05, dlat: 0.05, ni, nj, h: &h };
        assert!(detect(&s).is_empty());
    }
}
