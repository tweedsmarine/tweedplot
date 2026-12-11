//! Big geometries cut to the area a tile asked for, before they cross the pipe.
//!
//! A chart tile asks for its tables' rows in an area, and the rows come with their whole
//! geometry: a sea area or a depth area of thousands of points, most of it far outside the
//! tile, was sent whole for every tile it touches (2–9 MB a tile). [`clip_gpkg`] cuts such a
//! geometry to a rectangle in the plugin, as the app's own `clip_big` would have done on
//! arrival: lines to the pieces inside, areas with Sutherland–Hodgman, points to those inside.
//! Geometries of up to `min_points` points, and those wholly inside, are left as they are.

/// A GeoPackage geometry blob (GP header + WKB) with more than `min_points` points that reaches
/// outside `r` ([w, s, e, n]), cut to `r` and written again (2D, little-endian, no envelope).
/// None: leave it as it is (small, inside, or not a geometry this reads).
pub fn clip_gpkg(blob: &[u8], r: [f64; 4], min_points: usize) -> Option<Vec<u8>> {
    if blob.len() < 8 || &blob[0..2] != b"GP" {
        return None;
    }
    let flags = blob[3];
    if flags & 0x10 != 0 {
        return None; // empty
    }
    let env = match (flags >> 1) & 0x07 {
        0 => 0,
        1 => 32,
        2 | 3 => 48,
        4 => 64,
        _ => return None,
    };
    let srs: [u8; 4] = blob[4..8].try_into().ok()?;
    let srs = if flags & 1 == 1 { i32::from_le_bytes(srs) } else { i32::from_be_bytes(srs) };
    let mut w = Wkb { b: blob.get(8 + env..)?, p: 0, le: true };
    let mut g = Parts::default();
    w.geometry(&mut g)?;
    let n = g.points.len() + g.lines.iter().map(Vec::len).sum::<usize>() + g.polys.iter().flatten().map(Vec::len).sum::<usize>();
    if n <= min_points {
        return None;
    }
    let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for p in g.points.iter().chain(g.lines.iter().flatten()).chain(g.polys.iter().flatten().flatten()) {
        b = [b[0].min(p[0]), b[1].min(p[1]), b[2].max(p[0]), b[3].max(p[1])];
    }
    if b[0] >= r[0] && b[2] <= r[2] && b[1] >= r[1] && b[3] <= r[3] {
        return None;
    }
    let rect = Rect { x0: r[0], y0: r[1], x1: r[2], y1: r[3] };
    let out = Parts {
        points: g.points.into_iter().filter(|p| p[0] >= r[0] && p[0] <= r[2] && p[1] >= r[1] && p[1] <= r[3]).collect(),
        lines: g.lines.iter().flat_map(|l| clip_line(l, rect)).filter(|l| l.len() >= 2).collect(),
        polys: g
            .polys
            .iter()
            .filter_map(|rings| {
                let outer = clip_ring(rings.first()?, rect);
                (outer.len() >= 3).then(|| std::iter::once(outer).chain(rings[1..].iter().map(|h| clip_ring(h, rect)).filter(|h| h.len() >= 3)).collect())
            })
            .collect(),
    };
    Some(write(srs, &out))
}

type P = [f64; 2];

#[derive(Default)]
struct Parts {
    points: Vec<P>,
    lines: Vec<Vec<P>>,
    polys: Vec<Vec<Vec<P>>>,
}

struct Wkb<'a> {
    b: &'a [u8],
    p: usize,
    le: bool,
}

impl Wkb<'_> {
    fn u8(&mut self) -> Option<u8> {
        let v = *self.b.get(self.p)?;
        self.p += 1;
        Some(v)
    }
    fn u32(&mut self) -> Option<u32> {
        let s: [u8; 4] = self.b.get(self.p..self.p + 4)?.try_into().ok()?;
        self.p += 4;
        Some(if self.le { u32::from_le_bytes(s) } else { u32::from_be_bytes(s) })
    }
    fn f64(&mut self) -> Option<f64> {
        let s: [u8; 8] = self.b.get(self.p..self.p + 8)?.try_into().ok()?;
        self.p += 8;
        Some(if self.le { f64::from_le_bytes(s) } else { f64::from_be_bytes(s) })
    }
    fn pt(&mut self, dims: usize) -> Option<P> {
        let x = self.f64()?;
        let y = self.f64()?;
        for _ in 2..dims {
            self.f64()?;
        }
        Some([x, y])
    }
    fn seq(&mut self, dims: usize) -> Option<Vec<P>> {
        let n = self.u32()? as usize;
        (0..n).map(|_| self.pt(dims)).collect()
    }
    fn geometry(&mut self, out: &mut Parts) -> Option<()> {
        self.le = self.u8()? == 1;
        let raw = self.u32()?;
        // ISO WKB (1000s for Z/M) and EWKB (high flag bits)
        let (ewkb_z, ewkb_m) = (raw & 0x8000_0000 != 0, raw & 0x4000_0000 != 0);
        let code = raw & 0x0FFF_FFFF;
        let (base, iso) = (code % 1000, code / 1000);
        let dims = match iso {
            1 | 2 => 3,
            3 => 4,
            _ => 2 + ewkb_z as usize + ewkb_m as usize,
        };
        match base {
            1 => out.points.push(self.pt(dims)?),
            2 => out.lines.push(self.seq(dims)?),
            3 => {
                let n = self.u32()? as usize;
                let rings = (0..n).map(|_| self.seq(dims)).collect::<Option<Vec<_>>>()?;
                out.polys.push(rings);
            }
            4..=7 => {
                for _ in 0..self.u32()? {
                    self.geometry(out)?;
                }
            }
            _ => return None,
        }
        Some(())
    }
}

/// GP header (little-endian, no envelope; empty flag when nothing is left) and the WKB: one
/// geometry of the kind there is, or a collection of the kinds there are.
fn write(srs: i32, g: &Parts) -> Vec<u8> {
    let kinds = (!g.points.is_empty()) as usize + (!g.lines.is_empty()) as usize + (!g.polys.is_empty()) as usize;
    let mut b =
        Vec::with_capacity(16 + 16 * (g.points.len() + g.lines.iter().map(Vec::len).sum::<usize>() + g.polys.iter().flatten().map(Vec::len).sum::<usize>()));
    b.extend_from_slice(b"GP");
    b.push(0);
    b.push(if kinds == 0 { 0x11 } else { 0x01 });
    b.extend_from_slice(&srs.to_le_bytes());
    let u32 = |b: &mut Vec<u8>, v: usize| b.extend_from_slice(&(v as u32).to_le_bytes());
    let pt = |b: &mut Vec<u8>, p: &P| {
        b.extend_from_slice(&p[0].to_le_bytes());
        b.extend_from_slice(&p[1].to_le_bytes());
    };
    let head = |b: &mut Vec<u8>, code: usize| {
        b.push(1);
        u32(b, code);
    };
    let multipoint = |b: &mut Vec<u8>| {
        head(b, 4);
        u32(b, g.points.len());
        for p in &g.points {
            head(b, 1);
            pt(b, p);
        }
    };
    let multiline = |b: &mut Vec<u8>| {
        head(b, 5);
        u32(b, g.lines.len());
        for l in &g.lines {
            head(b, 2);
            u32(b, l.len());
            l.iter().for_each(|p| pt(b, p));
        }
    };
    let multipoly = |b: &mut Vec<u8>| {
        head(b, 6);
        u32(b, g.polys.len());
        for rings in &g.polys {
            head(b, 3);
            u32(b, rings.len());
            for r in rings {
                u32(b, r.len());
                r.iter().for_each(|p| pt(b, p));
            }
        }
    };
    match kinds {
        0 => {
            head(&mut b, 6);
            u32(&mut b, 0);
        }
        1 if !g.points.is_empty() => multipoint(&mut b),
        1 if !g.lines.is_empty() => multiline(&mut b),
        1 => multipoly(&mut b),
        _ => {
            head(&mut b, 7);
            u32(&mut b, kinds);
            if !g.points.is_empty() {
                multipoint(&mut b);
            }
            if !g.lines.is_empty() {
                multiline(&mut b);
            }
            if !g.polys.is_empty() {
                multipoly(&mut b);
            }
        }
    }
    b
}

#[derive(Clone, Copy)]
struct Rect {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

/// Sutherland–Hodgman clip of a closed ring (as the app's `clip::clip_ring`).
fn clip_ring(ring: &[P], r: Rect) -> Vec<P> {
    let mut pts: Vec<P> = ring.to_vec();
    if pts.len() > 1 && pts.first() == pts.last() {
        pts.pop();
    }
    type Inside = fn(&P, &Rect) -> bool;
    type Cross = fn(&P, &P, &Rect) -> P;
    let edges: [(Inside, Cross); 4] = [
        (|p, r| p[0] >= r.x0, |a, b, r| ix(a, b, r.x0)),
        (|p, r| p[0] <= r.x1, |a, b, r| ix(a, b, r.x1)),
        (|p, r| p[1] >= r.y0, |a, b, r| iy(a, b, r.y0)),
        (|p, r| p[1] <= r.y1, |a, b, r| iy(a, b, r.y1)),
    ];
    for (inside, cross) in edges {
        if pts.is_empty() {
            break;
        }
        let input = std::mem::take(&mut pts);
        let mut prev = *input.last().unwrap();
        for cur in input {
            let (ci, pi) = (inside(&cur, &r), inside(&prev, &r));
            if ci {
                if !pi {
                    pts.push(cross(&prev, &cur, &r));
                }
                pts.push(cur);
            } else if pi {
                pts.push(cross(&prev, &cur, &r));
            }
            prev = cur;
        }
    }
    pts
}

fn ix(a: &P, b: &P, x: f64) -> P {
    let t = (x - a[0]) / (b[0] - a[0]);
    [x, a[1] + t * (b[1] - a[1])]
}

fn iy(a: &P, b: &P, y: f64) -> P {
    let t = (y - a[1]) / (b[1] - a[1]);
    [a[0] + t * (b[0] - a[0]), y]
}

/// The pieces of a polyline inside the rectangle (Liang–Barsky per segment, as the app's
/// `clip::clip_line`).
fn clip_line(line: &[P], r: Rect) -> Vec<Vec<P>> {
    let mut out: Vec<Vec<P>> = Vec::new();
    let mut cur: Vec<P> = Vec::new();
    for w in line.windows(2) {
        match clip_seg(w[0], w[1], r) {
            Some((a, b, a_moved, b_moved)) => {
                if cur.is_empty() || a_moved {
                    if cur.len() > 1 {
                        out.push(std::mem::take(&mut cur));
                    }
                    cur.clear();
                    cur.push(a);
                }
                cur.push(b);
                if b_moved {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => {
                if cur.len() > 1 {
                    out.push(std::mem::take(&mut cur));
                }
                cur.clear();
            }
        }
    }
    if cur.len() > 1 {
        out.push(cur);
    }
    out
}

fn clip_seg(a: P, b: P, r: Rect) -> Option<(P, P, bool, bool)> {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let (mut t0, mut t1) = (0.0f64, 1.0f64);
    for (p, q) in [(-dx, a[0] - r.x0), (dx, r.x1 - a[0]), (-dy, a[1] - r.y0), (dy, r.y1 - a[1])] {
        if p == 0.0 {
            if q < 0.0 {
                return None;
            }
        } else {
            let t = q / p;
            if p < 0.0 {
                if t > t1 {
                    return None;
                }
                t0 = t0.max(t);
            } else {
                if t < t0 {
                    return None;
                }
                t1 = t1.min(t);
            }
        }
    }
    Some(([a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy], t0 > 0.0, t1 < 1.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gp_polygon(ring: &[P]) -> Vec<u8> {
        let mut b = b"GP\x00\x01".to_vec();
        b.extend_from_slice(&4326i32.to_le_bytes());
        b.push(1);
        b.extend_from_slice(&3u32.to_le_bytes());
        b.extend_from_slice(&1u32.to_le_bytes());
        b.extend_from_slice(&(ring.len() as u32).to_le_bytes());
        for p in ring {
            b.extend_from_slice(&p[0].to_le_bytes());
            b.extend_from_slice(&p[1].to_le_bytes());
        }
        b
    }

    fn read(blob: &[u8]) -> Parts {
        let mut w = Wkb { b: &blob[8..], p: 0, le: true };
        let mut g = Parts::default();
        w.geometry(&mut g).unwrap();
        g
    }

    /// A circle of many points round (0, 0), radius 10.
    fn circle(n: usize) -> Vec<P> {
        (0..=n)
            .map(|i| {
                let a = i as f64 / n as f64 * std::f64::consts::TAU;
                [10.0 * a.cos(), 10.0 * a.sin()]
            })
            .collect()
    }

    #[test]
    fn small_or_inside_left_alone() {
        let c = gp_polygon(&circle(100));
        assert!(clip_gpkg(&c, [-1.0, -1.0, 1.0, 1.0], 400).is_none(), "small");
        let big = gp_polygon(&circle(1000));
        assert!(clip_gpkg(&big, [-20.0, -20.0, 20.0, 20.0], 400).is_none(), "inside");
        assert!(clip_gpkg(b"not a geometry", [0.0, 0.0, 1.0, 1.0], 0).is_none());
    }

    #[test]
    fn big_area_cut_to_the_rectangle() {
        let big = gp_polygon(&circle(2000));
        let cut = clip_gpkg(&big, [5.0, -2.0, 12.0, 2.0], 400).unwrap();
        assert!(cut.len() < big.len() / 10, "{} of {} bytes", cut.len(), big.len());
        let g = read(&cut);
        assert_eq!(g.polys.len(), 1);
        for p in &g.polys[0][0] {
            assert!(p[0] >= 5.0 - 1e-9 && p[0] <= 12.0 + 1e-9 && p[1].abs() <= 2.0 + 1e-9, "{p:?}");
        }
        // the same cut as the app's own (clip_ring of the ring)
        let ring = circle(2000);
        let want = clip_ring(&ring, Rect { x0: 5.0, y0: -2.0, x1: 12.0, y1: 2.0 });
        assert_eq!(g.polys[0][0], want);
    }

    #[test]
    fn nothing_left_is_an_empty_geometry() {
        let big = gp_polygon(&circle(2000));
        let cut = clip_gpkg(&big, [50.0, 50.0, 60.0, 60.0], 400).unwrap();
        assert_eq!(cut[3] & 0x10, 0x10);
    }

    #[test]
    fn lines_and_points_cut() {
        // a multi-line of one long line, and a multipoint
        let line: Vec<P> = (0..=1000).map(|i| [i as f64 / 10.0, 0.0]).collect();
        let mut b = b"GP\x00\x01".to_vec();
        b.extend_from_slice(&4326i32.to_le_bytes());
        b.push(1);
        b.extend_from_slice(&2u32.to_le_bytes());
        b.extend_from_slice(&(line.len() as u32).to_le_bytes());
        for p in &line {
            b.extend_from_slice(&p[0].to_le_bytes());
            b.extend_from_slice(&p[1].to_le_bytes());
        }
        let g = read(&clip_gpkg(&b, [10.0, -1.0, 20.0, 1.0], 400).unwrap());
        assert_eq!(g.lines.len(), 1);
        assert_eq!(g.lines[0].first(), Some(&[10.0, 0.0]));
        assert_eq!(g.lines[0].last(), Some(&[20.0, 0.0]));

        let mut m = b"GP\x00\x01".to_vec();
        m.extend_from_slice(&4326i32.to_le_bytes());
        m.push(1);
        m.extend_from_slice(&4u32.to_le_bytes());
        m.extend_from_slice(&(line.len() as u32).to_le_bytes());
        for p in &line {
            m.push(1);
            m.extend_from_slice(&1u32.to_le_bytes());
            m.extend_from_slice(&p[0].to_le_bytes());
            m.extend_from_slice(&p[1].to_le_bytes());
        }
        let g = read(&clip_gpkg(&m, [10.0, -1.0, 20.0, 1.0], 400).unwrap());
        assert_eq!(g.points.len(), 101);
    }
}
