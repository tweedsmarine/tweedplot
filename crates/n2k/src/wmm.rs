//! The World Magnetic Model 2025 (NOAA/NCEI and BGS, public domain; epoch 2025.0, valid to
//! 2030.0), the same model and coefficients as the page's `wmm.js`: magnetic variation anywhere,
//! so a device's variation from an out-of-date model (an instrument with WMM2005 built in) can be
//! replaced by a current one.

const EPOCH: f64 = 2025.0;
const N: usize = 12;
const LEN: usize = (N + 1) * (N + 2) / 2;

/// n, m, g, h (nT), g dot, h dot (nT a year), as published.
#[rustfmt::skip]
const COF: &[(usize, usize, f64, f64, f64, f64)] = &[
    (1, 0, -29351.8, 0.0, 12.0, 0.0),
    (1, 1, -1410.8, 4545.4, 9.7, -21.5),
    (2, 0, -2556.6, 0.0, -11.6, 0.0),
    (2, 1, 2951.1, -3133.6, -5.2, -27.7),
    (2, 2, 1649.3, -815.1, -8.0, -12.1),
    (3, 0, 1361.0, 0.0, -1.3, 0.0),
    (3, 1, -2404.1, -56.6, -4.2, 4.0),
    (3, 2, 1243.8, 237.5, 0.4, -0.3),
    (3, 3, 453.6, -549.5, -15.6, -4.1),
    (4, 0, 895.0, 0.0, -1.6, 0.0),
    (4, 1, 799.5, 278.6, -2.4, -1.1),
    (4, 2, 55.7, -133.9, -6.0, 4.1),
    (4, 3, -281.1, 212.0, 5.6, 1.6),
    (4, 4, 12.1, -375.6, -7.0, -4.4),
    (5, 0, -233.2, 0.0, 0.6, 0.0),
    (5, 1, 368.9, 45.4, 1.4, -0.5),
    (5, 2, 187.2, 220.2, 0.0, 2.2),
    (5, 3, -138.7, -122.9, 0.6, 0.4),
    (5, 4, -142.0, 43.0, 2.2, 1.7),
    (5, 5, 20.9, 106.1, 0.9, 1.9),
    (6, 0, 64.4, 0.0, -0.2, 0.0),
    (6, 1, 63.8, -18.4, -0.4, 0.3),
    (6, 2, 76.9, 16.8, 0.9, -1.6),
    (6, 3, -115.7, 48.8, 1.2, -0.4),
    (6, 4, -40.9, -59.8, -0.9, 0.9),
    (6, 5, 14.9, 10.9, 0.3, 0.7),
    (6, 6, -60.7, 72.7, 0.9, 0.9),
    (7, 0, 79.5, 0.0, -0.0, 0.0),
    (7, 1, -77.0, -48.9, -0.1, 0.6),
    (7, 2, -8.8, -14.4, -0.1, 0.5),
    (7, 3, 59.3, -1.0, 0.5, -0.8),
    (7, 4, 15.8, 23.4, -0.1, 0.0),
    (7, 5, 2.5, -7.4, -0.8, -1.0),
    (7, 6, -11.1, -25.1, -0.8, 0.6),
    (7, 7, 14.2, -2.3, 0.8, -0.2),
    (8, 0, 23.2, 0.0, -0.1, 0.0),
    (8, 1, 10.8, 7.1, 0.2, -0.2),
    (8, 2, -17.5, -12.6, 0.0, 0.5),
    (8, 3, 2.0, 11.4, 0.5, -0.4),
    (8, 4, -21.7, -9.7, -0.1, 0.4),
    (8, 5, 16.9, 12.7, 0.3, -0.5),
    (8, 6, 15.0, 0.7, 0.2, -0.6),
    (8, 7, -16.8, -5.2, -0.0, 0.3),
    (8, 8, 0.9, 3.9, 0.2, 0.2),
    (9, 0, 4.6, 0.0, -0.0, 0.0),
    (9, 1, 7.8, -24.8, -0.1, -0.3),
    (9, 2, 3.0, 12.2, 0.1, 0.3),
    (9, 3, -0.2, 8.3, 0.3, -0.3),
    (9, 4, -2.5, -3.3, -0.3, 0.3),
    (9, 5, -13.1, -5.2, 0.0, 0.2),
    (9, 6, 2.4, 7.2, 0.3, -0.1),
    (9, 7, 8.6, -0.6, -0.1, -0.2),
    (9, 8, -8.7, 0.8, 0.1, 0.4),
    (9, 9, -12.9, 10.0, -0.1, 0.1),
    (10, 0, -1.3, 0.0, 0.1, 0.0),
    (10, 1, -6.4, 3.3, 0.0, 0.0),
    (10, 2, 0.2, 0.0, 0.1, -0.0),
    (10, 3, 2.0, 2.4, 0.1, -0.2),
    (10, 4, -1.0, 5.3, -0.0, 0.1),
    (10, 5, -0.6, -9.1, -0.3, -0.1),
    (10, 6, -0.9, 0.4, 0.0, 0.1),
    (10, 7, 1.5, -4.2, -0.1, 0.0),
    (10, 8, 0.9, -3.8, -0.1, -0.1),
    (10, 9, -2.7, 0.9, -0.0, 0.2),
    (10, 10, -3.9, -9.1, -0.0, -0.0),
    (11, 0, 2.9, 0.0, 0.0, 0.0),
    (11, 1, -1.5, 0.0, -0.0, -0.0),
    (11, 2, -2.5, 2.9, 0.0, 0.1),
    (11, 3, 2.4, -0.6, 0.0, -0.0),
    (11, 4, -0.6, 0.2, 0.0, 0.1),
    (11, 5, -0.1, 0.5, -0.1, -0.0),
    (11, 6, -0.6, -0.3, 0.0, -0.0),
    (11, 7, -0.1, -1.2, -0.0, 0.1),
    (11, 8, 1.1, -1.7, -0.1, -0.0),
    (11, 9, -1.0, -2.9, -0.1, 0.0),
    (11, 10, -0.2, -1.8, -0.1, 0.0),
    (11, 11, 2.6, -2.3, -0.1, 0.0),
    (12, 0, -2.0, 0.0, 0.0, 0.0),
    (12, 1, -0.2, -1.3, 0.0, -0.0),
    (12, 2, 0.3, 0.7, -0.0, 0.0),
    (12, 3, 1.2, 1.0, -0.0, -0.1),
    (12, 4, -1.3, -1.4, -0.0, 0.1),
    (12, 5, 0.6, -0.0, -0.0, -0.0),
    (12, 6, 0.6, 0.6, 0.1, -0.0),
    (12, 7, 0.5, -0.1, -0.0, -0.0),
    (12, 8, -0.1, 0.8, 0.0, 0.0),
    (12, 9, -0.4, 0.1, 0.0, -0.0),
    (12, 10, -0.2, -1.0, -0.1, -0.0),
    (12, 11, -1.3, 0.1, -0.0, 0.0),
    (12, 12, -0.7, 0.2, -0.1, -0.1),
];

const fn idx(n: usize, m: usize) -> usize {
    n * (n + 1) / 2 + m
}

struct Coefficients {
    g: [f64; LEN],
    h: [f64; LEN],
    gd: [f64; LEN],
    hd: [f64; LEN],
    schmidt: [f64; LEN],
}

fn coefficients() -> &'static Coefficients {
    static C: std::sync::OnceLock<Coefficients> = std::sync::OnceLock::new();
    C.get_or_init(|| {
        let mut c = Coefficients { g: [0.0; LEN], h: [0.0; LEN], gd: [0.0; LEN], hd: [0.0; LEN], schmidt: [0.0; LEN] };
        for &(n, m, g, h, gd, hd) in COF {
            let i = idx(n, m);
            c.g[i] = g;
            c.h[i] = h;
            c.gd[i] = gd;
            c.hd[i] = hd;
        }
        // Schmidt semi-normalisation
        c.schmidt[0] = 1.0;
        for n in 1..=N {
            let i = idx(n, 0);
            c.schmidt[i] = c.schmidt[idx(n - 1, 0)] * (2 * n - 1) as f64 / n as f64;
            for m in 1..=n {
                let k = if m == 1 { 2.0 } else { 1.0 };
                c.schmidt[i + m] = c.schmidt[i + m - 1] * (((n - m + 1) as f64 * k) / (n + m) as f64).sqrt();
            }
        }
        c
    })
}

/// Field components (nT) north, east, down at a geodetic position, height (km) and decimal year.
fn field(lat_deg: f64, lon_deg: f64, height_km: f64, year: f64) -> (f64, f64, f64) {
    const A: f64 = 6378.137;
    const F: f64 = 1.0 / 298.257_223_563;
    const E2: f64 = F * (2.0 - F);
    const RE: f64 = 6371.2;
    let c = coefficients();
    let lat = lat_deg.clamp(-89.9999, 89.9999).to_radians();
    let lon = lon_deg.to_radians();
    let dt = year - EPOCH;
    let sl = lat.sin();
    let nu = A / (1.0 - E2 * sl * sl).sqrt();
    let p = (nu + height_km) * lat.cos();
    let z = (nu * (1.0 - E2) + height_km) * sl;
    let r = p.hypot(z);
    let lc = (z / r).asin();
    let (sc, cc) = (lc.sin(), lc.cos());
    let mut pp = [0.0f64; LEN];
    let mut dp = [0.0f64; LEN];
    pp[0] = 1.0;
    for n in 1..=N {
        for m in 0..=n {
            let i = idx(n, m);
            if n == m {
                let j = idx(n - 1, m - 1);
                pp[i] = cc * pp[j];
                dp[i] = cc * dp[j] + sc * pp[j];
            } else if n == 1 && m == 0 {
                pp[i] = sc * pp[0];
                dp[i] = sc * dp[0] - cc * pp[0];
            } else {
                let k = if m + 2 > n { 0.0 } else { (((n - 1) * (n - 1)) as f64 - (m * m) as f64) / (((2 * n - 1) * (2 * n - 3)) as f64) };
                let a = idx(n - 1, m);
                if n >= m + 2 {
                    let b = idx(n - 2, m);
                    pp[i] = sc * pp[a] - k * pp[b];
                    dp[i] = sc * dp[a] - cc * pp[a] - k * dp[b];
                } else {
                    pp[i] = sc * pp[a];
                    dp[i] = sc * dp[a] - cc * pp[a];
                }
            }
        }
    }
    for i in 0..LEN {
        pp[i] *= c.schmidt[i];
        dp[i] *= c.schmidt[i];
    }
    let (mut bx, mut by, mut bz) = (0.0, 0.0, 0.0);
    for n in 1..=N {
        let rr = (RE / r).powi(n as i32 + 2);
        for m in 0..=n {
            let i = idx(n, m);
            let gv = c.g[i] + dt * c.gd[i];
            let hv = c.h[i] + dt * c.hd[i];
            let (s, co) = ((m as f64) * lon).sin_cos();
            bz -= rr * (n + 1) as f64 * (gv * co + hv * s) * pp[i];
            by += rr * m as f64 * (gv * s - hv * co) * pp[i];
            bx += rr * (gv * co + hv * s) * dp[i];
        }
    }
    by /= cc;
    let psi = lc - lat;
    (bx * psi.cos() - bz * psi.sin(), by, bx * psi.sin() + bz * psi.cos())
}

/// Magnetic variation (degrees, east positive) at a position and decimal year.
pub fn variation(lat: f64, lon: f64, year: f64) -> Option<f64> {
    if !lat.is_finite() || !lon.is_finite() || !year.is_finite() {
        return None;
    }
    let (x, y, _) = field(lat, lon, 0.0, year);
    Some(y.atan2(x).to_degrees())
}

/// The decimal year of a moment, in seconds since 1970 (UTC).
pub fn decimal_year(unix_seconds: f64) -> f64 {
    // close enough for a field that changes a tenth of a degree a year
    1970.0 + unix_seconds / (365.2425 * 86_400.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nelson_matches_the_page_model() {
        // wmm.js gives 23.065° E at Nelson on 1 Dec 2026
        let v = variation(-41.2637, 173.2801, 2026.915).unwrap();
        assert!((v - 23.065).abs() < 0.01, "{v}");
    }

    #[test]
    fn decimal_year_of_a_date() {
        // 2026-12-01T00:00Z
        assert!((decimal_year(1_796_083_200.0) - 2026.915).abs() < 0.002);
    }
}
