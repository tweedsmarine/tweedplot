//! Front lines from the currents: backward-in-time finite-time Lyapunov exponents (FTLE).
//!
//! Water is followed backwards from each point of a fine grid through the past days' surface
//! currents. Where neighbouring water came from far apart, the flow has drawn it together along a
//! line: a front (a Lagrangian coherent structure, Shadden et al. 2005; the same idea as AVISO's
//! finite-size Lyapunov exponents, d'Ovidio et al. 2004). Bait, plankton and the fish that feed on
//! them gather along these lines, and they don't need clear sky. The value is how fast neighbouring
//! water has been pulled apart going back in time, per day: about 0.1 a day is a weak line, 0.3 and
//! more a strong one.
//!
//! Pure maths here (no downloads); `cmems` fetches the currents.

/// Earth radius used for metres to degrees, m.
const R: f64 = 6_371_000.0;

/// Daily (or any regular) surface currents on a regular grid: `u[t][j * ni + i]` eastward and `v`
/// northward (m/s), rows south to north; NaN on land.
pub struct Flow {
    pub lon0: f64,
    pub lat0: f64,
    pub dlon: f64,
    pub dlat: f64,
    pub ni: usize,
    pub nj: usize,
    /// Unix seconds, increasing.
    pub times: Vec<i64>,
    pub u: Vec<Vec<f32>>,
    pub v: Vec<Vec<f32>>,
}

impl Flow {
    /// Bilinear in space; land corners are left out and the rest re-weighted (so water next to
    /// the coast keeps moving along it); all four on land is still water (0). None outside.
    fn at_index(&self, ti: usize, lon: f64, lat: f64) -> Option<(f64, f64)> {
        let x = (lon - self.lon0) / self.dlon;
        let y = (lat - self.lat0) / self.dlat;
        if !(x >= 0.0 && y >= 0.0 && x <= (self.ni - 1) as f64 && y <= (self.nj - 1) as f64) {
            return None;
        }
        let i = (x.floor() as usize).min(self.ni - 2);
        let j = (y.floor() as usize).min(self.nj - 2);
        let (fx, fy) = (x - i as f64, y - j as f64);
        let (u, v) = (&self.u[ti], &self.v[ti]);
        let mut su = 0.0;
        let mut sv = 0.0;
        let mut sw = 0.0;
        for (di, dj, w) in [(0, 0, (1.0 - fx) * (1.0 - fy)), (1, 0, fx * (1.0 - fy)), (0, 1, (1.0 - fx) * fy), (1, 1, fx * fy)] {
            let k = (j + dj) * self.ni + i + di;
            let (a, b) = (u[k], v[k]);
            if a.is_finite() && b.is_finite() && w > 0.0 {
                su += a as f64 * w;
                sv += b as f64 * w;
                sw += w;
            }
        }
        if sw <= 1e-9 {
            return Some((0.0, 0.0));
        }
        Some((su / sw, sv / sw))
    }

    /// The current (m/s) at a place and time, linear in time between the grids; before the first
    /// or after the last, that one.
    pub fn at(&self, t: f64, lon: f64, lat: f64) -> Option<(f64, f64)> {
        let n = self.times.len();
        if n == 0 {
            return None;
        }
        if n == 1 || t <= self.times[0] as f64 {
            return self.at_index(0, lon, lat);
        }
        if t >= self.times[n - 1] as f64 {
            return self.at_index(n - 1, lon, lat);
        }
        let k = self.times.partition_point(|&x| (x as f64) <= t).clamp(1, n - 1);
        let (t0, t1) = (self.times[k - 1] as f64, self.times[k] as f64);
        let w = ((t - t0) / (t1 - t0)).clamp(0.0, 1.0);
        let (a, b) = (self.at_index(k - 1, lon, lat)?, self.at_index(k, lon, lat)?);
        Some((a.0 + (b.0 - a.0) * w, a.1 + (b.1 - a.1) * w))
    }

    /// Water at (lon, lat) on land: all four corners of its cell dry at the first time.
    fn dry(&self, lon: f64, lat: f64) -> bool {
        let x = (lon - self.lon0) / self.dlon;
        let y = (lat - self.lat0) / self.dlat;
        if !(x >= 0.0 && y >= 0.0 && x <= (self.ni - 1) as f64 && y <= (self.nj - 1) as f64) {
            return true;
        }
        let i = (x.floor() as usize).min(self.ni - 2);
        let j = (y.floor() as usize).min(self.nj - 2);
        let u = &self.u[0];
        [(0, 0), (1, 0), (0, 1), (1, 1)].iter().all(|(di, dj)| !u[(j + dj) * self.ni + i + di].is_finite())
    }
}

/// d(lon, lat)/dt in degrees per second for a current (m/s) at a latitude.
fn rate(u: f64, v: f64, lat: f64) -> (f64, f64) {
    let c = lat.to_radians().cos().max(0.05);
    ((u / (R * c)).to_degrees(), (v / R).to_degrees())
}

/// Follow water from (lon, lat) at time `t0` for `span` seconds (negative: back in time), in steps
/// of about `step` seconds (RK4). None if it leaves the currents' grid.
pub fn advect(flow: &Flow, lon: f64, lat: f64, t0: f64, span: f64, step: f64) -> Option<(f64, f64)> {
    let n = (span.abs() / step.max(60.0)).ceil().max(1.0) as usize;
    let h = span / n as f64;
    let (mut x, mut y, mut t) = (lon, lat, t0);
    let f = |t: f64, x: f64, y: f64| -> Option<(f64, f64)> {
        let (u, v) = flow.at(t, x, y)?;
        Some(rate(u, v, y))
    };
    for _ in 0..n {
        let k1 = f(t, x, y)?;
        let k2 = f(t + h / 2.0, x + h / 2.0 * k1.0, y + h / 2.0 * k1.1)?;
        let k3 = f(t + h / 2.0, x + h / 2.0 * k2.0, y + h / 2.0 * k2.1)?;
        let k4 = f(t + h, x + h * k3.0, y + h * k3.1)?;
        x += h / 6.0 * (k1.0 + 2.0 * k2.0 + 2.0 * k3.0 + k4.0);
        y += h / 6.0 * (k1.1 + 2.0 * k2.1 + 2.0 * k3.1 + k4.1);
        t += h;
    }
    Some((x, y))
}

/// The output grid: `ni` × `nj` points from (lon0, lat0), rows south to north.
#[derive(Debug, Clone, Copy)]
pub struct Out {
    pub lon0: f64,
    pub lat0: f64,
    pub dlon: f64,
    pub dlat: f64,
    pub ni: usize,
    pub nj: usize,
}

/// Backward FTLE (per day) on `out` at time `t0`, following the water back `days` days. NaN on
/// land, and where the water (or a neighbour's) left the currents' grid in that time.
pub fn ftle(flow: &Flow, out: &Out, t0: i64, days: f64) -> Vec<f32> {
    let span = -days * 86_400.0;
    let step = 6.0 * 3600.0;
    let (ni, nj) = (out.ni, out.nj);
    // where each point's water was `days` ago (in parallel, by rows)
    let mut ends: Vec<Option<(f64, f64)>> = vec![None; ni * nj];
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).min(8);
    let rows_per = nj.div_ceil(threads).max(1);
    std::thread::scope(|s| {
        for (c, chunk) in ends.chunks_mut(rows_per * ni).enumerate() {
            s.spawn(move || {
                for (k, e) in chunk.iter_mut().enumerate() {
                    let j = c * rows_per + k / ni;
                    let i = k % ni;
                    let (lon, lat) = (out.lon0 + i as f64 * out.dlon, out.lat0 + j as f64 * out.dlat);
                    if flow.dry(lon, lat) {
                        continue;
                    }
                    *e = advect(flow, lon, lat, t0 as f64, span, step);
                }
            });
        }
    });
    let mut res = vec![f32::NAN; ni * nj];
    let m_per_deg = (R * std::f64::consts::PI) / 180.0;
    for j in 0..nj {
        let lat = out.lat0 + j as f64 * out.dlat;
        let cx = lat.to_radians().cos().max(0.05);
        // the starting separations, m
        for i in 0..ni {
            let (il, ir) = (i.saturating_sub(1), (i + 1).min(ni - 1));
            let (jd, ju) = (j.saturating_sub(1), (j + 1).min(nj - 1));
            if ir == il || ju == jd || ends[j * ni + i].is_none() {
                continue;
            }
            let (Some(a), Some(b), Some(c), Some(d)) = (ends[j * ni + il], ends[j * ni + ir], ends[jd * ni + i], ends[ju * ni + i]) else {
                continue;
            };
            let dx0 = (ir - il) as f64 * out.dlon * m_per_deg * cx;
            let dy0 = (ju - jd) as f64 * out.dlat * m_per_deg;
            // the end positions' differences in metres, at the start latitude's scale
            let ex = |p: (f64, f64), q: (f64, f64)| ((p.0 - q.0) * m_per_deg * ((p.1 + q.1) / 2.0).to_radians().cos().max(0.05), (p.1 - q.1) * m_per_deg);
            let (xx, yx) = ex(b, a);
            let (xy, yy) = ex(d, c);
            // F = d(end)/d(start); C = Fᵀ F
            let (f11, f12, f21, f22) = (xx / dx0, xy / dy0, yx / dx0, yy / dy0);
            let c11 = f11 * f11 + f21 * f21;
            let c12 = f11 * f12 + f21 * f22;
            let c22 = f12 * f12 + f22 * f22;
            let tr = c11 + c22;
            let det = c11 * c22 - c12 * c12;
            let lmax = (tr / 2.0 + ((tr * tr / 4.0 - det).max(0.0)).sqrt()).max(1e-12);
            res[j * ni + i] = (lmax.ln() / (2.0 * days)).max(0.0) as f32;
        }
    }
    res
}

/// Days the water is followed back: long enough for the eddies' stirring to draw fine lines,
/// short enough that the model's currents still hold (AVISO's products are of this order).
pub const DAYS_BACK: f64 = 5.0;

/// Days before the analysis worked out too, so the app can show which lines have held (the
/// analysis day and these make a four-day window).
pub const PAST_DAYS: i64 = 3;

/// The days followed back that a request asks for: a parameter `fronts_days:N` (2 to 15; the app
/// offers 3, 5 and 10), else [`DAYS_BACK`]. Short for fast water, long for slow open ocean.
pub fn days_of(params: &[String]) -> f64 {
    params
        .iter()
        .find_map(|p| p.strip_prefix("fronts_days:"))
        .and_then(|n| n.trim().parse::<f64>().ok())
        .filter(|n| n.is_finite())
        .map(|n| n.round().clamp(2.0, 15.0))
        .unwrap_or(DAYS_BACK)
}

/// The data server works the lines out in fixed blocks of this many degrees (on a grid half the
/// model's spacing, from 180°W and 80°S), keeps each block and day, and cuts requests from them:
/// a block is worked out once a day however many customers fish in it.
pub const BLOCK_DEG: f64 = 10.0;

/// A block's values as bytes (u16, 1/10 000 per day; missing as 65 535) and back.
pub fn encode_block(v: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(v.len() * 2);
    for &x in v {
        let q: u16 = if x.is_finite() { (x.max(0.0) as f64 * 10_000.0).round().min(65_534.0) as u16 } else { u16::MAX };
        out.extend_from_slice(&q.to_le_bytes());
    }
    out
}

pub fn decode_block(b: &[u8], n: usize) -> Option<Vec<f32>> {
    if b.len() != n * 2 {
        return None;
    }
    Some(
        b.chunks_exact(2)
            .map(|c| {
                let q = u16::from_le_bytes([c[0], c[1]]);
                if q == u16::MAX {
                    f32::NAN
                } else {
                    q as f32 / 10_000.0
                }
            })
            .collect(),
    )
}

/// How far beyond the area the currents are needed (degrees of latitude): water moving at 1 m/s
/// covers about 4° in five days, but little of it does; lines near the edge thin out.
pub const PAD_DEG: f64 = 2.0;

#[cfg(test)]
mod tests {
    use super::*;

    fn uniform(u: f32, v: f32) -> Flow {
        let (ni, nj) = (41, 41);
        Flow { lon0: 170.0, lat0: -42.0, dlon: 0.1, dlat: 0.1, ni, nj, times: vec![0, 86_400 * 10], u: vec![vec![u; ni * nj]; 2], v: vec![vec![v; ni * nj]; 2] }
    }

    #[test]
    fn uniform_current_moves_water_and_has_no_fronts() {
        // 0.1 m/s north for one day back: about 8.64 km south, 0.0777°
        let f = uniform(0.0, 0.1);
        let (x, y) = advect(&f, 172.0, -40.0, 86_400.0, -86_400.0, 3600.0).unwrap();
        assert!((x - 172.0).abs() < 1e-9);
        assert!((y - (-40.0 - 8640.0 / R * 180.0 / std::f64::consts::PI)).abs() < 1e-6, "{y}");
        let out = Out { lon0: 171.0, lat0: -41.0, dlon: 0.05, dlat: 0.05, ni: 20, nj: 20 };
        let v = ftle(&f, &out, 5 * 86_400, 2.0);
        let inner: Vec<f32> = v.iter().copied().filter(|x| x.is_finite()).collect();
        assert!(!inner.is_empty());
        assert!(inner.iter().all(|x| *x < 1e-3), "{:?}", &inner[..5]);
    }

    #[test]
    fn strain_draws_a_line_on_its_axis() {
        // a saddle: u = a·x, v = -a·y about (172, -40). Back in time the water spreads along y,
        // so the backward FTLE is about a (per s) everywhere: the stretching rate.
        let (ni, nj) = (81, 81);
        let (lon0, lat0, d) = (170.0, -42.0, 0.05);
        let a = 2.0e-6; // per second
        let mut u = vec![0f32; ni * nj];
        let mut v = vec![0f32; ni * nj];
        let c = (-40f64).to_radians().cos();
        for j in 0..nj {
            for i in 0..ni {
                let x = (lon0 + i as f64 * d - 172.0).to_radians() * R * c;
                let y = (lat0 + j as f64 * d + 40.0).to_radians() * R;
                u[j * ni + i] = (a * x) as f32;
                v[j * ni + i] = (-a * y) as f32;
            }
        }
        let f = Flow { lon0, lat0, dlon: d, dlat: d, ni, nj, times: vec![0, 86_400 * 10], u: vec![u.clone(), u], v: vec![v.clone(), v] };
        let out = Out { lon0: 171.8, lat0: -40.2, dlon: 0.02, dlat: 0.02, ni: 21, nj: 21 };
        let r = ftle(&f, &out, 3 * 86_400, 1.0);
        let mid = r[10 * 21 + 10];
        let want = (a * 86_400.0) as f32; // per day
        assert!((mid - want).abs() < 0.03 * want, "{mid} vs {want}");
    }

    #[test]
    fn days_asked_and_blocks_as_bytes() {
        let p = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(days_of(&p(&["fronts"])), DAYS_BACK);
        assert_eq!(days_of(&p(&["fronts", "fronts_days:3"])), 3.0);
        assert_eq!(days_of(&p(&["fronts_days:40"])), 15.0);
        assert_eq!(days_of(&p(&["fronts_days:x"])), DAYS_BACK);
        let v = vec![0.0, 0.1234, f32::NAN, 2.5];
        let back = decode_block(&encode_block(&v), 4).unwrap();
        assert_eq!(back[0], 0.0);
        assert!((back[1] - 0.1234).abs() < 1e-4);
        assert!(back[2].is_nan());
        assert!((back[3] - 2.5).abs() < 1e-4);
        assert!(decode_block(&[0, 0, 0], 2).is_none());
    }

    #[test]
    fn land_is_blank_and_leaving_the_grid_is_blank() {
        let mut f = uniform(0.0, 0.5);
        for k in 0..f.u[0].len() {
            if k % f.ni < 5 {
                f.u[0][k] = f32::NAN;
                f.v[0][k] = f32::NAN;
                f.u[1][k] = f32::NAN;
                f.v[1][k] = f32::NAN;
            }
        }
        let out = Out { lon0: 170.0, lat0: -42.0, dlon: 0.1, dlat: 0.1, ni: 41, nj: 41 };
        let r = ftle(&f, &out, 86_400, 1.0);
        // on land (the first columns)
        assert!(r[20 * 41 + 1].is_nan());
        // the southern rows' water came from beyond the grid (0.5 m/s north for a day is ~0.39°)
        assert!(r[2 * 41 + 20].is_nan());
        assert!(r[30 * 41 + 20].is_finite());
    }
}

#[cfg(test)]
mod bench {
    use super::*;

    /// A New Zealand-sized request: run with `cargo test --release -p gribdl fronts_speed -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn fronts_speed() {
        let (ni, nj, nt) = (170, 150, 16);
        let mk = |p: f64| -> Vec<Vec<f32>> {
            (0..nt)
                .map(|t| (0..ni * nj).map(|k| (0.3 * ((k % ni) as f64 * 0.21 + t as f64 * 0.3 + p).sin() * ((k / ni) as f64 * 0.17).cos()) as f32).collect())
                .collect()
        };
        let f = Flow {
            lon0: 165.0,
            lat0: -48.0,
            dlon: 1.0 / 12.0,
            dlat: 1.0 / 12.0,
            ni,
            nj,
            times: (0..nt as i64).map(|d| d * 86_400).collect(),
            u: mk(0.0),
            v: mk(1.3),
        };
        let out = Out { lon0: 167.0, lat0: -46.0, dlon: 0.024, dlat: 0.024, ni: 420, nj: 420 };
        let t0 = std::time::Instant::now();
        let r = ftle(&f, &out, 12 * 86_400, DAYS_BACK);
        println!("{} points in {:?}, {} finite", r.len(), t0.elapsed(), r.iter().filter(|x| x.is_finite()).count());
    }
}
