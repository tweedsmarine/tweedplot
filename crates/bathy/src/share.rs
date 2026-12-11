//! Sharing own soundings: written into a library file (lossless: the finest-level cells with
//! their statistics, and the soundings the checks left out) or as an XYZ text file, all of them
//! or those in an area, and brought in from a library file again. A whole set written with
//! what it came from (`set`) can be unloaded (cleared) and loaded back later as it was.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::Write as _;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};

use crate::{cell_of, decode, encode, Cell, Dense, Error, Result, Store, LEFT_OUT, MAX_LEVEL, SEABED, TILE};

/// The table in a library file holding the soundings.
pub const TABLE: &str = "own_soundings";
const BATCH: usize = 256;

/// What a library file holds of own soundings.
#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct FileInfo {
    /// Cells with soundings.
    pub cells: i64,
    /// Cells of soundings the checks left out.
    pub left_out: i64,
}

fn has_table(c: &Connection) -> Result<bool> {
    Ok(c.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1", [TABLE], |_| Ok(())).optional()?.is_some())
}

/// What the library file at `path` holds of own soundings (None when none).
pub fn file_info(path: &Path) -> Result<Option<FileInfo>> {
    let c = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !has_table(&c)? {
        return Ok(None);
    }
    let sum = |kind: &str| c.query_row(&format!("SELECT coalesce(sum(n), 0) FROM {TABLE} WHERE kind = ?1"), [kind], |r| r.get::<_, i64>(0));
    let info = FileInfo { cells: sum("seabed")?, left_out: sum("left_out")? };
    Ok(if info.cells + info.left_out > 0 { Some(info) } else { None })
}

/// An area [west, south, east, north] as cells at the finest level: (x0, y0, x1, y1), inclusive.
fn area_cells(area: [f64; 4]) -> Result<(u32, u32, u32, u32)> {
    let [w, s, e, n] = area;
    if !(w < e && s < n) {
        return Err(Error::Format("the area must have a west below its east and a south below its north (not across 180°)".into()));
    }
    let (x0, y0) = cell_of(w, n.min(85.0), MAX_LEVEL).ok_or_else(|| Error::Format("the area is off the map".into()))?;
    let (x1, y1) = cell_of(e, s.max(-85.0), MAX_LEVEL).ok_or_else(|| Error::Format("the area is off the map".into()))?;
    Ok((x0, y0, x1, y1))
}

/// A stored tile cut to the cells in `cells` (see `area_cells`): the tile as it is when it is
/// all inside, None when none of it is, else only the cells inside (n, blob).
fn cut(ty: u32, tx: u32, n: i64, blob: Vec<u8>, cells: (u32, u32, u32, u32)) -> Result<Option<(i64, Vec<u8>)>> {
    let (x0, y0, x1, y1) = cells;
    let t = TILE as u32;
    let (cx0, cy0) = (tx * t, ty * t);
    let (cx1, cy1) = (cx0 + t - 1, cy0 + t - 1);
    if cx1 < x0 || cx0 > x1 || cy1 < y0 || cy0 > y1 {
        return Ok(None);
    }
    if cx0 >= x0 && cx1 <= x1 && cy0 >= y0 && cy1 <= y1 {
        return Ok(Some((n, blob)));
    }
    let mut d = Dense::new();
    decode(&blob, |x, y, c| {
        let (cx, cy) = (cx0 + x as u32, cy0 + y as u32);
        if (x0..=x1).contains(&cx) && (y0..=y1).contains(&cy) {
            d.0[y * TILE + x] = c;
        }
    })?;
    let (count, out) = encode(&d);
    Ok(if count == 0 { None } else { Some((count as i64, out)) })
}

/// The tile rows and columns an area's cells fall in, for the SQL (all of them without one).
fn tile_range(cells: Option<(u32, u32, u32, u32)>) -> (i64, i64, i64, i64) {
    match cells {
        Some((x0, y0, x1, y1)) => {
            let t = TILE as u32;
            ((y0 / t) as i64, (y1 / t) as i64, (x0 / t) as i64, (x1 / t) as i64)
        }
        None => (0, i64::MAX, 0, i64::MAX),
    }
}

impl Store {
    /// Tells this store apart from another (so soundings exported from it aren't merged
    /// back into it); made on first use, forgotten when the store is cleared.
    fn origin(&self) -> Result<String> {
        let db = self.db();
        if let Some(v) = db.query_row("SELECT v FROM meta WHERE k = 'origin'", [], |r| r.get::<_, String>(0)).optional()? {
            return Ok(v);
        }
        let h = || RandomState::new().build_hasher().finish();
        let v = format!("{:016x}{:016x}", h(), h());
        db.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('origin', ?1)", [&v])?;
        Ok(v)
    }

    /// Rows of a table at the finest level, as (ty, tx, n, blob), one connection of its own.
    fn rows(&self, table: &str) -> Result<(Connection, i64)> {
        let c = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let total: i64 = c.query_row(&format!("SELECT count(*) FROM {table} WHERE l = ?1"), [MAX_LEVEL], |r| r.get(0))?;
        Ok((c, total))
    }

    /// Write the soundings into the library file `dest` (as [`TABLE`]), the finest level
    /// only: the coarser ones are built again on import. Returns the cells written.
    pub fn export_into(&self, dest: &Path, progress: &mut dyn FnMut(&str, usize, usize), cancel: &AtomicBool) -> Result<i64> {
        self.export_area_into(dest, None, false, progress, cancel)
    }

    /// As [`Store::export_into`], only the soundings in `area` [west, south, east, north] when
    /// given; with `set`, also what they came from (the sources and the tracks added), so a
    /// whole set can be cleared and loaded back as it was ([`Store::import_from`]).
    pub fn export_area_into(
        &self,
        dest: &Path,
        area: Option<[f64; 4]>,
        set: bool,
        progress: &mut dyn FnMut(&str, usize, usize),
        cancel: &AtomicBool,
    ) -> Result<i64> {
        let cells_in = area.map(area_cells).transpose()?;
        let (ty0, ty1, tx0, tx1) = tile_range(cells_in);
        let origin = self.origin()?;
        let mut out = Connection::open(dest)?;
        out.execute_batch(&format!(
            "DROP TABLE IF EXISTS {TABLE};
             CREATE TABLE {TABLE} (kind TEXT NOT NULL, ty INTEGER NOT NULL, tx INTEGER NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (kind, ty, tx)) WITHOUT ROWID;"
        ))?;
        let tx = out.transaction()?;
        // a part isn't the set it came from: it may go back into it (it would count twice)
        if area.is_none() {
            tx.execute(&format!("INSERT INTO {TABLE} (kind, ty, tx, n, data) VALUES ('origin', 0, 0, 0, ?1)"), [origin.as_bytes()])?;
        }
        if set && area.is_none() {
            let seeded = self.seeded()?; // (before taking the store's connection: it takes it too)
            let db = self.db();
            let mut q = db.prepare("SELECT kind, name, bytes, added, soundings, rejected FROM sources ORDER BY id")?;
            let sources: Vec<serde_json::Value> = q
                .query_map([], |r| {
                    Ok(serde_json::json!({ "kind": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "bytes": r.get::<_, i64>(2)?,
                        "added": r.get::<_, i64>(3)?, "soundings": r.get::<_, i64>(4)?, "rejected": r.get::<_, i64>(5)? }))
                })?
                .collect::<std::result::Result<_, _>>()?;
            drop(q);
            drop(db);
            tx.execute(
                &format!("INSERT INTO {TABLE} (kind, ty, tx, n, data) VALUES ('sources', 0, 0, 0, ?1)"),
                [serde_json::to_vec(&sources).map_err(|e| Error::Format(e.to_string()))?],
            )?;
            tx.execute(
                &format!("INSERT INTO {TABLE} (kind, ty, tx, n, data) VALUES ('seeded', 0, 0, 0, ?1)"),
                [serde_json::to_vec(&seeded).map_err(|e| Error::Format(e.to_string()))?],
            )?;
        }
        let mut cells = 0i64;
        for (kind, table) in [("seabed", SEABED), ("left_out", LEFT_OUT)] {
            let (c, total) = self.rows(table)?;
            let mut q =
                c.prepare(&format!("SELECT ty, tx, n, data FROM {table} WHERE l = ?1 AND ty BETWEEN ?2 AND ?3 AND tx BETWEEN ?4 AND ?5 ORDER BY ty, tx"))?;
            let mut rows = q.query(params![MAX_LEVEL, ty0, ty1, tx0, tx1])?;
            let mut ins = tx.prepare(&format!("INSERT INTO {TABLE} (kind, ty, tx, n, data) VALUES (?1, ?2, ?3, ?4, ?5)"))?;
            let mut k = 0usize;
            while let Some(r) = rows.next()? {
                if k.is_multiple_of(512) {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(Error::Cancelled);
                    }
                    progress(if kind == "seabed" { "Own soundings" } else { "Soundings left out" }, k, total as usize);
                }
                k += 1;
                let (ty, txi, n, blob): (i64, i64, i64, Vec<u8>) = (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?);
                let (n, blob) = match cells_in {
                    Some(a) => match cut(ty as u32, txi as u32, n, blob, a)? {
                        Some(x) => x,
                        None => continue,
                    },
                    None => (n, blob),
                };
                ins.execute(params![kind, ty, txi, n, blob])?;
                if kind == "seabed" {
                    cells += n;
                }
            }
        }
        tx.commit()?;
        Ok(cells)
    }

    /// Write the soundings as an XYZ text file: longitude, latitude, height (m, negative
    /// down) of each cell's centre, one per line, ready for other software or for
    /// [`Store::import_xyz`]. What the checks left out isn't written. Returns the lines.
    pub fn export_xyz(&self, path: &Path, progress: &mut dyn FnMut(&str, usize, usize), cancel: &AtomicBool) -> Result<i64> {
        self.export_xyz_area(path, None, progress, cancel)
    }

    /// As [`Store::export_xyz`], only the soundings in `area` [west, south, east, north] when given.
    pub fn export_xyz_area(&self, path: &Path, area: Option<[f64; 4]>, progress: &mut dyn FnMut(&str, usize, usize), cancel: &AtomicBool) -> Result<i64> {
        let cells_in = area.map(area_cells).transpose()?;
        let (ty0, ty1, tx0, tx1) = tile_range(cells_in);
        let inside = |cx: u32, cy: u32| cells_in.is_none_or(|(x0, y0, x1, y1)| (x0..=x1).contains(&cx) && (y0..=y1).contains(&cy));
        let r = (|| -> Result<i64> {
            let (c, total) = self.rows(SEABED)?;
            let mut q =
                c.prepare(&format!("SELECT ty, tx, data FROM {SEABED} WHERE l = ?1 AND ty BETWEEN ?2 AND ?3 AND tx BETWEEN ?4 AND ?5 ORDER BY ty, tx"))?;
            let mut rows = q.query(params![MAX_LEVEL, ty0, ty1, tx0, tx1])?;
            let mut w = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(path)?);
            let (mut k, mut lines) = (0usize, 0i64);
            while let Some(r) = rows.next()? {
                if k % 64 == 0 {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(Error::Cancelled);
                    }
                    progress("Writing soundings", k, total as usize);
                }
                k += 1;
                let (ty, tx, blob): (u32, u32, Vec<u8>) = (r.get(0)?, r.get(1)?, r.get(2)?);
                let mut err = None;
                decode(&blob, |x, y, cell| {
                    let (cx, cy) = (tx * TILE as u32 + x as u32, ty * TILE as u32 + y as u32);
                    if !inside(cx, cy) {
                        return;
                    }
                    let (lon, lat) = crate::cell_centre(cx, cy, MAX_LEVEL);
                    if let Err(e) = writeln!(w, "{lon:.7},{lat:.7},{:.3}", cell.mean) {
                        err = Some(e);
                    }
                    lines += 1;
                })?;
                if let Some(e) = err {
                    return Err(e.into());
                }
            }
            w.flush()?;
            Ok(lines)
        })();
        if r.is_err() {
            let _ = std::fs::remove_file(path);
        }
        r
    }

    /// Bring in the soundings of a library file (made by [`Store::export_into`]), merged
    /// with what's here. Refused when the file came from this store (they'd count twice),
    /// unless `again`. A whole set (written with `set`) brings back what it came from, and
    /// into an empty store becomes these soundings again (so loading it twice is refused).
    /// Returns (cells added, cells left out).
    pub fn import_from(&self, path: &Path, again: bool, progress: &mut dyn FnMut(&str, usize, usize), cancel: &AtomicBool) -> Result<(i64, i64)> {
        let src = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        if !has_table(&src)? {
            return Err(Error::Format("no own soundings in this file".into()));
        }
        let blob = |kind: &str| -> Result<Option<Vec<u8>>> {
            Ok(src.query_row(&format!("SELECT data FROM {TABLE} WHERE kind = ?1"), [kind], |r| r.get(0)).optional()?)
        };
        let from = blob("origin")?;
        if !again {
            if let Some(from) = &from {
                if from == self.origin()?.as_bytes() {
                    return Err(Error::Format("these soundings were written from the soundings already here".into()));
                }
            }
        }
        let was_empty = self.info()?.cells == 0;
        let set_sources: Option<Vec<serde_json::Value>> =
            blob("sources")?.map(|b| serde_json::from_slice(&b)).transpose().map_err(|e| Error::Format(e.to_string()))?;
        let set_seeded: Option<std::collections::HashMap<String, i64>> =
            blob("seeded")?.map(|b| serde_json::from_slice(&b)).transpose().map_err(|e| Error::Format(e.to_string()))?;
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let bytes = std::fs::metadata(path)?.len() as i64;
        let mut w = self.writer("Library file", &name, bytes)?;
        let total: i64 = src.query_row(&format!("SELECT count(*) FROM {TABLE} WHERE kind IN ('seabed', 'left_out')"), [], |r| r.get(0))?;
        let mut done = 0usize;
        {
            let mut q = src.prepare(&format!("SELECT ty, tx, data FROM {TABLE} WHERE kind = 'seabed' ORDER BY ty, tx"))?;
            let mut rows = q.query([])?;
            let mut batch: Vec<(u32, u32, Vec<(u8, u8, Cell)>)> = Vec::with_capacity(BATCH);
            loop {
                let next = rows.next()?;
                if let Some(r) = next {
                    let (ty, tx, blob): (u32, u32, Vec<u8>) = (r.get(0)?, r.get(1)?, r.get(2)?);
                    let mut cells = Vec::new();
                    decode(&blob, |x, y, c| cells.push((x as u8, y as u8, c)))?;
                    batch.push((ty, tx, cells));
                    done += 1;
                }
                if batch.len() >= BATCH || (next.is_none() && !batch.is_empty()) {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(Error::Cancelled);
                    }
                    progress("Own soundings", done, total as usize);
                    w.add_tiles(std::mem::take(&mut batch))?;
                }
                if next.is_none() {
                    break;
                }
            }
        }
        {
            let mut q = src.prepare(&format!("SELECT ty, tx, data FROM {TABLE} WHERE kind = 'left_out' ORDER BY ty, tx"))?;
            let mut rows = q.query([])?;
            while let Some(r) = rows.next()? {
                let (ty, tx, blob): (u32, u32, Vec<u8>) = (r.get(0)?, r.get(1)?, r.get(2)?);
                decode(&blob, |x, y, c| w.reject_cell(tx * TILE as u32 + x as u32, ty * TILE as u32 + y as u32, c))?;
                done += 1;
                if done.is_multiple_of(256) {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(Error::Cancelled);
                    }
                    progress("Soundings left out", done, total as usize);
                }
            }
        }
        let rejected = w.rejected();
        let n = w.finish(progress, cancel)?;
        if let Some(list) = set_sources {
            // a whole set: what it came from, in place of "Library file: …"
            let db = self.db();
            db.execute("DELETE FROM sources WHERE id = (SELECT max(id) FROM sources WHERE kind = 'Library file' AND name = ?1)", [&name])?;
            for x in list {
                let g = |k: &str| x.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
                db.execute(
                    "INSERT INTO sources (kind, name, bytes, added, soundings, rejected) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        x.get("kind").and_then(|v| v.as_str()).unwrap_or(""),
                        x.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                        g("bytes"),
                        g("added"),
                        g("soundings"),
                        g("rejected")
                    ],
                )?;
            }
        }
        if let Some(seeded) = set_seeded {
            // its tracks are in now: "Add my tracks" doesn't add them twice
            let ids: Vec<(String, i64)> = seeded.into_iter().collect();
            self.mark_seeded(&ids)?;
        }
        if was_empty {
            if let Some(from) = from {
                self.db().execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('origin', ?1)", [String::from_utf8_lossy(&from).into_owned()])?;
            }
        }
        self.changed();
        Ok((n, rejected))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SRC_OWN;

    fn store(name: &str) -> (Store, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("bathy-share-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        (Store::open(&dir.join("bathy.sqlite")).unwrap(), dir)
    }

    #[test]
    fn soundings_travel_in_a_library_file_and_as_xyz() {
        let (a, da) = store("a");
        let (b, db) = store("b");
        let stop = AtomicBool::new(false);
        let mut w = a.writer("own", "t", 0).unwrap();
        for i in 0..50 {
            w.add(174.0 + i as f64 * 0.001, -36.0, -30.0 - i as f32, 10, SRC_OWN).unwrap();
        }
        w.reject(174.5, -36.0, -2.0, 10, SRC_OWN | crate::WHY_SPIKE);
        w.finish(&mut |_, _, _| {}, &stop).unwrap();

        let file = da.join("share.gpkg");
        {
            Connection::open(&file).unwrap().execute_batch("CREATE TABLE marks (id TEXT)").unwrap();
        }
        assert!(file_info(&file).unwrap().is_none());
        let cells = a.export_into(&file, &mut |_, _, _| {}, &stop).unwrap();
        assert_eq!(cells, 50);
        let info = file_info(&file).unwrap().unwrap();
        assert_eq!((info.cells, info.left_out), (50, 1));

        // not back into the store it came from, but into another
        assert!(a.import_from(&file, false, &mut |_, _, _| {}, &stop).is_err());
        let (n, left) = b.import_from(&file, false, &mut |_, _, _| {}, &stop).unwrap();
        assert_eq!((n, left), (50, 1));
        let (ia, ib) = (a.info().unwrap(), b.info().unwrap());
        assert_eq!(ia.cells, ib.cells);
        assert_eq!(ia.rejected, ib.rejected);
        let (sa, sb) = (a.sounding_at(174.01, -36.0), b.sounding_at(174.01, -36.0));
        assert!((sa.unwrap().z - sb.unwrap().z).abs() < 1e-4);

        // XYZ reads back into a store as the same cells
        let xyz = da.join("out.xyz");
        assert_eq!(a.export_xyz(&xyz, &mut |_, _, _| {}, &stop).unwrap(), 50);
        let (c, dc) = store("c");
        assert_eq!(c.import_xyz(&xyz, &mut |_, _, _| {}, &stop).unwrap(), 50);
        assert_eq!(c.info().unwrap().cells, 50);
        for d in [da, db, dc] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    #[test]
    fn an_area_is_cut_out_and_a_set_unloads_and_loads_back() {
        let (a, da) = store("area");
        let stop = AtomicBool::new(false);
        let mut w = a.writer("own", "t", 0).unwrap();
        for i in 0..200 {
            w.add(174.0 + i as f64 * 0.001, -36.0, -30.0 - (i % 7) as f32, 10, SRC_OWN).unwrap();
        }
        w.finish(&mut |_, _, _| {}, &stop).unwrap();
        a.mark_seeded(&[("t1".into(), 5)]).unwrap();
        let all = a.info().unwrap().cells;

        // a box round the first half: only those, and no origin (a part may go back in)
        let part = da.join("part.gpkg");
        let n = a.export_area_into(&part, Some([173.9995, -36.01, 174.0995, -35.99]), false, &mut |_, _, _| {}, &stop).unwrap();
        assert!(n > 90 && n < 110, "{n}");
        let xyz = da.join("part.xyz");
        assert_eq!(a.export_xyz_area(&xyz, Some([173.9995, -36.01, 174.0995, -35.99]), &mut |_, _, _| {}, &stop).unwrap(), n);
        assert!(a.export_area_into(&part, Some([175.0, -36.0, 174.0, -35.0]), false, &mut |_, _, _| {}, &stop).is_err());

        // unload: the whole set with what it came from, cleared, then loaded back as it was
        let set = da.join("set.gpkg");
        assert_eq!(a.export_area_into(&set, None, true, &mut |_, _, _| {}, &stop).unwrap(), all);
        let sources = a.info().unwrap().sources.len();
        a.clear().unwrap();
        assert_eq!(a.info().unwrap().cells, 0);
        assert!(a.seeded().unwrap().is_empty());
        a.import_from(&set, false, &mut |_, _, _| {}, &stop).unwrap();
        let back = a.info().unwrap();
        assert_eq!(back.cells, all);
        assert_eq!(back.sources.len(), sources);
        assert_eq!(back.sources[0].name, "t");
        assert_eq!(a.seeded().unwrap().get("t1"), Some(&5));
        // the same set again would count twice: refused
        assert!(a.import_from(&set, false, &mut |_, _, _| {}, &stop).is_err());
        let _ = std::fs::remove_dir_all(da);
    }
}
