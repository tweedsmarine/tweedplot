//! A small on-disk cache of downloaded bytes, shared by everything one machine fetches.
//!
//! Used by the TweedsMarine data server so that what one request fetched serves the next
//! (Copernicus Marine chunks, AIGFS fields, sea temperature tiles). It is off unless its
//! folder is set in the environment, so TweedPlot itself never keeps one.
//!
//! Entries are files named by a hash of their key, in 256 sub-folders. An entry is fresh for
//! as long as the caller says (`max_age`); an older one is still there to fall back on when
//! the source fails ([`Cache::stale`]). When the folder passes its size limit, the oldest
//! entries go first.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

#[derive(Debug, Clone)]
pub struct Cache {
    dir: PathBuf,
    max_bytes: u64,
}

/// Bytes used, per cache folder: counted once, then kept up to date.
static USED: Mutex<Option<HashMap<PathBuf, u64>>> = Mutex::new(None);
static TEMP_ID: AtomicU64 = AtomicU64::new(0);

/// FNV-1a, 64 bits: stable from one run to the next (std's hasher isn't).
pub fn hash(key: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in key.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

impl Cache {
    pub fn new(dir: impl Into<PathBuf>, max_gb: f64) -> Cache {
        Cache { dir: dir.into(), max_bytes: (max_gb.max(0.0) * 1e9) as u64 }
    }

    /// The cache whose folder is in `$var` (size limit in `$var_GB`, else `default_gb`); None
    /// when `$var` isn't set.
    pub fn from_env(var: &str, default_gb: f64) -> Option<Cache> {
        let dir = std::env::var_os(var).filter(|v| !v.is_empty())?;
        let gb = std::env::var(format!("{var}_GB")).ok().and_then(|v| v.parse::<f64>().ok()).unwrap_or(default_gb);
        Some(Cache::new(PathBuf::from(dir), gb))
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn path(&self, key: &str) -> PathBuf {
        let h = hash(key);
        self.dir.join(format!("{:02x}", h >> 56)).join(format!("{h:016x}.bin"))
    }

    fn age(p: &Path) -> Option<Duration> {
        let m = std::fs::metadata(p).ok()?.modified().ok()?;
        Some(SystemTime::now().duration_since(m).unwrap_or_default())
    }

    /// The entry for `key` if it is younger than `max_age` (None: any age).
    pub fn get(&self, key: &str, max_age: Option<Duration>) -> Option<Vec<u8>> {
        let p = self.path(key);
        if let Some(max) = max_age {
            if Cache::age(&p)? > max {
                return None;
            }
        }
        std::fs::read(&p).ok()
    }

    /// The entry for `key` whatever its age, if younger than `max_age`: for when the source
    /// can't be reached.
    pub fn stale(&self, key: &str, max_age: Duration) -> Option<Vec<u8>> {
        self.get(key, Some(max_age))
    }

    /// Keep `data` under `key` (written whole, then renamed into place).
    pub fn put(&self, key: &str, data: &[u8]) -> std::io::Result<()> {
        let p = self.path(key);
        if let Some(d) = p.parent() {
            std::fs::create_dir_all(d)?;
        }
        // counted before the write, so the first count doesn't include this entry
        let _ = self.used();
        let old = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        let tmp = p.with_extension(format!("{}.{}.part", std::process::id(), TEMP_ID.fetch_add(1, Ordering::Relaxed)));
        std::fs::write(&tmp, data)?;
        std::fs::rename(&tmp, &p)?;
        self.account(data.len() as u64, old);
        Ok(())
    }

    /// Fetch through the cache: a fresh entry if there is one, else `fetch()` (kept), else an
    /// entry up to `stale_for` old when the fetch fails.
    pub fn through<E>(&self, key: &str, fresh_for: Option<Duration>, stale_for: Duration, fetch: impl FnOnce() -> Result<Vec<u8>, E>) -> Result<Vec<u8>, E> {
        if let Some(b) = self.get(key, fresh_for) {
            return Ok(b);
        }
        match fetch() {
            Ok(b) => {
                let _ = self.put(key, &b);
                Ok(b)
            }
            Err(e) => self.stale(key, stale_for).ok_or(e),
        }
    }

    fn scan(&self) -> Vec<(SystemTime, u64, PathBuf)> {
        let mut out = Vec::new();
        for sub in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            for e in std::fs::read_dir(sub.path()).into_iter().flatten().flatten() {
                if let Ok(m) = e.metadata() {
                    if m.is_file() {
                        out.push((m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len(), e.path()));
                    }
                }
            }
        }
        out
    }

    /// Bytes in the cache now.
    pub fn used(&self) -> u64 {
        let mut g = USED.lock().unwrap_or_else(|p| p.into_inner());
        let m = g.get_or_insert_with(HashMap::new);
        *m.entry(self.dir.clone()).or_insert_with(|| self.scan().iter().map(|e| e.1).sum())
    }

    fn account(&self, added: u64, replaced: u64) {
        let over = {
            let mut g = USED.lock().unwrap_or_else(|p| p.into_inner());
            let m = g.get_or_insert_with(HashMap::new);
            let u = m.entry(self.dir.clone()).or_insert_with(|| self.scan().iter().map(|e| e.1).sum());
            *u = u.saturating_add(added).saturating_sub(replaced);
            *u > self.max_bytes
        };
        if over {
            self.trim();
        }
    }

    /// Delete the oldest entries until the cache is at 90 % of its limit.
    pub fn trim(&self) {
        let mut all = self.scan();
        all.sort_by_key(|e| e.0);
        let mut used: u64 = all.iter().map(|e| e.1).sum();
        let target = self.max_bytes / 10 * 9;
        for (_, len, p) in all {
            if used <= target {
                break;
            }
            if std::fs::remove_file(&p).is_ok() {
                used -= len;
            }
        }
        let mut g = USED.lock().unwrap_or_else(|p| p.into_inner());
        g.get_or_insert_with(HashMap::new).insert(self.dir.clone(), used);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_refreshes_and_trims() {
        let dir = std::env::temp_dir().join(format!("diskcache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let c = Cache::new(&dir, 0.000_002); // 2 kB
        assert!(c.get("a", None).is_none());
        c.put("a", &[1u8; 800]).unwrap();
        assert_eq!(c.get("a", None).unwrap().len(), 800);
        assert!(c.get("a", Some(Duration::from_secs(60))).is_some());
        // a failed fetch falls back on what is there
        let r: Result<Vec<u8>, &str> = c.through("a", Some(Duration::ZERO), Duration::from_secs(60), || Err("down"));
        assert_eq!(r.unwrap().len(), 800);
        let r: Result<Vec<u8>, &str> = c.through("b", None, Duration::from_secs(60), || Err("down"));
        assert_eq!(r.unwrap_err(), "down");
        // over the limit: the oldest goes
        std::thread::sleep(Duration::from_millis(20));
        c.put("b", &[2u8; 800]).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        c.put("c", &[3u8; 800]).unwrap();
        assert!(c.get("a", None).is_none(), "oldest trimmed");
        assert!(c.get("c", None).is_some());
        assert!(c.used() <= 1800);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
