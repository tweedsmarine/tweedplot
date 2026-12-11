//! Folders of marks (schema 9; one kind since schema 10).
//!
//! A tree of folders, like folders on a computer: a folder holds marks and other folders. A
//! mark points at its folder (`marks.group_id`); `marks.grp` keeps the folder's name in step
//! (store.rs triggers), so anything that still writes a "group" by name lands in a folder.
//! (The table and the Rust type keep the old name, `groups` / [`Group`].)
//!
//! A folder shown on the chart shows everything in it and below it; hiding one hides all of
//! that. [`Library::show_group`] sets a folder and everything below it at once. A locked folder
//! locks everything below it too (the app checks the folders above a mark).
//!
//! One system folder, the **Inbox**, at the top level and holding marks only: quick marks are
//! dropped into it, and a mark left there for [`store::INBOX_DAYS`] goes to the Trash (see
//! [`Library::sweep_inbox`]), unless a route uses it. Moving it to any other folder keeps it.
//!
//! Deleting a folder moves the folders in it up to its own parent, and its own marks to another
//! folder or, with it, to the Trash; a mark brought back from the Trash brings its folder (and
//! the folders above it) back too.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{now, store, Error, Library, Result};

/// A folder of marks (and of other folders).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Group {
    /// 0 for a new one.
    pub id: i64,
    /// The folder it is in (None: the top level).
    pub parent: Option<i64>,
    /// Always "folder" since schema 10 (was "folder" or "group").
    pub kind: String,
    pub name: String,
    /// "#rrggbb" for its marks with no colour of their own (empty: none).
    pub colour: String,
    /// The symbol (mark type) new marks in it start with (empty: none).
    pub symbol: String,
    /// Its marks drawn on the chart (and, unless hidden themselves, those of the folders in it).
    pub shown: bool,
    /// Its marks (and everything below it) can't be moved, changed or deleted until unlocked.
    pub locked: bool,
    pub notes: String,
    /// Order among the others in the same folder (then by name).
    pub ord: i64,
    /// "inbox" for the Inbox; empty for the user's own.
    pub system: String,
    pub modified: i64,
    /// Marks directly in it, not counting those in the Trash. Filled in by [`Library::groups`].
    pub marks: i64,
}

impl Default for Group {
    fn default() -> Self {
        Group {
            id: 0,
            parent: None,
            kind: "folder".into(),
            name: String::new(),
            colour: String::new(),
            symbol: String::new(),
            shown: true,
            locked: false,
            notes: String::new(),
            ord: 0,
            system: String::new(),
            modified: 0,
            marks: 0,
        }
    }
}

const COLS: &str = "g.id, g.parent, g.kind, g.name, g.colour, g.symbol, g.shown, g.locked, g.notes, g.ord, g.system, g.modified";

fn group_row(r: &rusqlite::Row) -> rusqlite::Result<Group> {
    Ok(Group {
        id: r.get(0)?,
        parent: r.get(1)?,
        kind: r.get(2)?,
        name: r.get(3)?,
        colour: r.get(4)?,
        symbol: r.get(5)?,
        shown: r.get::<_, i64>(6)? != 0,
        locked: r.get::<_, i64>(7)? != 0,
        notes: r.get(8)?,
        ord: r.get(9)?,
        system: r.get(10)?,
        modified: r.get(11)?,
        marks: r.get(12)?,
    })
}

fn get(c: &Connection, id: i64) -> Result<Group> {
    c.query_row(
        &format!("SELECT {COLS}, (SELECT count(*) FROM marks m WHERE m.group_id = g.id AND m.deleted_at IS NULL) FROM groups g WHERE g.id = ?1 AND g.deleted_at IS NULL"),
        [id],
        group_row,
    )
    .optional()?
    .ok_or_else(|| Error::NotFound(format!("folder {id}")))
}

/// The folders above `id`, nearest first (stops at a loop, so a damaged file can't hang it).
fn ancestors(c: &Connection, id: i64) -> Result<Vec<i64>> {
    let mut v = Vec::new();
    let mut at = Some(id);
    while let Some(i) = at {
        at = c.query_row("SELECT parent FROM groups WHERE id = ?1", [i], |r| r.get::<_, Option<i64>>(0)).optional()?.flatten();
        if let Some(p) = at {
            if v.contains(&p) || p == id {
                break;
            }
            v.push(p);
        }
    }
    Ok(v)
}

/// Bring back any group that has a mark not in the Trash, and the folders above every group
/// or folder that is in use (after marks come back from the Trash).
pub(crate) fn revive(c: &Connection) -> Result<usize> {
    Ok(c.execute(
        "WITH RECURSIVE need(id) AS (
             SELECT DISTINCT group_id FROM marks WHERE deleted_at IS NULL AND group_id IS NOT NULL
             UNION SELECT g.parent FROM groups g JOIN need ON g.id = need.id WHERE g.parent IS NOT NULL)
         UPDATE groups SET deleted_at = NULL WHERE deleted_at IS NOT NULL AND id IN (SELECT id FROM need)",
        [],
    )?)
}

impl Library {
    /// Every folder (not those in the Trash), with how many marks each holds directly.
    pub fn groups(&self) -> Result<Vec<Group>> {
        let c = self.db();
        let mut q = c.prepare_cached(&format!(
            "SELECT {COLS}, coalesce(n.n, 0) FROM groups g
             LEFT JOIN (SELECT group_id, count(*) AS n FROM marks WHERE deleted_at IS NULL GROUP BY group_id) n ON n.group_id = g.id
             WHERE g.deleted_at IS NULL ORDER BY g.ord, g.name COLLATE NOCASE, g.id"
        ))?;
        let v = q.query_map([], group_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(v)
    }

    /// The Inbox's id (made if a library somehow has none).
    pub fn inbox_id(&self) -> Result<i64> {
        let c = self.db();
        inbox_id(&c)
    }

    /// Add a folder (`id` 0) or change one: its name, the folder it is in, colour, symbol,
    /// shown, locked, notes, order. Renamed: its marks take the new name.
    pub fn save_group(&self, mut g: Group) -> Result<Group> {
        let mut c = self.db();
        let tx = c.transaction()?;
        g.name = g.name.trim().to_string();
        g.kind = "folder".into();
        if g.name.is_empty() {
            return Err(Error::Store("a folder needs a name".into()));
        }
        if let Some(p) = g.parent {
            let inbox: Option<bool> = tx.query_row("SELECT system = 'inbox' FROM groups WHERE id = ?1 AND deleted_at IS NULL", [p], |r| r.get(0)).optional()?;
            match inbox {
                None => return Err(Error::NotFound(format!("folder {p}"))),
                Some(true) => return Err(Error::Store("the Inbox holds quick marks only, not folders".into())),
                Some(false) => {}
            }
            if g.id != 0 && (p == g.id || ancestors(&tx, p)?.contains(&g.id)) {
                return Err(Error::Store("a folder can't go inside itself".into()));
            }
        }
        let clash: Option<i64> = tx
            .query_row(
                "SELECT id FROM groups WHERE deleted_at IS NULL AND name = ?1 COLLATE NOCASE AND parent IS ?2 AND id <> ?3",
                params![g.name, g.parent, g.id],
                |r| r.get(0),
            )
            .optional()?;
        if clash.is_some() {
            return Err(Error::InUse(format!("there is already a folder called “{}” there", g.name)));
        }
        g.modified = now();
        if g.id == 0 {
            g.system = String::new(); // the Inbox is the only system folder, made by the schema
            if g.name.eq_ignore_ascii_case("inbox") {
                return Err(Error::InUse("“Inbox” is the quick marks' own folder".into()));
            }
            tx.execute(
                "INSERT INTO groups (parent, kind, name, colour, symbol, shown, locked, notes, ord, modified) VALUES (?1, 'folder', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![g.parent, g.name, g.colour, g.symbol, g.shown as i64, g.locked as i64, g.notes, g.ord, g.modified],
            )?;
            g.id = tx.last_insert_rowid();
        } else {
            let old = get(&tx, g.id)?;
            if old.system == "inbox" && (old.name != g.name || g.parent.is_some()) {
                return Err(Error::Store("the Inbox can't be renamed or put in a folder".into()));
            }
            tx.execute(
                "UPDATE groups SET parent = ?2, kind = 'folder', name = ?3, colour = ?4, symbol = ?5, shown = ?6, locked = ?7, notes = ?8, ord = ?9, modified = ?10 WHERE id = ?1",
                params![g.id, g.parent, g.name, g.colour, g.symbol, g.shown as i64, g.locked as i64, g.notes, g.ord, g.modified],
            )?;
            if old.name != g.name {
                tx.execute("UPDATE marks SET grp = ?2 WHERE group_id = ?1", params![g.id, g.name])?;
            }
            g.system = old.system;
        }
        let out = get(&tx, g.id)?;
        tx.commit()?;
        Ok(out)
    }

    /// Show or hide a folder and every folder below it on the chart. Returns how many changed.
    pub fn show_group(&self, id: i64, shown: bool) -> Result<usize> {
        self.show_groups(&[id], shown)
    }

    /// Show or hide several folders, and every folder below each, in one go (Show all, Hide all,
    /// or a selection in the Library view). Showing one also shows the folders it is in (only
    /// them: their other folders stay as they are). Returns how many folders changed.
    pub fn show_groups(&self, ids: &[i64], shown: bool) -> Result<usize> {
        let mut c = self.db();
        let tx = c.transaction()?;
        let t = now();
        let mut n = 0;
        for &id in ids {
            get(&tx, id)?;
            n += tx.execute(
                "WITH RECURSIVE below(id) AS (SELECT ?1 UNION SELECT g.id FROM groups g JOIN below b ON g.parent = b.id WHERE g.deleted_at IS NULL)
                 UPDATE groups SET shown = ?2, modified = ?3 WHERE id IN (SELECT id FROM below) AND shown <> ?2",
                params![id, shown as i64, t],
            )?;
            // shown on the chart only when the folders it is in are too: show those (each alone,
            // not what else they hold), or ticking a folder inside a hidden one would show nothing
            if shown {
                n += tx.execute(
                    "WITH RECURSIVE above(id, n) AS (SELECT parent, 0 FROM groups WHERE id = ?1 AND parent IS NOT NULL
                                    UNION SELECT g.parent, a.n + 1 FROM groups g JOIN above a ON g.id = a.id WHERE g.parent IS NOT NULL AND a.n < 64)
                     UPDATE groups SET shown = 1, modified = ?2 WHERE id IN (SELECT id FROM above) AND shown = 0",
                    params![id, t],
                )?;
            }
        }
        tx.commit()?;
        Ok(n)
    }

    /// Show only these folders, everything below them and the folders they are in (so they can be
    /// seen); hide every other folder but the Inbox, which is left as it is (quick marks dropped
    /// meanwhile still show). Returns how many folders changed.
    pub fn show_only(&self, ids: &[i64]) -> Result<usize> {
        let mut c = self.db();
        let tx = c.transaction()?;
        tx.execute("CREATE TEMP TABLE IF NOT EXISTS keep_shown(id INTEGER PRIMARY KEY)", [])?;
        tx.execute("DELETE FROM keep_shown", [])?;
        for &id in ids {
            get(&tx, id)?;
            tx.execute(
                "INSERT OR IGNORE INTO keep_shown(id)
                 WITH RECURSIVE below(id) AS (SELECT ?1 UNION SELECT g.id FROM groups g JOIN below b ON g.parent = b.id WHERE g.deleted_at IS NULL),
                 above(id, n) AS (SELECT parent, 0 FROM groups WHERE id = ?1 AND parent IS NOT NULL
                                  UNION SELECT g.parent, a.n + 1 FROM groups g JOIN above a ON g.id = a.id WHERE g.parent IS NOT NULL AND a.n < 64)
                 SELECT id FROM below UNION SELECT id FROM above",
                params![id],
            )?;
        }
        let n = tx.execute(
            "UPDATE groups SET shown = (id IN (SELECT id FROM keep_shown)), modified = ?1
             WHERE deleted_at IS NULL AND system <> 'inbox' AND shown <> (id IN (SELECT id FROM keep_shown))",
            params![now()],
        )?;
        tx.execute("DELETE FROM keep_shown", [])?;
        tx.commit()?;
        Ok(n)
    }

    /// Delete a folder: the folders in it move up into its own folder; its own marks move to
    /// the folder `move_to`, or (None) go to the Trash with it. The Inbox can't be deleted, nor
    /// a locked folder. Returns how many marks moved or went to the Trash.
    pub fn delete_group(&self, id: i64, move_to: Option<i64>) -> Result<usize> {
        let mut c = self.db();
        let tx = c.transaction()?;
        let g = get(&tx, id)?;
        if g.system == "inbox" {
            return Err(Error::InUse("the Inbox can't be deleted".into()));
        }
        if g.locked {
            return Err(Error::InUse(format!("“{}” is locked", g.name)));
        }
        let t = now();
        tx.execute("UPDATE groups SET parent = ?2, modified = ?3 WHERE parent = ?1 AND deleted_at IS NULL", params![id, g.parent, t])?;
        let n = if let Some(to) = move_to {
            get(&tx, to)?;
            if to == id {
                return Err(Error::Store("its marks must go to another folder".into()));
            }
            tx.execute("UPDATE marks SET group_id = ?2, modified = ?3 WHERE group_id = ?1 AND deleted_at IS NULL", params![id, to, t])?
        } else {
            tx.execute("UPDATE marks SET deleted_at = ?2 WHERE group_id = ?1 AND deleted_at IS NULL", params![id, t])?
        };
        tx.execute("UPDATE groups SET deleted_at = ?2 WHERE id = ?1", params![id, t])?;
        tx.commit()?;
        Ok(n)
    }

    /// Move marks into a folder (by id). Marks in a locked folder, and moves into a locked
    /// folder, are left alone. Returns how many moved.
    pub fn move_marks(&self, ids: &[String], group_id: i64) -> Result<usize> {
        let mut c = self.db();
        let tx = c.transaction()?;
        let target = get(&tx, group_id)?;
        if target.locked {
            return Err(Error::InUse(format!("“{}” is locked", target.name)));
        }
        let t = now();
        let mut n = 0;
        {
            let mut q = tx.prepare(
                "UPDATE marks SET group_id = ?2, modified = ?3 WHERE id = ?1 AND deleted_at IS NULL AND group_id IS NOT ?2
                   AND coalesce((SELECT locked FROM groups WHERE id = marks.group_id), 0) = 0",
            )?;
            for id in ids {
                n += q.execute(params![id, group_id, t])?;
            }
        }
        tx.commit()?;
        Ok(n)
    }

    /// Send the marks left in the Inbox longer than [`store::INBOX_DAYS`] (as at `now`, Unix
    /// seconds) to the Trash, except any a route uses. Returns how many went.
    pub fn sweep_inbox(&self, now: i64) -> Result<usize> {
        let c = self.db();
        sweep(&c, now)
    }
}

pub(crate) fn inbox_id(c: &Connection) -> Result<i64> {
    if let Some(id) = c.query_row("SELECT id FROM groups WHERE system = 'inbox' ORDER BY id LIMIT 1", [], |r| r.get(0)).optional()? {
        c.execute("UPDATE groups SET deleted_at = NULL, parent = NULL WHERE id = ?1 AND (deleted_at IS NOT NULL OR parent IS NOT NULL)", [id])?;
        return Ok(id);
    }
    c.execute("INSERT INTO groups (kind, name, system, modified) VALUES ('folder', 'Inbox', 'inbox', ?1)", [now()])?;
    Ok(c.last_insert_rowid())
}

pub(crate) fn sweep(c: &Connection, now: i64) -> Result<usize> {
    Ok(c.execute(
        "UPDATE marks SET deleted_at = ?1 WHERE deleted_at IS NULL AND inbox_at IS NOT NULL AND inbox_at < ?2
           AND group_id IN (SELECT id FROM groups WHERE system = 'inbox')
           AND id NOT IN (SELECT mark_id FROM route_marks)
           AND id NOT IN (SELECT start_mark FROM routes WHERE start_mark IS NOT NULL AND deleted_at IS NULL)",
        params![now, now - store::INBOX_DAYS * 86_400],
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{new_id, Mark};

    fn temp_lib(tag: &str) -> Library {
        let d = std::env::temp_dir().join(format!("racenav-grp-{tag}-{}", new_id("")));
        Library::open(d).unwrap()
    }
    fn mark(lib: &Library, name: &str, group: &str) -> Mark {
        lib.save_mark(Mark { name: name.into(), group: group.into(), lat: -41.2, lon: 173.3, ..Default::default() }).unwrap()
    }
    fn folder(lib: &Library, name: &str, parent: Option<i64>) -> Group {
        lib.save_group(Group { name: name.into(), parent, ..Default::default() }).unwrap()
    }
    fn named(lib: &Library, name: &str) -> Group {
        lib.groups().unwrap().into_iter().find(|g| g.name == name).unwrap()
    }
    fn mark_of(lib: &Library, id: &str) -> Mark {
        lib.marks().unwrap().into_iter().find(|m| m.id == id).unwrap()
    }

    #[test]
    fn a_new_library_has_only_the_inbox() {
        let lib = temp_lib("new");
        let gs = lib.groups().unwrap();
        assert_eq!(gs.len(), 1);
        assert_eq!((gs[0].name.as_str(), gs[0].system.as_str(), gs[0].kind.as_str()), ("Inbox", "inbox", "folder"));
        assert_eq!(lib.inbox_id().unwrap(), gs[0].id);
    }

    #[test]
    fn marks_saved_by_name_land_in_a_folder() {
        let lib = temp_lib("byname");
        let a = mark(&lib, "A", "Tuna");
        let b = mark(&lib, "B", "Tuna");
        let tuna = named(&lib, "Tuna");
        assert_eq!((tuna.marks, tuna.kind.as_str()), (2, "folder"));
        assert_eq!(mark_of(&lib, &a.id).group_id, Some(tuna.id));
        lib.update_marks(std::slice::from_ref(&b.id), Some("Bluenose"), None, None).unwrap();
        assert_eq!(named(&lib, "Tuna").marks, 1);
        assert_eq!(mark_of(&lib, &b.id).group_id, Some(named(&lib, "Bluenose").id));
        lib.update_marks(std::slice::from_ref(&b.id), Some(""), None, None).unwrap();
        assert_eq!(mark_of(&lib, &b.id).group_id, None);
    }

    #[test]
    fn folders_hold_marks_and_folders() {
        let lib = temp_lib("tree");
        let fishing = folder(&lib, "Fishing", None);
        let y2026 = folder(&lib, "2026", Some(fishing.id));
        // marks straight into a folder that also holds a folder
        let a = mark(&lib, "A", "");
        assert_eq!(lib.move_marks(std::slice::from_ref(&a.id), fishing.id).unwrap(), 1);
        // a folder full of marks goes into another folder, marks and all
        let b = mark(&lib, "B", "Tuna");
        let mut tuna = named(&lib, "Tuna");
        tuna.parent = Some(y2026.id);
        let tuna = lib.save_group(tuna).unwrap();
        assert_eq!((tuna.parent, tuna.marks), (Some(y2026.id), 1));
        // and a folder goes into that one
        let sbt = folder(&lib, "Southern bluefin", Some(tuna.id));
        assert_eq!(sbt.parent, Some(tuna.id));
        // not inside itself or below itself
        let mut f = fishing.clone();
        f.parent = Some(sbt.id);
        assert!(lib.save_group(f).is_err());
        // renamed: its marks follow, by id
        let mut t = tuna.clone();
        t.name = "Albacore".into();
        lib.save_group(t).unwrap();
        let m = mark_of(&lib, &b.id);
        assert_eq!((m.group.as_str(), m.group_id), ("Albacore", Some(tuna.id)));
        // the same name twice in one folder is refused; in another it's fine
        assert!(lib.save_group(Group { name: "albacore".into(), parent: Some(y2026.id), ..Default::default() }).is_err());
        assert!(lib.save_group(Group { name: "Albacore".into(), parent: Some(fishing.id), ..Default::default() }).is_ok());
        // a mark moved by id keeps its folder when saved again by name
        let mut bm = mark_of(&lib, &b.id);
        bm.notes = "changed".into();
        lib.save_mark(bm).unwrap();
        assert_eq!(mark_of(&lib, &b.id).group_id, Some(tuna.id));
        // nothing goes inside the Inbox
        assert!(lib.save_group(Group { name: "x".into(), parent: Some(lib.inbox_id().unwrap()), ..Default::default() }).is_err());
    }

    #[test]
    fn showing_a_folder_shows_everything_below_it() {
        let lib = temp_lib("show");
        let fishing = folder(&lib, "Fishing", None);
        let tuna = folder(&lib, "Tuna", Some(fishing.id));
        let sbt = folder(&lib, "Southern bluefin", Some(tuna.id));
        let other = folder(&lib, "Other", None);
        assert_eq!(lib.show_group(fishing.id, false).unwrap(), 3);
        let gs = lib.groups().unwrap();
        for g in &gs {
            assert_eq!(g.shown, ![fishing.id, tuna.id, sbt.id].contains(&g.id), "{}", g.name);
        }
        assert!(named(&lib, "Other").shown && other.shown);
        // a subfolder on its own: the folders it is in come on too (so it shows), nothing else
        assert_eq!(lib.show_group(sbt.id, true).unwrap(), 3);
        assert!(named(&lib, "Southern bluefin").shown && named(&lib, "Tuna").shown && named(&lib, "Fishing").shown);
        assert_eq!(lib.show_group(fishing.id, true).unwrap(), 0);
        assert!(lib.groups().unwrap().iter().all(|g| g.shown));
    }

    #[test]
    fn deleting_a_folder() {
        let lib = temp_lib("delete");
        let fishing = folder(&lib, "Fishing", None);
        let tuna = folder(&lib, "Tuna", Some(fishing.id));
        let a = mark(&lib, "A", "");
        let c = mark(&lib, "C", "");
        lib.move_marks(&[a.id.clone(), c.id.clone()], fishing.id).unwrap();
        let other = folder(&lib, "Other", None);
        // Fishing goes: Tuna up to the top, its two marks to Other
        assert_eq!(lib.delete_group(fishing.id, Some(other.id)).unwrap(), 2);
        assert_eq!(named(&lib, "Tuna").parent, None);
        assert_eq!(named(&lib, "Other").marks, 2);
        // Other goes with its marks to the Trash, and comes back with one of them
        assert_eq!(lib.delete_group(other.id, None).unwrap(), 2);
        assert!(lib.groups().unwrap().iter().all(|g| g.name != "Other"));
        lib.restore("mark", std::slice::from_ref(&a.id)).unwrap();
        let back = named(&lib, "Other");
        assert_eq!((back.id, back.marks), (other.id, 1));
        // the Inbox and locked folders stay; nothing moves into a locked one
        assert!(lib.delete_group(lib.inbox_id().unwrap(), None).is_err());
        let mut t = named(&lib, "Tuna");
        t.locked = true;
        lib.save_group(t).unwrap();
        assert!(lib.delete_group(tuna.id, None).is_err());
        let d = mark(&lib, "D", "");
        assert!(lib.move_marks(&[d.id], tuna.id).is_err());
    }

    #[test]
    fn the_inbox_sweeps_after_five_days() {
        let lib = temp_lib("inbox");
        let a = mark(&lib, "Fish 10:01", "Inbox");
        let b = mark(&lib, "Fish 10:02", "Inbox");
        let kept = mark(&lib, "Fish 10:03", "Inbox");
        let routed = mark(&lib, "Fish 10:04", "Inbox");
        let inbox = lib.inbox_id().unwrap();
        assert_eq!(mark_of(&lib, &a.id).group_id, Some(inbox));
        assert!(mark_of(&lib, &a.id).inbox_at.is_some());
        let hapuku = folder(&lib, "Hapuku", None);
        lib.move_marks(std::slice::from_ref(&kept.id), hapuku.id).unwrap();
        lib.save_route(crate::Route {
            name: "R".into(),
            marks: vec![crate::RouteMark { mark: routed.id.clone(), ..Default::default() }],
            ..Default::default()
        })
        .unwrap();
        let t = now();
        assert_eq!(lib.sweep_inbox(t + 4 * 86_400).unwrap(), 0);
        assert_eq!(lib.sweep_inbox(t + 6 * 86_400).unwrap(), 2);
        let left: Vec<String> = lib.marks().unwrap().into_iter().map(|m| m.id).collect();
        assert!(!left.contains(&a.id) && !left.contains(&b.id));
        assert!(left.contains(&kept.id) && left.contains(&routed.id));
        lib.restore("mark", std::slice::from_ref(&a.id)).unwrap();
        lib.move_marks(std::slice::from_ref(&a.id), hapuku.id).unwrap();
        lib.move_marks(std::slice::from_ref(&a.id), inbox).unwrap();
        assert_eq!(lib.sweep_inbox(now() + 4 * 86_400).unwrap(), 0);
        let mut ib = named(&lib, "Inbox");
        ib.name = "Quick".into();
        assert!(lib.save_group(ib).is_err());
        assert!(lib.save_group(Group { name: "inbox".into(), ..Default::default() }).is_err());
    }

    #[test]
    fn an_older_library_is_moved_over() {
        // a schema 8 file: groups only as text on the marks, one of them called Inbox
        let d = std::env::temp_dir().join(format!("racenav-grp-old-{}", new_id("")));
        {
            let lib = Library::open(&d).unwrap();
            mark(&lib, "A", "Tuna");
            mark(&lib, "B", "Tuna");
            mark(&lib, "C", "Inbox");
            mark(&lib, "D", "");
        }
        {
            let c = Connection::open(d.join(store::FILE)).unwrap();
            c.execute_batch(
                "DROP TRIGGER marks_group_ins; DROP TRIGGER marks_group_name; DROP TRIGGER marks_group_id;
                 UPDATE marks SET group_id = NULL, inbox_at = NULL, grp = 'Inbox' WHERE name = 'C';
                 DROP INDEX marks_group; ALTER TABLE marks DROP COLUMN group_id; ALTER TABLE marks DROP COLUMN inbox_at;
                 DROP TABLE groups; UPDATE meta SET value = '8' WHERE key = 'schema';",
            )
            .unwrap();
        }
        let lib = Library::open(&d).unwrap();
        let names: Vec<String> = lib.groups().unwrap().into_iter().map(|g| g.name).collect();
        assert!(names.iter().any(|n| n == "Tuna") && names.iter().any(|n| n == "Inbox") && names.iter().any(|n| n == "Inbox (before 2026-12)"));
        assert!(lib.groups().unwrap().iter().all(|g| g.kind == "folder"));
        assert_eq!(named(&lib, "Tuna").marks, 2);
        assert_eq!(named(&lib, "Inbox").marks, 0);
        assert_eq!(lib.sweep_inbox(now() + 30 * 86_400).unwrap(), 0);
        assert!(lib.marks().unwrap().iter().all(|m| m.group.is_empty() == m.group_id.is_none()));
    }

    #[test]
    fn a_schema_9_library_with_groups_in_folders_is_moved_over() {
        // folders holding groups (schema 9): all become folders, marks where they were
        let d = std::env::temp_dir().join(format!("racenav-grp-s9-{}", new_id("")));
        let (a_id, fish_id, tuna_id);
        {
            let lib = Library::open(&d).unwrap();
            let a = mark(&lib, "A", "Tuna");
            a_id = a.id;
            let c = Connection::open(d.join(store::FILE)).unwrap();
            c.execute("INSERT INTO groups (kind, name) VALUES ('folder', 'Fishing')", []).unwrap();
            fish_id = c.last_insert_rowid();
            tuna_id = named(&lib, "Tuna").id;
            c.execute_batch(&format!(
                "UPDATE groups SET kind = 'group', parent = {fish_id} WHERE id = {tuna_id}; UPDATE meta SET value = '9' WHERE key = 'schema';"
            ))
            .unwrap();
        }
        let lib = Library::open(&d).unwrap();
        let tuna = named(&lib, "Tuna");
        assert_eq!((tuna.kind.as_str(), tuna.parent, tuna.marks), ("folder", Some(fish_id), 1));
        assert_eq!(mark_of(&lib, &a_id).group_id, Some(tuna_id));
        // and marks by name now go into any folder of that name
        let b = mark(&lib, "B", "Fishing");
        assert_eq!(mark_of(&lib, &b.id).group_id, Some(fish_id));
    }

    #[test]
    fn several_folders_shown_or_hidden_at_once() {
        let lib = temp_lib("showmany");
        let a = lib.save_group(Group { name: "A".into(), ..Default::default() }).unwrap();
        let b = lib.save_group(Group { name: "B".into(), ..Default::default() }).unwrap();
        let c = lib.save_group(Group { name: "C".into(), parent: Some(b.id), ..Default::default() }).unwrap();
        assert_eq!(lib.show_groups(&[a.id, b.id], false).unwrap(), 3);
        assert!(lib.groups().unwrap().iter().filter(|g| [a.id, b.id, c.id].contains(&g.id)).all(|g| !g.shown));
        assert_eq!(lib.show_groups(&[a.id, b.id], false).unwrap(), 0);
        assert!(lib.show_groups(&[a.id, 9999], true).is_err());
        assert!(!lib.groups().unwrap().iter().find(|g| g.id == a.id).unwrap().shown, "nothing changes when one id is wrong");
    }

    #[test]
    fn show_only_keeps_the_folders_above_and_below() {
        let lib = temp_lib("showonly");
        let a = lib.save_group(Group { name: "A".into(), ..Default::default() }).unwrap();
        let b = lib.save_group(Group { name: "B".into(), parent: Some(a.id), ..Default::default() }).unwrap();
        let c = lib.save_group(Group { name: "C".into(), parent: Some(b.id), ..Default::default() }).unwrap();
        let d = lib.save_group(Group { name: "D".into(), parent: Some(a.id), ..Default::default() }).unwrap();
        let e = lib.save_group(Group { name: "E".into(), ..Default::default() }).unwrap();
        lib.show_only(&[b.id]).unwrap();
        let shown = |id: i64| lib.groups().unwrap().iter().find(|g| g.id == id).unwrap().shown;
        assert!(shown(a.id) && shown(b.id) && shown(c.id));
        assert!(!shown(d.id) && !shown(e.id));
        assert!(shown(lib.inbox_id().unwrap()), "the Inbox is left as it was");
    }

    #[test]
    fn showing_a_folder_inside_a_hidden_one_shows_the_folders_it_is_in() {
        let lib = temp_lib("showup");
        let a = lib.save_group(Group { name: "A".into(), ..Default::default() }).unwrap();
        let b = lib.save_group(Group { name: "B".into(), parent: Some(a.id), ..Default::default() }).unwrap();
        let c = lib.save_group(Group { name: "C".into(), parent: Some(b.id), ..Default::default() }).unwrap();
        let d = lib.save_group(Group { name: "D".into(), parent: Some(a.id), ..Default::default() }).unwrap();
        lib.show_groups(&[a.id], false).unwrap();
        lib.show_groups(&[c.id], true).unwrap();
        let shown = |id: i64| lib.groups().unwrap().iter().find(|g| g.id == id).unwrap().shown;
        assert!(shown(a.id) && shown(b.id) && shown(c.id), "C and the folders it is in");
        assert!(!shown(d.id), "A's other folder stays hidden");
    }
}
