//! Voyages: what the Record button records, kept together.
//!
//! A voyage has a name and notes and holds, for each day it was recorded on:
//! - the track (the library's track recorder: one track a day, named "<voyage> · 29 Nov"),
//! - the instruments every 10 s (`instruments-YYYY-MM-DD.csv`),
//! - the events (`events.jsonl`: recording started and stopped, an entry every hour on the hour,
//!   marks dropped, alarms, MOB),
//! - optionally the AIS targets near the boat every 30 s (`ais-YYYY-MM-DD.csv`),
//! - optionally every NMEA sentence as it arrived (`nmea-YYYY-MM-DD.log`), for diagnostics.
//!
//! The streams switched on are recorded while recording is on; one click on Record starts or
//! stops them all. Own soundings are not part of it: they have their own button and database.
//! Days are local days. Everything is under `<library>/voyages/<id>/`.

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::{chrono_now, lib, rec_begin_named, rec_flush, rec_stop_quiet, rec_track_id};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Streams {
    pub track: bool,
    pub instruments: bool,
    pub events: bool,
    pub ais: bool,
    pub nmea: bool,
}
impl Default for Streams {
    fn default() -> Self {
        Self { track: true, instruments: true, events: true, ais: false, nmea: false }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Voyage {
    pub id: String,
    pub name: String,
    pub notes: String,
    /// When it was started, and when it was last recorded (Unix s).
    pub created: i64,
    pub last: i64,
    /// The track of each day, in order.
    pub tracks: Vec<String>,
    /// When recording was on: [start, end] (end 0 while it is on).
    pub intervals: Vec<[i64; 2]>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct State {
    on: bool,
    current: Option<String>,
    streams: Streams,
}

struct Active {
    voyage: Voyage,
    day: String,
    instr_at: i64,
    ais_at: i64,
    hour_at: i64,
    saved_at: i64,
}

static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);
static STATE: Mutex<Option<State>> = Mutex::new(None);
/// Raw NMEA to the voyage: checked for every sentence, so an atomic.
static NMEA_ON: AtomicBool = AtomicBool::new(false);
/// When the boat's data last arrived (Unix s): recording with nothing arriving is a caution.
static LAST_DATA: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static NMEA_OUT: Mutex<Option<(String, std::io::BufWriter<std::fs::File>)>> = Mutex::new(None);
/// Hours since the voyage was last recorded, when recording was carried on at start-up.
static RESUMED_AFTER: Mutex<Option<f64>> = Mutex::new(None);

fn root() -> Result<PathBuf, String> {
    let d = lib()?.dir().join("voyages");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}
fn vdir(id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || id.contains(['/', '\\', '.']) {
        return Err("bad voyage id".into());
    }
    let d = root()?.join(id);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}
fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn state() -> State {
    let mut g = STATE.lock().unwrap_or_else(|e| e.into_inner());
    if g.is_none() {
        *g = Some(root().ok().and_then(|d| std::fs::read_to_string(d.join("state.json")).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default());
    }
    g.clone().unwrap_or_default()
}
fn set_state(f: impl FnOnce(&mut State)) {
    let mut g = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = g.clone().unwrap_or_default();
    f(&mut s);
    if let Ok(d) = root() {
        let _ = std::fs::write(d.join("state.json"), serde_json::to_string_pretty(&s).unwrap_or_default());
    }
    NMEA_ON.store(s.on && s.streams.nmea, Ordering::Relaxed);
    *g = Some(s);
}

fn load(id: &str) -> Result<Voyage, String> {
    let p = vdir(id)?.join("voyage.json");
    serde_json::from_str(&std::fs::read_to_string(p).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
fn store(v: &Voyage) -> Result<(), String> {
    std::fs::write(vdir(&v.id)?.join("voyage.json"), serde_json::to_string_pretty(v).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

fn track_name(v: &Voyage) -> String {
    format!("{} · {}", v.name, chrono::Local::now().format("%d %b"))
}

/// Start (or carry on) today's track for the voyage.
fn begin_track(v: &mut Voyage) {
    // today's track of this voyage carries on; otherwise a new one
    let resume = v.tracks.last().filter(|id| lib().ok().and_then(|l| l.track(id).ok()).and_then(|t| t.stats.start).is_some_and(|s| local_day(s) == today()));
    match rec_begin_named(resume.map(String::as_str), &track_name(v)) {
        Ok(sum) => {
            if !v.tracks.contains(&sum.id) {
                v.tracks.push(sum.id);
            }
        }
        Err(e) => eprintln!("voyage track: {e}"),
    }
}
fn local_day(t: i64) -> String {
    chrono::DateTime::from_timestamp(t, 0).map(|d| d.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string()).unwrap_or_default()
}

fn event(v: &Voyage, kind: &str, text: &str, lat: Option<f64>, lon: Option<f64>) {
    if !state().streams.events {
        return;
    }
    let line = serde_json::json!({ "t": chrono_now(), "kind": kind, "text": text, "lat": lat, "lon": lon });
    if let Ok(d) = vdir(&v.id) {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(d.join("events.jsonl")) {
            let _ = writeln!(f, "{line}");
        }
    }
}

fn open_nmea(id: &str) {
    let mut g = NMEA_OUT.lock().unwrap_or_else(|e| e.into_inner());
    let day = today();
    if g.as_ref().is_some_and(|(d, _)| *d == day) {
        return;
    }
    *g = vdir(id)
        .ok()
        .and_then(|d| std::fs::OpenOptions::new().create(true).append(true).open(d.join(format!("nmea-{day}.log"))).ok())
        .map(|f| (day, std::io::BufWriter::new(f)));
}
fn close_nmea() {
    if let Some((_, mut w)) = NMEA_OUT.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = w.flush();
    }
}

/// Every NMEA 0183 sentence as it arrives (nmea.rs), when the voyage records them.
pub(crate) fn raw(source: &str, line: &str) {
    if !NMEA_ON.load(Ordering::Relaxed) {
        return;
    }
    if let Some((_, w)) = NMEA_OUT.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        let _ = writeln!(w, "{} [{}] {}", chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ"), source, line.trim_end());
    }
}

fn start_inner(app: &tauri::AppHandle, mut v: Voyage, why: &str) -> Result<(), String> {
    stop_inner(app, None);
    let now = chrono_now();
    let st = state();
    if st.streams.track {
        begin_track(&mut v);
    }
    v.intervals.push([now, 0]);
    v.last = now;
    store(&v)?;
    event(&v, "start", why, None, None);
    if st.streams.nmea {
        open_nmea(&v.id);
    }
    set_state(|s| {
        s.on = true;
        s.current = Some(v.id.clone());
    });
    *ACTIVE.lock().unwrap_or_else(|e| e.into_inner()) =
        Some(Active { voyage: v, day: today(), instr_at: 0, ais_at: 0, hour_at: now - now % 3600, saved_at: now });
    let _ = app.emit("voyage", status_value());
    Ok(())
}

fn stop_inner(app: &tauri::AppHandle, why: Option<&str>) {
    let taken = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(mut a) = taken {
        let now = chrono_now();
        if let Some(i) = a.voyage.intervals.last_mut().filter(|i| i[1] == 0) {
            i[1] = now;
        }
        a.voyage.last = now;
        if let Some(why) = why {
            event(&a.voyage, "stop", why, None, None);
        }
        let _ = store(&a.voyage);
        rec_stop_quiet();
        close_nmea();
        if why.is_some() {
            set_state(|s| s.on = false);
            let _ = app.emit("voyage", status_value());
        }
    }
}

fn new_voyage(name: Option<String>) -> Result<Voyage, String> {
    let now = chrono_now();
    let id = format!("v{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    let name = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).unwrap_or_else(|| format!("Voyage {}", chrono::Local::now().format("%d %b %Y")));
    let v = Voyage { id, name, created: now, last: now, ..Default::default() };
    store(&v)?;
    Ok(v)
}

/// The boat's state as it arrives (from the track recorder's hook): instruments, AIS, the hourly
/// entry, a new track at midnight.
pub(crate) fn on_vessel(app: &tauri::AppHandle, s: &signalk::VesselState) {
    let now = chrono_now();
    LAST_DATA.store(now, Ordering::Relaxed);
    let mut g = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    let Some(a) = g.as_mut() else { return };
    let st = state();
    // a new day: a new track, and new files
    let day = today();
    if day != a.day {
        a.day = day;
        if st.streams.track {
            rec_flush();
            let mut v = a.voyage.clone();
            drop(g);
            begin_track(&mut v);
            g = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
            let Some(a2) = g.as_mut() else { return };
            a2.voyage.tracks = v.tracks;
            let _ = store(&a2.voyage);
        }
        if st.streams.nmea {
            close_nmea();
            if let Some(a) = g.as_ref() {
                open_nmea(&a.voyage.id);
            }
        }
    }
    let Some(a) = g.as_mut() else { return };
    a.voyage.last = now;
    let id = a.voyage.id.clone();
    if st.streams.instruments && now - a.instr_at >= 10 {
        a.instr_at = now;
        instruments_row(&id, now, s);
    }
    if st.streams.ais && now - a.ais_at >= 30 {
        a.ais_at = now;
        ais_rows(&id, now, s);
    }
    if st.streams.events && now - a.hour_at >= 3600 {
        a.hour_at = now - now % 3600;
        let text = hourly(s);
        event(&a.voyage, "log", &text, s.lat, s.lon);
    }
    if now - a.saved_at >= 60 {
        a.saved_at = now;
        let _ = store(&a.voyage);
        if let Some((_, w)) = NMEA_OUT.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            let _ = w.flush();
        }
    }
    let _ = app;
}

const INSTR_HEAD: &str = "time_utc,lat,lon,hdg_t,cog_t,sog_kn,stw_kn,depth_m,aws_kn,awa_deg,tws_kn,twa_deg,twd_t,heel_deg,pitch_deg,rudder_deg,rot_deg_min,pressure_hpa,air_temp_c,water_temp_c,humidity_pct,battery_v,rpm,log_nm,trip_nm,sats,hdop";
fn instruments_row(id: &str, now: i64, s: &signalk::VesselState) {
    append_csv(id, &format!("instruments-{}.csv", today()), INSTR_HEAD, &instruments_line(now, s));
}
fn instruments_line(now: i64, s: &signalk::VesselState) -> String {
    let f = |x: Option<f64>, d: usize| x.map(|x| format!("{x:.d$}")).unwrap_or_default();
    let depth = s.depth_surface.or(s.depth);
    let t = chrono::DateTime::from_timestamp(now, 0).map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string()).unwrap_or_default();
    [
        t,
        f(s.lat, 6),
        f(s.lon, 6),
        f(s.heading, 1),
        f(s.cog, 1),
        f(s.sog, 2),
        f(s.stw, 2),
        f(depth, 1),
        f(s.aws, 1),
        f(s.awa, 0),
        f(s.tws, 1),
        f(s.twa, 0),
        f(s.twd, 0),
        f(s.heel, 1),
        f(s.pitch, 1),
        f(s.rudder, 1),
        f(s.rot, 0),
        f(s.pressure, 1),
        f(s.air_temp, 1),
        f(s.water_temp, 2),
        f(s.humidity, 0),
        f(s.battery_v, 2),
        f(s.rpm, 0),
        f(s.log, 2),
        f(s.trip, 2),
        f(s.sats, 0),
        f(s.hdop, 1),
    ]
    .join(",")
}

fn ais_rows(id: &str, now: i64, s: &signalk::VesselState) {
    let (Some(lat), Some(lon)) = (s.lat, s.lon) else { return };
    let mut rows = String::new();
    for t in crate::live::ais_targets() {
        let (Some(tl), Some(tn)) = (t.lat, t.lon) else { continue };
        // fresh positions near the boat only (an online feed can cover a whole coast)
        let dx = (tn - lon) * lat.to_radians().cos() * 60.0;
        let dy = (tl - lat) * 60.0;
        if t.last_pos.is_none_or(|p| now - p > 60) || dx.hypot(dy) > 30.0 {
            continue;
        }
        let f = |x: Option<f64>, d: usize| x.map(|x| format!("{x:.d$}")).unwrap_or_default();
        let name = t.name.clone().unwrap_or_default().replace([',', '"'], " ");
        let when = chrono::DateTime::from_timestamp(t.last_pos.unwrap_or(now), 0).map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string()).unwrap_or_default();
        rows.push_str(&format!(
            "{when},{},{name},{tl:.6},{tn:.6},{},{},{},{}\n",
            t.mmsi,
            f(t.cog, 1),
            f(t.sog, 1),
            f(t.heading, 0),
            t.status.map(|x| x.to_string()).unwrap_or_default()
        ));
    }
    if !rows.is_empty() {
        append_csv(id, &format!("ais-{}.csv", today()), "time_utc,mmsi,name,lat,lon,cog_t,sog_kn,hdg_t,status", rows.trim_end());
    }
}

fn append_csv(id: &str, file: &str, head: &str, rows: &str) {
    let Ok(d) = vdir(id) else { return };
    let p = d.join(file);
    let fresh = !p.exists();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&p) {
        if fresh {
            let _ = writeln!(f, "{head}");
        }
        let _ = writeln!(f, "{rows}");
    }
}

/// The hour's log entry, in words.
fn hourly(s: &signalk::VesselState) -> String {
    let mut parts = Vec::new();
    if let (Some(c), Some(v)) = (s.cog, s.sog) {
        parts.push(format!("COG {c:03.0}°T SOG {v:.1} kn"));
    }
    if let Some(h) = s.heading {
        parts.push(format!("HDG {h:03.0}°T"));
    }
    if let (Some(w), Some(d)) = (s.tws, s.twd) {
        parts.push(format!("wind {d:03.0}°T {w:.0} kn"));
    }
    if let Some(p) = s.pressure {
        parts.push(format!("{p:.0} hPa"));
    }
    if let Some(d) = s.depth_surface.or(s.depth) {
        parts.push(format!("depth {d:.1} m"));
    }
    if let Some(l) = s.log {
        parts.push(format!("log {l:.1} NM"));
    }
    parts.join(", ")
}

// ---------- start-up ----------

/// Carry on recording if it was on when the app closed (the same voyage: a new day starts its
/// own track). The page asks whether to carry on or start a new voyage if it has been long.
pub(crate) fn resume(app: &tauri::AppHandle) {
    // from before voyages: the track recorder was on when the app closed
    if root().is_ok_and(|d| !d.join("state.json").exists()) {
        let was_on = lib()
            .ok()
            .and_then(|l| std::fs::read_to_string(l.dir().join("recorder.json")).ok())
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .is_some_and(|v| v["on"].as_bool() == Some(true));
        set_state(|s| s.on = false);
        if was_on {
            if let Ok(v) = new_voyage(None) {
                let _ = start_inner(app, v, "Recording carried on when TweedPlot started");
            }
            return;
        }
    }
    let st = state();
    NMEA_ON.store(st.on && st.streams.nmea, Ordering::Relaxed);
    if !st.on {
        return;
    }
    let Some(v) = st.current.as_deref().and_then(|id| load(id).ok()) else {
        set_state(|s| s.on = false);
        return;
    };
    let idle_h = (chrono_now() - v.last) as f64 / 3600.0;
    *RESUMED_AFTER.lock().unwrap_or_else(|e| e.into_inner()) = (idle_h >= IDLE_ASK_H).then_some(idle_h);
    if let Err(e) = start_inner(app, v, "Recording carried on when TweedPlot started") {
        eprintln!("voyage: {e}");
    }
}

/// Starting after this long since the last recording asks: carry on, or a new voyage?
pub(crate) const IDLE_ASK_H: f64 = 6.0;

/// Stop before the app closes (the interval ends; recording carries on at the next start).
pub(crate) fn shutdown() {
    let taken = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(mut a) = taken {
        let now = chrono_now();
        if let Some(i) = a.voyage.intervals.last_mut().filter(|i| i[1] == 0) {
            i[1] = now;
        }
        a.voyage.last = now;
        let _ = store(&a.voyage);
    }
    rec_flush();
    close_nmea();
}

// ---------- commands ----------

#[derive(Serialize)]
struct Summary {
    id: String,
    name: String,
    notes: String,
    created: i64,
    last: i64,
    days: usize,
    distance_nm: f64,
    hours: f64,
    tracks: Vec<String>,
    files: Vec<(String, u64)>,
}
fn summary(v: &Voyage) -> Summary {
    let tracks = lib().ok().and_then(|l| l.tracks().ok()).unwrap_or_default();
    let distance_nm = tracks.iter().filter(|t| v.tracks.contains(&t.id)).map(|t| t.stats.distance_nm).sum();
    let now = chrono_now();
    let hours = v.intervals.iter().map(|i| ((if i[1] == 0 { now } else { i[1] }) - i[0]).max(0) as f64 / 3600.0).sum();
    let mut files: Vec<(String, u64)> = vdir(&v.id)
        .ok()
        .and_then(|d| std::fs::read_dir(d).ok())
        .map(|r| {
            r.flatten()
                .filter_map(|e| Some((e.file_name().to_string_lossy().to_string(), e.metadata().ok()?.len())))
                .filter(|(n, _)| n != "voyage.json")
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    let mut days: Vec<String> = v.intervals.iter().map(|i| local_day(i[0])).collect();
    days.dedup();
    Summary {
        id: v.id.clone(),
        name: v.name.clone(),
        notes: v.notes.clone(),
        created: v.created,
        last: v.last,
        days: days.len(),
        distance_nm,
        hours,
        tracks: v.tracks.clone(),
        files,
    }
}

fn status_value() -> serde_json::Value {
    let st = state();
    let cur =
        ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|a| a.voyage.clone()).or_else(|| st.current.as_deref().and_then(|id| load(id).ok()));
    serde_json::json!({
        "on": st.on,
        "streams": st.streams,
        "voyage": cur.as_ref().map(summary),
        "idleHours": cur.as_ref().map(|v| (chrono_now() - v.last) as f64 / 3600.0),
        "askAfterHours": IDLE_ASK_H,
        "resumedAfter": *RESUMED_AFTER.lock().unwrap_or_else(|e| e.into_inner()),
        "track": rec_track_id(),
        "lastData": Some(LAST_DATA.load(Ordering::Relaxed)).filter(|t| *t > 0),
        "now": chrono_now(),
    })
}

#[tauri::command(async)]
pub(crate) fn voyage_status() -> serde_json::Value {
    status_value()
}

/// Start recording. `voyage`: "new" (with `name`), the id of a voyage to carry on, or empty for
/// the current one (a new one if there is none).
#[tauri::command]
pub(crate) fn voyage_start(app: tauri::AppHandle, voyage: Option<String>, name: Option<String>) -> Result<serde_json::Value, String> {
    *RESUMED_AFTER.lock().unwrap_or_else(|e| e.into_inner()) = None;
    let want = voyage.unwrap_or_default();
    let v = if want == "new" {
        new_voyage(name)?
    } else {
        let id = if want.is_empty() { state().current.unwrap_or_default() } else { want };
        match load(&id) {
            Ok(v) => v,
            Err(_) => new_voyage(name)?,
        }
    };
    start_inner(&app, v, "Recording started")?;
    Ok(status_value())
}

#[tauri::command]
pub(crate) fn voyage_stop(app: tauri::AppHandle) -> serde_json::Value {
    stop_inner(&app, Some("Recording stopped"));
    *RESUMED_AFTER.lock().unwrap_or_else(|e| e.into_inner()) = None;
    status_value()
}

/// What Record records; a stream switched while recording starts or stops at once.
#[tauri::command(async)]
pub(crate) fn voyage_streams(app: tauri::AppHandle, streams: Streams) -> serde_json::Value {
    let before = state().streams;
    set_state(|s| s.streams = streams.clone());
    let mut g = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(a) = g.as_mut() {
        if streams.track && !before.track {
            let mut v = a.voyage.clone();
            drop(g);
            begin_track(&mut v);
            g = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(a) = g.as_mut() {
                a.voyage.tracks = v.tracks;
                let _ = store(&a.voyage);
            }
        } else if !streams.track && before.track {
            rec_stop_quiet();
        }
        if let Some(a) = g.as_ref() {
            if streams.nmea && !before.nmea {
                open_nmea(&a.voyage.id);
            }
        }
        if !streams.nmea && before.nmea {
            close_nmea();
        }
    }
    drop(g);
    let _ = app.emit("voyage", status_value());
    status_value()
}

#[tauri::command(async)]
pub(crate) fn voyages_list() -> Result<Vec<serde_json::Value>, String> {
    rec_flush();
    let mut out: Vec<Voyage> = std::fs::read_dir(root()?)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| load(&e.file_name().to_string_lossy()).ok())
        .collect();
    out.sort_by_key(|v| -v.last);
    Ok(out.iter().map(|v| serde_json::to_value(summary(v)).unwrap_or_default()).collect())
}

#[tauri::command(async)]
pub(crate) fn voyage_update(app: tauri::AppHandle, id: String, name: String, notes: String) -> Result<(), String> {
    let mut g = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    let mut v = match g.as_mut().filter(|a| a.voyage.id == id) {
        Some(a) => {
            a.voyage.name = name.trim().to_string();
            a.voyage.notes = notes.clone();
            a.voyage.clone()
        }
        None => load(&id)?,
    };
    drop(g);
    if !name.trim().is_empty() {
        v.name = name.trim().to_string();
    }
    v.notes = notes;
    store(&v)?;
    let _ = app.emit("voyage", status_value());
    Ok(())
}

/// Delete a voyage (not the one recording); `with_tracks` deletes its tracks from the library too.
#[tauri::command(async)]
pub(crate) fn voyage_delete(id: String, with_tracks: bool) -> Result<(), String> {
    if ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|a| a.voyage.id == id) {
        return Err("This voyage is being recorded: stop recording first.".into());
    }
    let v = load(&id)?;
    if with_tracks {
        let l = lib()?;
        for t in &v.tracks {
            let _ = l.delete_track(t);
        }
    }
    std::fs::remove_dir_all(vdir(&id)?).map_err(|e| e.to_string())?;
    if state().current.as_deref() == Some(id.as_str()) {
        set_state(|s| s.current = None);
    }
    Ok(())
}

/// Open a voyage's folder in the file manager.
#[tauri::command(async)]
pub(crate) fn voyage_open(id: String) -> Result<(), String> {
    let p = vdir(&id)?;
    #[cfg(windows)]
    let prog = "explorer";
    #[cfg(target_os = "macos")]
    let prog = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let prog = "xdg-open";
    std::process::Command::new(prog).arg(&p).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// An event from the page (MOB, an alarm): written to the voyage being recorded, if any.
#[tauri::command(async)]
pub(crate) fn voyage_event(kind: String, text: String, lat: Option<f64>, lon: Option<f64>) {
    if let Some(a) = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        event(&a.voyage, &kind, &text, lat, lon);
    }
}

/// A new mark (dropped, an anchor, one placed on the chart) goes in the voyage's events.
pub(crate) fn mark_added(name: &str, lat: f64, lon: f64) {
    if let Some(a) = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        event(&a.voyage, "mark", name, Some(lat), Some(lon));
    }
}

/// The track recorder's old commands (Library › Tracks, a fishing trip) record a voyage too.
pub(crate) fn start_for(app: &tauri::AppHandle, fresh: bool, name: Option<String>) -> Result<(), String> {
    let v = if fresh { new_voyage(name)? } else { state().current.as_deref().and_then(|id| load(id).ok()).map_or_else(|| new_voyage(name), Ok)? };
    start_inner(app, v, "Recording started")
}
pub(crate) fn stop_for(app: &tauri::AppHandle) {
    stop_inner(app, Some("Recording stopped"));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instruments_row_matches_its_header() {
        let s = signalk::VesselState {
            lat: Some(-41.2),
            lon: Some(173.3),
            sog: Some(6.2),
            tws: Some(13.0),
            twd: Some(323.0),
            pressure: Some(1013.2),
            ..Default::default()
        };
        let row = instruments_line(1_795_860_000, &s);
        assert_eq!(row.split(',').count(), INSTR_HEAD.split(',').count());
        assert!(row.starts_with("2026-"));
    }

    #[test]
    fn hourly_entry_in_words() {
        let s = signalk::VesselState { cog: Some(45.0), sog: Some(7.5), tws: Some(13.0), twd: Some(323.0), pressure: Some(1013.2), ..Default::default() };
        assert_eq!(hourly(&s), "COG 045°T SOG 7.5 kn, wind 323°T 13 kn, 1013 hPa");
    }
}
