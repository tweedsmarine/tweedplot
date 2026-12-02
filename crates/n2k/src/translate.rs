//! NMEA 2000 messages into the NMEA 0183 sentences the rest of TweedPlot already understands
//! (and AIS straight into target updates), so the multiplexer, source choice, GPS streams, sky
//! view, NMEA monitor, voyage recording and replay take NMEA 2000 data with no changes.
//!
//! What it deals with beyond a plain translation, all seen on a real bus (an Airmar PB200):
//! - **One device per kind of data** (but GNSS, below). A bus can have several compasses or wind
//!   sensors; the first heard is used until it is quiet for [`STALE`] seconds, then the next one
//!   heard takes over.
//! - **The GPS week rollover.** Older receivers send dates 1024 weeks (19.6 years) back (the PB200
//!   sends April 2007 in December 2026). A date more than a year before the computer's clock is
//!   moved on in 1024-week steps.
//! - **One steady clock for every position sentence.** Position comes at 10 Hz (129025) without a
//!   time, the full fix at 1 Hz (129029) with one: every position sentence is stamped from the last
//!   GNSS time moved on by the time since, never going backwards (a fix stream drops a fix whose
//!   time goes back).
//! - **Magnetic variation from an out-of-date model.** A device that says its variation comes from
//!   WMM2000–2015 (the PB200: WMM2005, 1.3° out at Nelson in 2026) is replaced by WMM2025 at the
//!   boat; a manual figure or WMM2020 and later is kept.
//! - **Every GNSS receiver**, each labelled with a TAG block (`\s:N2K36*hh\…`), so the GPS stream
//!   logic picks the best (or the one pinned) and the others' fixes, satellites and DOPs are left
//!   out, as with two receivers on an NMEA 0183 input. Each has its own clock and state.
//! - **One HDOP per receiver.** Its GGA carries the HDOP from its GNSS DOPs (129539) when it sends
//!   them, so its GGA and GSA agree; otherwise the one in its GNSS position (129029).
//! - **Rate of turn averaged** over [`ROT_WINDOW`] seconds: sensors send it at 10 Hz in coarse
//!   steps (the PB200: 5.8°/min).
//! - **"Not available"** (all ones) in any field leaves that field empty.

use crate::actisense::N2k;
use crate::wmm;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// A device that has gone quiet this long (seconds) gives up its kind of data to another.
pub const STALE: f64 = 5.0;
/// Rate of turn is the mean over this many seconds.
pub const ROT_WINDOW: f64 = 3.0;
/// 1024 weeks, in days: the GPS week rollover.
const ROLLOVER_DAYS: i64 = 7168;
const MS_TO_KN: f64 = 1.943_844_5;
const KELVIN: f64 = 273.15;

/// What one NMEA 2000 message becomes.
#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    /// A complete NMEA 0183 sentence, `$…*hh` (no line end).
    Sentence(String),
    /// An AIS target update.
    Ais(ais::Update),
}

/// The kinds of data a device can be chosen for, as on a plotter's data sources page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Gnss,
    Heading,
    RateOfTurn,
    Attitude,
    Wind,
    Depth,
    SpeedThroughWater,
    Log,
    WaterTemperature,
    AirTemperature,
    Pressure,
    Humidity,
    Rudder,
    Engine,
    Battery,
}

impl Kind {
    pub const ALL: [Kind; 15] = [
        Kind::Gnss,
        Kind::Heading,
        Kind::RateOfTurn,
        Kind::Attitude,
        Kind::Wind,
        Kind::Depth,
        Kind::SpeedThroughWater,
        Kind::Log,
        Kind::WaterTemperature,
        Kind::AirTemperature,
        Kind::Pressure,
        Kind::Humidity,
        Kind::Rudder,
        Kind::Engine,
        Kind::Battery,
    ];

    /// The id saved in settings ("heading", "speedThroughWater" …).
    pub fn id(self) -> &'static str {
        match self {
            Kind::Gnss => "position",
            Kind::Heading => "heading",
            Kind::RateOfTurn => "rateOfTurn",
            Kind::Attitude => "attitude",
            Kind::Wind => "wind",
            Kind::Depth => "depth",
            Kind::SpeedThroughWater => "speedThroughWater",
            Kind::Log => "log",
            Kind::WaterTemperature => "waterTemperature",
            Kind::AirTemperature => "airTemperature",
            Kind::Pressure => "pressure",
            Kind::Humidity => "humidity",
            Kind::Rudder => "rudder",
            Kind::Engine => "engine",
            Kind::Battery => "battery",
        }
    }

    pub fn from_id(id: &str) -> Option<Kind> {
        Kind::ALL.into_iter().find(|k| k.id() == id)
    }

    /// In a list: "heading", "rate of turn" ….
    pub fn label(self) -> &'static str {
        match self {
            Kind::Gnss => "GNSS",
            Kind::Heading => "heading",
            Kind::RateOfTurn => "rate of turn",
            Kind::Attitude => "heel and pitch",
            Kind::Wind => "wind",
            Kind::Depth => "depth",
            Kind::SpeedThroughWater => "speed through water",
            Kind::Log => "log",
            Kind::WaterTemperature => "water temperature",
            Kind::AirTemperature => "air temperature",
            Kind::Pressure => "air pressure",
            Kind::Humidity => "humidity",
            Kind::Rudder => "rudder",
            Kind::Engine => "engine",
            Kind::Battery => "battery",
        }
    }

    /// As a heading: "Position (GNSS)", "Heading" ….
    pub fn title(self) -> &'static str {
        match self {
            Kind::Gnss => "Position (GNSS)",
            Kind::Heading => "Heading",
            Kind::RateOfTurn => "Rate of turn",
            Kind::Attitude => "Heel and pitch",
            Kind::Wind => "Wind",
            Kind::Depth => "Depth",
            Kind::SpeedThroughWater => "Speed through water",
            Kind::Log => "Log",
            Kind::WaterTemperature => "Water temperature",
            Kind::AirTemperature => "Air temperature",
            Kind::Pressure => "Air pressure",
            Kind::Humidity => "Humidity",
            Kind::Rudder => "Rudder",
            Kind::Engine => "Engine (the first)",
            Kind::Battery => "Battery (the first)",
        }
    }
}

/// What the settings page shows of an NMEA 2000 input: the devices, the data each kind of
/// data comes from, and any corrections made.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub devices: Vec<DeviceStatus>,
    pub kinds: Vec<KindStatus>,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStatus {
    /// Its key: "N2K-0F0D4A7B" from its NMEA 2000 NAME (manufacturer and unique number, which
    /// stay the same when its address changes), or "N2K@36" when it hasn't said who it is.
    pub key: String,
    /// The key its data goes out under this session (its GPS stream's key): the same as `key`
    /// unless it said who it is only after its data was in use.
    pub stream: String,
    pub label: String,
    pub address: u8,
    /// Heard in the last STALE seconds.
    pub fresh: bool,
    /// The kinds of data it sends (ids).
    pub kinds: Vec<&'static str>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KindStatus {
    pub kind: &'static str,
    pub title: &'static str,
    /// The devices sending it now (keys).
    pub devices: Vec<String>,
    /// The device chosen for it, if one is.
    pub chosen: Option<String>,
    /// The device in use (not known here for position: the GPS stream logic decides).
    pub in_use: Option<String>,
}

/// A device on the bus, as it names itself.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Device {
    pub src: u8,
    /// Its identity from the address claim: manufacturer code (11 bits) and unique number (21
    /// bits). The same when the device moves to another address.
    pub identity: Option<u32>,
    /// When first heard (steady clock).
    pub first: f64,
    /// The key its data has gone out under this session (kept, so a GPS stream doesn't change
    /// when a device says who it is only after its data is in use).
    pub used_key: Option<String>,
    /// Manufacturer code (from the address claim) and its name when known.
    pub manufacturer: Option<u16>,
    /// The model, from product information (126996), e.g. "PB200 WeatherStation".
    pub model: Option<String>,
    pub serial: Option<String>,
    pub software: Option<String>,
    /// The PGNs heard from it.
    pub pgns: BTreeSet<u32>,
    /// When it was last heard (the caller's steady clock, seconds).
    pub last: f64,
    /// Its own magnetic variation (degrees east) and where it says that comes from (127258's
    /// source: 0 manual, 4 WMM2000 … 8 WMM2020).
    pub variation: Option<f64>,
    pub variation_source: Option<u8>,
}

impl Device {
    /// Its key: from its identity ("N2K-0F0D4A7B"), or its address ("N2K@36") until it has given one.
    pub fn key(&self) -> String {
        match self.identity {
            Some(id) => format!("N2K-{id:08X}"),
            None => format!("N2K@{}", self.src),
        }
    }

    /// "PB200 WeatherStation (Airmar, address 36)".
    /// or "Airmar device (address 36)" before it has sent its product information, or "Address 36".
    pub fn label(&self) -> String {
        let maker = self.manufacturer.and_then(manufacturer_name);
        match (&self.model, maker) {
            (Some(model), Some(m)) => format!("{model} ({m}, address {})", self.src),
            (Some(model), None) => format!("{model} (address {})", self.src),
            (None, Some(m)) => format!("{m} device (address {})", self.src),
            (None, None) => format!("Address {}", self.src),
        }
    }
}

/// Names for the manufacturers most likely on a boat's bus.
pub fn manufacturer_name(code: u16) -> Option<&'static str> {
    Some(match code {
        135 => "Airmar",
        137 => "Maretron",
        140 => "Lowrance",
        147 => "Garmin",
        229 => "Garmin",
        273 => "Actisense",
        275 => "Navico",
        355 => "Mastervolt",
        358 => "Victron",
        381 => "B&G",
        504 => "Vesper",
        1850 => "Teleflex",
        1851 => "Raymarine",
        1853 => "Johnson Outdoors",
        1854 => "Northstar",
        1855 => "Furuno",
        1857 => "Simrad",
        1863 => "Navionics",
        _ => return None,
    })
}

/// Where the variation in the sentences comes from, for the input's status line.
#[derive(Debug, Clone, PartialEq)]
pub enum VariationFrom {
    /// The device's own figure (manual or a current model).
    Device { src: u8 },
    /// WMM2025 at the boat, in place of a device's out-of-date model (its figure, its model year).
    Wmm { replaced: Option<(f64, &'static str)> },
}

/// One GNSS receiver on the bus. Every receiver's sentences are passed on with a TAG block naming
/// it (`\s:N2K36*hh\$GPGGA,…`), so the GPS stream logic (`marine_nmea::fixstreams`) treats each
/// as a receiver of its own: the best in use, or the one the user pins, each with its antenna.
#[derive(Debug, Default)]
struct Gnss {
    /// The last GNSS time (seconds since 1970) and when it came (steady clock).
    base: Option<(f64, f64)>,
    /// The last time put on a position sentence.
    last_stamp: f64,
    /// The last fix method (129029: 0 none, 1 GNSS, 2 DGNSS …) and when.
    method: Option<(u8, f64)>,
    /// When 129029 and 129539 were last heard.
    gnss_at: Option<f64>,
    dops_at: Option<f64>,
    /// The HDOP from 129539 (the dedicated DOP message), when it gives one.
    dops_hdop: Option<f64>,
    cog_sog: Option<(Option<f64>, Option<f64>, f64)>,
    /// Satellites in use (status 2 or 5 in 129540), by talker.
    used: BTreeMap<&'static str, Vec<u16>>,
    /// When last heard.
    last: f64,
}

impl Gnss {
    /// The time for a position sentence: the last GNSS time moved on by the time since, never
    /// earlier than the last one stamped; the computer's clock when there has been no GNSS time.
    fn stamp(&mut self, now: f64, mono: f64) -> f64 {
        let t = match self.base {
            Some((b, m0)) if mono - m0 < 60.0 => b + (mono - m0),
            _ => now,
        };
        // to the hundredth, as written; the same time again is fine, an earlier one is not
        let t = ((t * 100.0).round() / 100.0).max(self.last_stamp);
        self.last_stamp = t;
        t
    }

    /// GLL/RMC status (A valid, V not) and mode letter from the last fix method.
    fn fix_letters(&self, mono: f64) -> (&'static str, &'static str) {
        match self.method.filter(|(_, at)| mono - at < STALE).map(|(m, _)| m) {
            Some(0) => ("V", "N"),
            Some(2 | 4 | 5) => ("A", "D"),
            Some(6) => ("A", "E"),
            Some(7) => ("A", "M"),
            Some(8) => ("A", "S"),
            _ => ("A", "A"),
        }
    }
}

/// A sentence with a TAG block naming the NMEA 2000 device it came from (its key):
/// `\s:N2K-0F0D4A7B*hh\$…*hh`.
fn tagged(key: &str, body: &str) -> String {
    let tag = format!("s:{key}");
    let sum = tag.bytes().fold(0u8, |a, b| a ^ b);
    format!("\\{tag}*{sum:02X}\\{}", sentence(body))
}

/// Turns NMEA 2000 messages into NMEA 0183 sentences and AIS updates. Keep one per NGT-1.
#[derive(Debug)]
pub struct Translator {
    devices: BTreeMap<u8, Device>,
    /// The device in use for each kind of data (key) and when it was last taken.
    chosen: BTreeMap<Kind, (String, f64)>,
    /// When each device last sent each kind of data.
    heard: BTreeMap<(Kind, String), f64>,
    /// The device the user chose for each kind of data (key).
    choices: BTreeMap<Kind, String>,
    /// When the chosen device is quiet, use another (the multiplexer's Automatic failover).
    pub failover: bool,
    /// A device that hasn't given its identity (address claim) is used after this many seconds,
    /// by its address; until then its data waits, so its key doesn't change under a choice.
    pub hold: f64,
    /// The gateway's own unique number (its serial number, as it answers its commands): it is on
    /// the bus too, and isn't asked for its product information.
    pub gateway: Option<u32>,
    /// Changes of device in use (kind, from, to: labels), for the source-changed alarm.
    switches: Vec<(Kind, String, String)>,
    /// PGNs another device asked everyone for (ISO request to 255) that TweedPlot can send.
    requested: BTreeSet<u32>,
    /// Each GNSS receiver's own state, by key (all of them are passed on, each labelled).
    gnss: BTreeMap<String, Gnss>,
    /// The latest GNSS time from any receiver (seconds since 1970) and when (steady clock): the
    /// year for the magnetic model.
    base: Option<(f64, f64)>,
    /// A date has been moved on by the 1024-week rollover.
    pub rollover_corrected: bool,
    /// The latest position from any receiver, for the magnetic model.
    pos: Option<(f64, f64)>,
    rot: VecDeque<(f64, f64)>,
    /// When ground-referenced true wind (130306 reference 0) was last heard.
    wind_true_north_at: Option<f64>,
    /// The variation used last, and from where.
    pub variation_from: Option<VariationFrom>,
    /// When the whole bus was asked to identify itself, and each device asked since (times, last).
    asked_all: Option<f64>,
    asked: BTreeMap<u8, (u8, f64)>,
    /// Messages turned into something / left as they were (unknown or proprietary PGNs).
    pub translated: u64,
    pub skipped: u64,
}

/// A field reader: each getter gives None for "not available" (all ones, and the codes just
/// below it that mean "error" and "reserved") or when the message is too short.
struct R<'a>(&'a [u8]);

impl R<'_> {
    fn u8(&self, o: usize) -> Option<u8> {
        self.0.get(o).copied().filter(|v| *v < 0xFD)
    }
    fn u16(&self, o: usize) -> Option<u16> {
        let b = self.0.get(o..o + 2)?;
        Some(u16::from_le_bytes([b[0], b[1]])).filter(|v| *v < 0xFFFD)
    }
    fn i16(&self, o: usize) -> Option<i16> {
        let b = self.0.get(o..o + 2)?;
        Some(i16::from_le_bytes([b[0], b[1]])).filter(|v| *v < 0x7FFD)
    }
    fn u24(&self, o: usize) -> Option<u32> {
        let b = self.0.get(o..o + 3)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], 0])).filter(|v| *v < 0xFF_FFFD)
    }
    fn u32(&self, o: usize) -> Option<u32> {
        let b = self.0.get(o..o + 4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]])).filter(|v| *v < 0xFFFF_FFFD)
    }
    fn i32(&self, o: usize) -> Option<i32> {
        let b = self.0.get(o..o + 4)?;
        Some(i32::from_le_bytes([b[0], b[1], b[2], b[3]])).filter(|v| *v < 0x7FFF_FFFD)
    }
    fn i64(&self, o: usize) -> Option<i64> {
        let b = self.0.get(o..o + 8)?;
        Some(i64::from_le_bytes(b.try_into().ok()?)).filter(|v| *v < 0x7FFF_FFFF_FFFF_FFFD)
    }
    /// An angle in 1e-4 rad, as degrees 0–360.
    fn bearing(&self, o: usize) -> Option<f64> {
        self.u16(o).map(|v| (f64::from(v) * 1e-4).to_degrees().rem_euclid(360.0))
    }
    /// A signed angle in 1e-4 rad, as degrees.
    fn angle(&self, o: usize) -> Option<f64> {
        self.i16(o).map(|v| (f64::from(v) * 1e-4).to_degrees())
    }
    /// A fixed-length text: NULs, 0xFF, '@' padding and spaces trimmed.
    fn text(&self, o: usize, len: usize) -> Option<String> {
        let b = self.0.get(o..o + len)?;
        let s: String = b.iter().take_while(|c| **c != 0 && **c != 0xFF).map(|c| char::from(*c)).collect();
        let s = s.trim_end_matches(['@', ' ']).trim().to_string();
        (!s.is_empty()).then_some(s)
    }
}

/// `$body*hh`.
fn sentence(body: &str) -> String {
    let sum = body.bytes().fold(0u8, |a, b| a ^ b);
    format!("${body}*{sum:02X}")
}

fn f(v: Option<f64>, decimals: usize) -> String {
    v.map(|v| format!("{v:.decimals$}")).unwrap_or_default()
}

/// Latitude and longitude as NMEA's ddmm.mmmmmm / dddmm.mmmmmm and hemispheres.
fn coords(lat: f64, lon: f64) -> [String; 4] {
    fn dm(v: f64, deg_width: usize) -> String {
        let micro = (v.abs() * 60.0 * 1e6).round() as i64;
        let (deg, min) = (micro / 60_000_000, (micro % 60_000_000) as f64 / 1e6);
        format!("{deg:0deg_width$}{min:09.6}")
    }
    [dm(lat, 2), if lat < 0.0 { "S" } else { "N" }.into(), dm(lon, 3), if lon < 0.0 { "W" } else { "E" }.into()]
}

/// Days since 1970 to (year, month, day) (Howard Hinnant's civil_from_days).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// hhmmss.ss of a moment (seconds since 1970).
fn hms(t: f64) -> String {
    let cs = (t.rem_euclid(86_400.0) * 100.0).round() as i64 % 8_640_000;
    format!("{:02}{:02}{:02}.{:02}", cs / 360_000, cs / 6000 % 60, cs / 100 % 60, cs % 100)
}

/// (dd, mm, yyyy) of a moment.
fn dmy(t: f64) -> (u32, u32, i64) {
    // the day of the time hms() writes (rounded to the hundredth)
    let (y, m, d) = civil_from_days(((t * 100.0).round() / 100.0).div_euclid(86_400.0) as i64);
    (d, m, y)
}

/// A GNSS date (days since 1970) moved on by whole GPS week rollovers when it is more than a
/// year before `now` (seconds since 1970). The second value: it was moved.
pub fn correct_rollover(days: i64, now: f64) -> (i64, bool) {
    let today = now.div_euclid(86_400.0) as i64;
    if days >= today - 365 {
        return (days, false);
    }
    let mut d = days;
    while d + ROLLOVER_DAYS <= today + 2 {
        d += ROLLOVER_DAYS;
    }
    (d, d != days)
}

/// The talker for a satellite number (as NMEA numbers them): GPS and SBAS GP, GLONASS GL,
/// anything else GN (its system then comes from the number).
fn sat_talker(prn: u16) -> &'static str {
    match prn {
        1..=64 => "GP",
        65..=96 => "GL",
        _ => "GN",
    }
}

impl Default for Translator {
    fn default() -> Self {
        Self {
            devices: BTreeMap::new(),
            chosen: BTreeMap::new(),
            heard: BTreeMap::new(),
            choices: BTreeMap::new(),
            failover: true,
            gateway: None,
            hold: 5.0,
            switches: Vec::new(),
            requested: BTreeSet::new(),
            gnss: BTreeMap::new(),
            base: None,
            rollover_corrected: false,
            pos: None,
            rot: VecDeque::new(),
            wind_true_north_at: None,
            variation_from: None,
            asked_all: None,
            asked: BTreeMap::new(),
            translated: 0,
            skipped: 0,
        }
    }
}

impl Translator {
    pub fn new() -> Self {
        Self::default()
    }

    /// The device to use for each kind of data (ids and keys, as saved); any kind not in it is
    /// automatic. Position is not chosen here but by the GPS stream logic.
    pub fn set_choices<'a>(&mut self, choices: impl IntoIterator<Item = (&'a str, &'a str)>) {
        self.choices = choices.into_iter().filter_map(|(k, v)| Some((Kind::from_id(k)?, v.to_owned()))).filter(|(k, _)| *k != Kind::Gnss).collect();
    }

    /// PGNs asked of everyone since last asked, of those TweedPlot sends (the navigation ones:
    /// displays ask for 129285 to show the route and waypoint).
    pub fn take_requested(&mut self) -> BTreeSet<u32> {
        std::mem::take(&mut self.requested)
    }

    /// Changes of the device in use since last asked: (kind, from, to), as device names.
    pub fn take_switches(&mut self) -> Vec<(Kind, String, String)> {
        std::mem::take(&mut self.switches)
    }

    /// The key a device's data goes out under, once it can be used: from its identity, or from
    /// its address after `hold` seconds without one; then the same for the rest of the session.
    fn key_of(&mut self, src: u8, mono: f64) -> Option<String> {
        let hold = self.hold;
        let d = self.devices.get_mut(&src)?;
        if d.used_key.is_none() && (d.identity.is_some() || mono - d.first >= hold) {
            d.used_key = Some(d.key());
        }
        d.used_key.clone()
    }

    /// The device whose data goes out under this key (or whose identity is this key).
    fn device_of(&self, key: &str) -> Option<&Device> {
        self.devices.values().filter(|d| d.used_key.as_deref() == Some(key) || d.key() == key).max_by(|a, b| a.last.total_cmp(&b.last))
    }

    /// A device's name by its key.
    fn label_of(&self, key: &str) -> String {
        self.device_of(key).map_or_else(|| key.to_owned(), Device::label)
    }

    /// A device's lasting key (its identity when known), from the key its data goes out under.
    fn lasting(&self, key: &str) -> String {
        self.device_of(key).map_or_else(|| key.to_owned(), Device::key)
    }

    /// The key a saved choice's data goes out under this session (the GPS stream to pin).
    pub fn stream_for(&self, saved: &str) -> String {
        self.device_of(saved).and_then(|d| d.used_key.clone()).unwrap_or_else(|| saved.to_owned())
    }

    /// For the settings page: the devices, each kind of data's sources, and the notes. Devices
    /// go by their lasting key (what a choice is saved as).
    pub fn status(&self) -> Status {
        let latest = self.devices.values().map(|d| d.last).fold(f64::NEG_INFINITY, f64::max);
        let fresh = |t: f64| latest - t < STALE;
        // the devices now on the bus: the latest address of each identity
        let mut devices: BTreeMap<String, &Device> = BTreeMap::new();
        for d in self.devices.values() {
            let key = d.key();
            if devices.get(&key).is_none_or(|e| e.last < d.last) {
                devices.insert(key, d);
            }
        }
        let sends = |d: &Device, k: Kind| d.used_key.as_ref().is_some_and(|u| self.heard.get(&(k, u.clone())).is_some_and(|t| fresh(*t)));
        let mut list: Vec<DeviceStatus> = devices
            .iter()
            .map(|(key, d)| DeviceStatus {
                key: key.clone(),
                stream: d.used_key.clone().unwrap_or_else(|| key.clone()),
                label: d.label(),
                address: d.src,
                fresh: fresh(d.last),
                kinds: Kind::ALL.into_iter().filter(|k| sends(d, *k)).map(Kind::id).collect(),
            })
            .collect();
        list.sort_by_key(|d| (!d.fresh, d.address));
        let kinds = Kind::ALL
            .into_iter()
            .filter_map(|k| {
                let senders: Vec<String> = devices.iter().filter(|(_, d)| sends(d, k)).map(|(key, _)| key.clone()).collect();
                let chosen = self.choices.get(&k).cloned();
                (!senders.is_empty() || chosen.is_some()).then(|| KindStatus {
                    kind: k.id(),
                    title: k.title(),
                    devices: senders,
                    chosen,
                    in_use: self.chosen.get(&k).filter(|(_, t)| fresh(*t)).map(|(key, _)| self.lasting(key)),
                })
            })
            .collect();
        Status { devices: list, kinds, notes: self.notes() }
    }

    /// The devices heard so far.
    pub fn devices(&self) -> impl Iterator<Item = &Device> {
        self.devices.values()
    }

    /// The device used for each kind of data (and when it was last heard).
    pub fn chosen(&self) -> impl Iterator<Item = (Kind, &str)> + '_ {
        self.chosen.iter().map(|(k, (key, _))| (*k, key.as_str()))
    }

    /// One line per device in use: "PB200 WeatherStation (Airmar, address 36): GNSS, heading, …".
    pub fn summary(&self) -> Vec<String> {
        let status = self.status();
        let mut lines: Vec<String> = status
            .devices
            .iter()
            .filter(|d| d.fresh && !d.kinds.is_empty())
            .map(|d| {
                let kinds: Vec<&str> = d.kinds.iter().filter_map(|k| Kind::from_id(k)).map(Kind::label).collect();
                format!("{}: {}", d.label, kinds.join(", "))
            })
            .collect();
        lines.extend(status.notes);
        lines
    }

    /// Corrections made, for the input's status.
    fn notes(&self) -> Vec<String> {
        let mut lines = Vec::new();
        if self.rollover_corrected {
            lines.push("GNSS date sent 1024 weeks early (GPS week rollover): corrected".into());
        }
        if let Some(VariationFrom::Wmm { replaced: Some((v, model)) }) = &self.variation_from {
            lines.push(format!("Variation from WMM2025, not the device's {model} figure ({:.1}°{})", v.abs(), if *v < 0.0 { "W" } else { "E" }));
        }
        lines
    }

    /// The ISO requests to send now (PGN, destination): at the start, everyone's address claim and
    /// product information; after that, product information from any device heard in the last
    /// STALE seconds that still hasn't named itself, a minute apart and three times at most (some
    /// devices never answer). Call every few seconds.
    pub fn requests(&mut self, mono: f64) -> Vec<(u32, u8)> {
        if self.asked_all.is_none() {
            self.asked_all = Some(mono);
            return vec![(60_928, 255), (126_996, 255)];
        }
        if self.asked_all.is_some_and(|t| mono - t < 10.0) {
            // give everyone time to answer the first
            return Vec::new();
        }
        let mut out = Vec::new();
        let gateway = self.gateway;
        let ours = |d: &Device| gateway.is_some() && d.identity.map(|i| i & 0x1F_FFFF) == gateway;
        for d in self.devices.values().filter(|d| d.model.is_none() && mono - d.last < STALE && !ours(d)) {
            let (times, at) = self.asked.get(&d.src).copied().unwrap_or((0, f64::NEG_INFINITY));
            if times < 3 && mono - at >= 60.0 && out.len() < 4 {
                self.asked.insert(d.src, (times + 1, mono));
                out.push((126_996, d.src));
            }
        }
        out
    }

    /// Use this device for this kind of data? The one the user chose whenever it is heard; when
    /// it is quiet for STALE (and failover is on), or nothing is chosen, the one in use keeps it
    /// until it is quiet, and then the next one heard takes over.
    fn take(&mut self, kind: Kind, src: u8, mono: f64) -> bool {
        let Some(key) = self.key_of(src, mono) else { return false };
        self.heard.insert((kind, key.clone()), mono);
        let fresh = |k: &String| self.heard.get(&(kind, k.clone())).is_some_and(|t| mono - t < STALE);
        let choice = self.choices.get(&kind).map(|c| self.stream_for(c));
        let ok = match choice {
            Some(chosen) if chosen == key => true,
            Some(chosen) if fresh(&chosen) || !self.failover => false,
            _ => !matches!(self.chosen.get(&kind), Some((k, t)) if *k != key && mono - t < STALE),
        };
        if ok {
            if let Some((was, _)) = self.chosen.get(&kind).filter(|(k, _)| *k != key) {
                let from = self.label_of(was);
                self.switches.push((kind, from, self.label_of(&key)));
            }
            self.chosen.insert(kind, (key, mono));
        }
        ok
    }

    /// The GNSS receivers heard: their GPS stream key ("N2K36") and name, for the Connections
    /// settings to name GPS A, B ….
    pub fn gnss_names(&self) -> Vec<(String, String)> {
        self.gnss.keys().map(|key| (key.clone(), self.label_of(key))).collect()
    }

    /// Magnetic variation (degrees east) to use, and remember where it came from.
    fn variation(&mut self, now: f64) -> Option<f64> {
        let device = self
            .chosen
            .get(&Kind::Heading)
            .and_then(|(key, _)| self.device_of(key))
            .filter(|d| d.variation.is_some())
            .or_else(|| self.devices.values().find(|d| d.variation.is_some()))
            .map(|d| (d.src, d.variation.unwrap_or(0.0), d.variation_source));
        let model = |s: Option<u8>| -> Option<&'static str> {
            match s {
                Some(4) => Some("WMM2000"),
                Some(5) => Some("WMM2005"),
                Some(6) => Some("WMM2010"),
                Some(7) => Some("WMM2015"),
                _ => None,
            }
        };
        // a manual figure, or a model from 2020 on, or one that doesn't say (chart, table,
        // calculation) and no position to work it out: the device's own
        if let Some((src, v, source)) = device {
            if model(source).is_none() || self.pos.is_none() {
                self.variation_from = Some(VariationFrom::Device { src });
                return Some(v);
            }
        }
        let (lat, lon) = self.pos?;
        let year = wmm::decimal_year(self.base.map_or(now, |(b, _)| b));
        let v = wmm::variation(lat, lon, year)?;
        self.variation_from = Some(VariationFrom::Wmm { replaced: device.and_then(|(_, dv, s)| model(s).map(|m| (dv, m))) });
        Some(v)
    }

    /// Fold in one message. `now`: the computer's clock (seconds since 1970); `mono`: a steady
    /// clock (seconds), for how long since things were heard.
    pub fn push(&mut self, m: &N2k, now: f64, mono: f64) -> Vec<Out> {
        let mut out = Vec::new();
        let r = R(&m.data);
        let src = m.src;
        {
            let d = self.devices.entry(src).or_insert_with(|| Device { src, first: mono, ..Default::default() });
            d.pgns.insert(m.pgn);
            d.last = mono;
        }
        let s = |out: &mut Vec<Out>, body: String| out.push(Out::Sentence(sentence(&body)));
        match m.pgn {
            // ISO request: the PGN asked for (3 bytes)
            59904 => {
                if let (255, Some(b)) = (m.dst, m.data.get(0..3)) {
                    let pgn = u32::from_le_bytes([b[0], b[1], b[2], 0]);
                    if (129_283..=129_285).contains(&pgn) {
                        self.requested.insert(pgn);
                    }
                }
            }
            // address claim: the NAME, manufacturer code in bits 21–31
            60928 => {
                if m.data.len() >= 8 {
                    let name = u64::from_le_bytes(m.data[..8].try_into().unwrap_or_default());
                    let code = ((name >> 21) & 0x7FF) as u16;
                    let identity = (name & 0xFFFF_FFFF) as u32;
                    if let Some(d) = self.devices.get_mut(&src) {
                        d.manufacturer = Some(code);
                        d.identity = Some(identity);
                    }
                    // the address this device had before (addresses move) is forgotten, so its
                    // name and variation don't stick to whatever claims that address next
                    self.devices.retain(|a, d| *a == src || d.identity != Some(identity));
                }
            }
            // product information: model, software, model version, serial
            126996 => {
                if let Some(d) = self.devices.get_mut(&src) {
                    d.model = r.text(4, 32).or(d.model.take());
                    d.software = r.text(36, 32).or(d.software.take());
                    d.serial = r.text(100, 32).or(d.serial.take());
                }
            }
            // GNSS: every receiver passed on, its sentences labelled with a TAG block
            129025 | 129026 | 129029 | 129033 | 129539 | 129540 | 129044 => {
                self.gnss_pgn(&mut out, m, &r, now, mono);
            }
            // heading: heading, deviation, variation (1e-4 rad), reference (0 true, 1 magnetic)
            127250 => {
                let dev_var = r.angle(5);
                if let (Some(v), Some(d)) = (dev_var, self.devices.get_mut(&src)) {
                    // its own variation (127258 says where from)
                    d.variation = Some(v);
                }
                if !self.take(Kind::Heading, src, mono) {
                    return out;
                }
                let Some(h) = r.bearing(1) else { return out };
                match m.data.get(7).map(|b| b & 3) {
                    Some(0) => s(&mut out, format!("HEHDT,{h:.1},T")),
                    Some(1) => {
                        let dev = r.angle(3);
                        let var = self.variation(now);
                        let ew = |v: Option<f64>| v.map(|v| format!("{:.1},{}", v.abs(), if v < 0.0 { "W" } else { "E" })).unwrap_or_else(|| ",".into());
                        s(&mut out, format!("HCHDG,{h:.1},{},{}", ew(dev), ew(var)));
                    }
                    _ => {}
                }
            }
            // rate of turn (3.125e-8 rad/s), averaged
            127251 => {
                if !self.take(Kind::RateOfTurn, src, mono) {
                    return out;
                }
                let Some(rate) = r.i32(1) else { return out };
                let per_min = (f64::from(rate) * 3.125e-8).to_degrees() * 60.0;
                self.rot.push_back((mono, per_min));
                while self.rot.front().is_some_and(|(t, _)| mono - t > ROT_WINDOW) {
                    self.rot.pop_front();
                }
                let mean = self.rot.iter().map(|(_, v)| v).sum::<f64>() / self.rot.len() as f64;
                s(&mut out, format!("TIROT,{mean:.1},A"));
            }
            // attitude: yaw, pitch, roll (1e-4 rad)
            127257 => {
                if !self.take(Kind::Attitude, src, mono) {
                    return out;
                }
                let mut parts = Vec::new();
                if let Some(p) = r.angle(3) {
                    parts.push(format!("A,{p:.1},D,PTCH"));
                }
                if let Some(roll) = r.angle(5) {
                    parts.push(format!("A,{roll:.1},D,ROLL"));
                }
                if !parts.is_empty() {
                    s(&mut out, format!("YXXDR,{}", parts.join(",")));
                }
            }
            // magnetic variation: source (low 4 bits), age, variation (1e-4 rad)
            127258 => {
                if let Some(d) = self.devices.get_mut(&src) {
                    d.variation_source = m.data.get(1).map(|b| b & 0x0F);
                    if let Some(v) = r.angle(4) {
                        d.variation = Some(v);
                    }
                }
            }
            // wind: speed (0.01 m/s), angle (1e-4 rad), reference (0 true north, 1 magnetic north,
            // 2 apparent, 3 true to the boat, 4 true to the water)
            130306 => {
                if !self.take(Kind::Wind, src, mono) {
                    return out;
                }
                let (Some(speed), Some(angle)) = (r.u16(1).map(|v| f64::from(v) * 0.01), r.bearing(3)) else { return out };
                let kn = speed * MS_TO_KN;
                match m.data.get(5).map(|b| b & 7) {
                    Some(2) => s(&mut out, format!("WIMWV,{angle:.1},R,{kn:.1},N,A")),
                    Some(3 | 4) => s(&mut out, format!("WIMWV,{angle:.1},T,{kn:.1},N,A")),
                    Some(0) => {
                        self.wind_true_north_at = Some(mono);
                        s(&mut out, format!("WIMWD,{angle:.1},T,,M,{kn:.1},N,{speed:.1},M"));
                    }
                    Some(1) if !self.wind_true_north_at.is_some_and(|t| mono - t < STALE) => {
                        if let Some(v) = self.variation(now) {
                            s(&mut out, format!("WIMWD,{:.1},T,{angle:.1},M,{kn:.1},N,{speed:.1},M", (angle + v).rem_euclid(360.0)));
                        }
                    }
                    _ => {}
                }
            }
            // water depth: depth below the transducer (0.01 m), offset (0.001 m: + to the
            // waterline, − to the keel), range (10 m)
            128267 => {
                if !self.take(Kind::Depth, src, mono) {
                    return out;
                }
                let Some(depth) = r.u32(1).map(|d| f64::from(d) * 0.01) else { return out };
                let offset = r.i16(5).map(|o| f64::from(o) * 0.001);
                let range = r.u8(7).map(|x| f64::from(x) * 10.0);
                s(&mut out, format!("SDDPT,{depth:.2},{},{}", f(offset, 3), f(range, 0)));
                let feet = |m: f64| format!("{:.1},f,{m:.2},M,{:.1},F", m / 0.3048, m / 1.8288);
                match offset {
                    Some(o) if o > 0.0 => s(&mut out, format!("SDDBS,{}", feet(depth + o))),
                    Some(o) if o < 0.0 => s(&mut out, format!("SDDBK,{}", feet((depth + o).max(0.0)))),
                    _ => {}
                }
            }
            // speed: through the water (0.01 m/s)
            128259 => {
                if !self.take(Kind::SpeedThroughWater, src, mono) {
                    return out;
                }
                let Some(stw) = r.u16(1).map(|v| f64::from(v) * 0.01) else { return out };
                s(&mut out, format!("VWVHW,,T,,M,{:.2},N,{:.2},K", stw * MS_TO_KN, stw * 3.6));
            }
            // distance log: total and trip (metres)
            128275 => {
                if !self.take(Kind::Log, src, mono) {
                    return out;
                }
                let nm = |o: usize| r.u32(o).map(|v| f64::from(v) / 1852.0);
                let (log, trip) = (nm(6), nm(10));
                if log.is_some() || trip.is_some() {
                    s(&mut out, format!("VWVLW,{},N,{},N", f(log, 2), f(trip, 2)));
                }
            }
            // environment: water temperature, outside air temperature (0.01 K), pressure (hPa)
            130310 => {
                let water = r.u16(1).map(|t| f64::from(t) * 0.01 - KELVIN);
                let air = r.u16(3).map(|t| f64::from(t) * 0.01 - KELVIN);
                let hpa = r.u16(5).map(f64::from);
                self.water(&mut out, src, mono, water);
                self.air(&mut out, src, mono, air, hpa, None);
            }
            // environment: temperature source (bits 0–5: 0 sea, 1 outside), humidity source
            // (bits 6–7: 1 outside), temperature (0.01 K), humidity (0.004 %), pressure (hPa)
            130311 => {
                let Some(&b) = m.data.get(1) else { return out };
                let t = r.u16(2).map(|t| f64::from(t) * 0.01 - KELVIN);
                let humidity = if b >> 6 == 1 { r.i16(4).map(|h| f64::from(h) * 0.004) } else { None };
                let hpa = r.u16(6).map(f64::from);
                match b & 0x3F {
                    0 => {
                        self.water(&mut out, src, mono, t);
                        self.air(&mut out, src, mono, None, hpa, humidity);
                    }
                    1 => self.air(&mut out, src, mono, t, hpa, humidity),
                    _ => self.air(&mut out, src, mono, None, hpa, humidity),
                }
            }
            // temperature (0.01 K) and extended temperature (0.001 K, 3 bytes): instance, source
            130312 | 130316 => {
                let t = if m.pgn == 130312 { r.u16(3).map(|t| f64::from(t) * 0.01 - KELVIN) } else { r.u24(3).map(|t| f64::from(t) * 0.001 - KELVIN) };
                match m.data.get(2) {
                    Some(0) => self.water(&mut out, src, mono, t),
                    Some(1) => self.air(&mut out, src, mono, t, None, None),
                    _ => {}
                }
            }
            // humidity: instance, source (1 outside), humidity (0.004 %)
            130313 => {
                if m.data.get(2) == Some(&1) {
                    self.air(&mut out, src, mono, None, None, r.i16(3).map(|h| f64::from(h) * 0.004));
                }
            }
            // pressure: instance, source (0 atmospheric), pressure (0.1 Pa)
            130314 => {
                if m.data.get(2) == Some(&0) {
                    self.air(&mut out, src, mono, None, r.i32(3).map(|p| f64::from(p) * 0.001), None);
                }
            }
            // rudder: instance, direction order, angle order, position (1e-4 rad, + to starboard)
            127245 => {
                if m.data.first() != Some(&0) || !self.take(Kind::Rudder, src, mono) {
                    return out;
                }
                if let Some(p) = r.angle(4) {
                    s(&mut out, format!("ERRSA,{p:.1},A,,V"));
                }
            }
            // engine, rapid: instance, speed (0.25 rpm); the first engine
            127488 => {
                if m.data.first() != Some(&0) || !self.take(Kind::Engine, src, mono) {
                    return out;
                }
                if let Some(rpm) = r.u16(1).map(|v| f64::from(v) * 0.25) {
                    s(&mut out, format!("ERRPM,E,1,{rpm:.0},,A"));
                }
            }
            // battery: instance, voltage (0.01 V); the first battery
            127508 => {
                if m.data.first() != Some(&0) || !self.take(Kind::Battery, src, mono) {
                    return out;
                }
                if let Some(v) = r.i16(1).map(|v| f64::from(v) * 0.01) {
                    s(&mut out, format!("ERXDR,U,{v:.2},V,BAT0"));
                }
            }
            129038 | 129039 | 129041 | 129794 | 129809 | 129810 => {
                if let Some(u) = ais_update(m.pgn, &r) {
                    out.push(Out::Ais(u));
                }
            }
            _ => {}
        }
        if out.is_empty() {
            self.skipped += 1;
        } else {
            self.translated += 1;
        }
        out
    }

    /// A GNSS PGN from one receiver: its sentences labelled with its TAG block.
    fn gnss_pgn(&mut self, out: &mut Vec<Out>, m: &N2k, r: &R, now: f64, mono: f64) {
        let Some(key) = self.key_of(m.src, mono) else { return };
        self.heard.insert((Kind::Gnss, key.clone()), mono);
        // the magnetic model's variation, worked out before the receiver is borrowed
        let var = if matches!(m.pgn, 129026 | 129029) { self.variation(now) } else { None };
        let g = self.gnss.entry(key.clone()).or_default();
        g.last = mono;
        let mut s = |body: String| out.push(Out::Sentence(tagged(&key, &body)));
        match m.pgn {
            // position, rapid: lat, lon (1e-7°)
            129025 => {
                let (Some(lat), Some(lon)) = (r.i32(0), r.i32(4)) else { return };
                let (lat, lon) = (f64::from(lat) * 1e-7, f64::from(lon) * 1e-7);
                let t = g.stamp(now, mono);
                let (status, mode) = g.fix_letters(mono);
                let [la, ns, lo, ew] = coords(lat, lon);
                s(format!("GPGLL,{la},{ns},{lo},{ew},{},{status},{mode}", hms(t)));
                self.pos = Some((lat, lon));
            }
            // COG and SOG, rapid: reference (0 true, 1 magnetic), COG (1e-4 rad), SOG (0.01 m/s)
            129026 => {
                let reference = m.data.get(1).map(|b| b & 3);
                let mut cog = r.bearing(2);
                let sog = r.u16(4).map(|v| f64::from(v) * 0.01 * MS_TO_KN);
                let mut cog_mag = None;
                if reference == Some(1) {
                    cog_mag = cog;
                    cog = match (cog, var) {
                        (Some(c), Some(v)) => Some((c + v).rem_euclid(360.0)),
                        _ => None,
                    };
                }
                g.cog_sog = Some((cog, sog, mono));
                let mode = g.fix_letters(mono).1;
                s(format!("GPVTG,{},T,{},M,{},N,{},K,{mode}", f(cog, 1), f(cog_mag, 1), f(sog, 2), f(sog.map(|k| k * 1.852), 2)));
            }
            // GNSS position: date, time, lat/lon (1e-16°), altitude, type and method, satellites,
            // HDOP, PDOP, geoidal separation
            129029 => {
                g.gnss_at = Some(mono);
                let method = m.data.get(31).map(|b| b >> 4);
                if let Some(method) = method {
                    g.method = Some((method, mono));
                }
                if let (Some(days), Some(secs)) = (r.u16(1), r.u32(3)) {
                    let (days, moved) = correct_rollover(i64::from(days), now);
                    self.rollover_corrected |= moved;
                    g.base = Some((days as f64 * 86_400.0 + f64::from(secs) * 1e-4, mono));
                    self.base = g.base;
                }
                let pos = match (r.i64(7), r.i64(15)) {
                    (Some(a), Some(b)) if method.is_some_and(|x| x > 0) => Some((a as f64 * 1e-16, b as f64 * 1e-16)),
                    _ => None,
                };
                let t = g.stamp(now, mono);
                let quality = method.filter(|q| *q <= 8).unwrap_or(0);
                let [la, ns, lo, ew] = pos.map(|(a, b)| coords(a, b)).unwrap_or_default();
                let sats = r.u8(33).map(|n| format!("{n:02}")).unwrap_or_default();
                // the dedicated DOP message's HDOP when there is one (so GGA and GSA agree), else this
                let dops = g.dops_at.is_some_and(|t| mono - t < STALE);
                let hdop = if dops && g.dops_hdop.is_some() { g.dops_hdop } else { r.i16(34).map(|h| f64::from(h) * 0.01) };
                let alt = r.i64(23).map(|a| a as f64 * 1e-6);
                let geoid = r.i32(38).map(|x| f64::from(x) * 0.01);
                s(format!(
                    "GPGGA,{},{la},{ns},{lo},{ew},{quality},{sats},{},{},M,{},M,,",
                    hms(t),
                    f(hdop, 2),
                    f(alt, 1),
                    if alt.is_some() { f(geoid.or(Some(0.0)), 1) } else { f(geoid, 1) }
                ));
                // RMC: date, and COG/SOG from 129026 when recent
                let (status, mode) = g.fix_letters(mono);
                let (cog, sog) = match g.cog_sog {
                    Some((c, v, at)) if mono - at < 3.0 => (c, v),
                    _ => (None, None),
                };
                let (d, mo, y) = dmy(t);
                let var_text = var.map(|v| format!("{:.1},{}", v.abs(), if v < 0.0 { "W" } else { "E" })).unwrap_or_else(|| ",".into());
                s(format!("GPRMC,{},{status},{la},{ns},{lo},{ew},{},{},{d:02}{mo:02}{:02},{var_text},{mode}", hms(t), f(sog, 2), f(cog, 1), y.rem_euclid(100)));
                if pos.is_some() {
                    self.pos = pos;
                }
            }
            // time and date (used only without 129029 from the same receiver: its time is better)
            129033 => {
                if g.gnss_at.is_some_and(|t| mono - t < STALE) {
                    return;
                }
                if let (Some(days), Some(secs)) = (r.u16(0), r.u32(2)) {
                    let (days, moved) = correct_rollover(i64::from(days), now);
                    self.rollover_corrected |= moved;
                    let t = days as f64 * 86_400.0 + f64::from(secs) * 1e-4;
                    g.base = Some((t, mono));
                    self.base = g.base;
                    let (d, mo, y) = dmy(t);
                    s(format!("GPZDA,{},{d:02},{mo:02},{y:04},,", hms(t)));
                }
            }
            // GNSS DOPs: modes (desired bits 0–2, actual 3–5), HDOP, VDOP
            129539 => {
                g.dops_at = Some(mono);
                let actual = m.data.get(1).map(|b| (b >> 3) & 7);
                // 1D 0, 2D 1, 3D 2, auto 3: GSA's fix is 2 or 3; anything else is left for GGA to say
                let fix = match actual {
                    Some(1) => "2",
                    Some(2) => "3",
                    _ => "",
                };
                let (hdop, vdop) = (r.i16(2).map(|h| f64::from(h) * 0.01), r.i16(4).map(|v| f64::from(v) * 0.01));
                g.dops_hdop = hdop;
                let talkers: Vec<&'static str> = if g.used.is_empty() { vec!["GP"] } else { g.used.keys().copied().collect() };
                for talker in talkers {
                    let mut prns: Vec<String> = g.used.get(talker).map(|p| p.iter().take(12).map(|n| format!("{n:02}")).collect()).unwrap_or_default();
                    prns.resize(12, String::new());
                    s(format!("{talker}GSA,A,{fix},{},,{},{}", prns.join(","), f(hdop, 2), f(vdop, 2)));
                }
            }
            // satellites in view: count, then 12 bytes each: PRN, elevation, azimuth (1e-4 rad),
            // SNR (0.01 dB), range residual, status (low 4 bits: 2 or 5 used)
            129540 => {
                let n = usize::from(m.data.get(2).copied().unwrap_or(0));
                let mut by: BTreeMap<&'static str, Vec<(u16, Option<f64>, Option<f64>, Option<f64>)>> = BTreeMap::new();
                let mut used: BTreeMap<&'static str, Vec<u16>> = BTreeMap::new();
                for i in 0..n {
                    let o = 3 + i * 12;
                    let Some(prn) = r.u8(o).map(u16::from) else { continue };
                    let talker = sat_talker(prn);
                    let el = r.angle(o + 1);
                    let az = r.bearing(o + 3);
                    let snr = r.u16(o + 5).map(|v| f64::from(v) * 0.01);
                    by.entry(talker).or_default().push((prn, el, az, snr));
                    if matches!(m.data.get(o + 11).map(|b| b & 0x0F), Some(2 | 5)) {
                        used.entry(talker).or_default().push(prn);
                    }
                }
                g.used = used;
                for (talker, sats) in by {
                    let total = sats.len().div_ceil(4);
                    for (k, group) in sats.chunks(4).enumerate() {
                        let mut body = format!("{talker}GSV,{total},{},{:02}", k + 1, sats.len());
                        for (prn, el, az, snr) in group {
                            body.push_str(&format!(
                                ",{prn:02},{},{},{}",
                                f(el.map(|e| e.clamp(-90.0, 90.0).round()), 0),
                                f(az.map(|a| a.round() % 360.0), 0),
                                f(snr.map(f64::round), 0)
                            ));
                        }
                        s(body);
                    }
                }
            }
            // datum: local datum (4 characters), offsets, reference datum
            129044 => {
                if let Some(local) = r.text(0, 4) {
                    let reference = r.text(16, 4).unwrap_or_default();
                    s(format!("GPDTM,{local},,0.0000,N,0.0000,E,0.0,{reference}"));
                }
            }
            _ => {}
        }
    }

    fn water(&mut self, out: &mut Vec<Out>, src: u8, mono: f64, t: Option<f64>) {
        if let Some(t) = t.filter(|t| (-5.0..=45.0).contains(t)) {
            if self.take(Kind::WaterTemperature, src, mono) {
                out.push(Out::Sentence(sentence(&format!("YXMTW,{t:.1},C"))));
            }
        }
    }

    fn air(&mut self, out: &mut Vec<Out>, src: u8, mono: f64, t: Option<f64>, hpa: Option<f64>, humidity: Option<f64>) {
        let mut parts = Vec::new();
        if let Some(t) = t.filter(|t| (-60.0..=70.0).contains(t)) {
            if self.take(Kind::AirTemperature, src, mono) {
                parts.push(format!("C,{t:.1},C,AirTemp"));
            }
        }
        if let Some(p) = hpa.filter(|p| (870.0..=1090.0).contains(p)) {
            if self.take(Kind::Pressure, src, mono) {
                parts.push(format!("P,{:.5},B,Barometer", p / 1000.0));
            }
        }
        if let Some(h) = humidity.filter(|h| (0.0..=100.0).contains(h)) {
            if self.take(Kind::Humidity, src, mono) {
                parts.push(format!("H,{h:.1},P,Humidity"));
            }
        }
        if !parts.is_empty() {
            out.push(Out::Sentence(sentence(&format!("YXXDR,{}", parts.join(",")))));
        }
    }
}

/// An AIS PGN as a target update.
fn ais_update(pgn: u32, r: &R) -> Option<ais::Update> {
    let mmsi = r.u32(1).filter(|m| *m > 0)?;
    let mut u = ais::Update { mmsi, source: "n2k", kind: ais::Kind::from_mmsi(mmsi), ..Default::default() };
    let pos = |o: usize| match (r.i32(o + 4), r.i32(o)) {
        (Some(lat), Some(lon)) => Some((f64::from(lat) * 1e-7, f64::from(lon) * 1e-7)).filter(|(a, b)| a.abs() <= 90.0 && b.abs() <= 180.0),
        _ => None,
    };
    let metres = |o: usize, scale: f64| r.u16(o).map(|v| f64::from(v) * scale);
    let dims = |u: &mut ais::Update, len: Option<f64>, beam: Option<f64>, stbd: Option<f64>, bow: Option<f64>| {
        if let Some(l) = len.filter(|l| *l > 0.0) {
            u.length = Some(l);
            u.from_bow = bow;
        }
        if let Some(b) = beam.filter(|b| *b > 0.0) {
            u.beam = Some(b);
            u.from_centre = stbd.map(|s| b / 2.0 - s);
        }
    };
    match pgn {
        129038 | 129039 => {
            u.pos = pos(5);
            u.cog = r.bearing(14);
            u.sog = r.u16(16).map(|v| f64::from(v) * 0.01 * MS_TO_KN);
            u.heading = r.bearing(21);
            if pgn == 129038 {
                u.rot = r.i16(23).map(|v| (f64::from(v) * 3.125e-5).to_degrees() * 60.0);
                u.status = r.0.get(25).map(|b| b & 0x0F).filter(|s| *s < 15);
                u.class = Some("A");
            } else {
                // unit type: 0 SOTDMA ("B+"), 1 carrier sense
                u.class = Some(if r.0.get(24).is_some_and(|b| (b >> 2) & 1 == 0) { "B+" } else { "B" });
            }
        }
        129794 => {
            u.callsign = r.text(9, 7);
            u.name = r.text(16, 20);
            u.ship_type = r.u8(36).map(u16::from).filter(|t| *t > 0);
            dims(&mut u, metres(37, 0.1), metres(39, 0.1), metres(41, 0.1), metres(43, 0.1));
            u.draught = r.u16(51).map(|d| f64::from(d) * 0.01).filter(|d| *d > 0.0);
            u.destination = r.text(53, 20);
            u.class = Some("A");
        }
        129809 => {
            u.name = r.text(5, 20);
            u.class = Some("B");
        }
        129810 => {
            u.ship_type = r.u8(5).map(u16::from).filter(|t| *t > 0);
            u.callsign = r.text(13, 7);
            dims(&mut u, metres(20, 0.1), metres(22, 0.1), metres(24, 0.1), metres(26, 0.1));
            u.class = Some("B");
        }
        129041 => {
            u.kind = Some(ais::Kind::Aton);
            u.pos = pos(5);
            dims(&mut u, metres(14, 0.1), metres(16, 0.1), metres(18, 0.1), metres(20, 0.1));
            if let Some(&b) = r.0.get(22) {
                u.aton_type = Some(b & 0x1F);
                u.off_position = Some(b >> 5 & 1 == 1);
                u.virtual_aton = Some(b >> 6 & 1 == 1);
            }
            // the name: length (with its two header bytes), encoding (1 ASCII), text
            if let (Some(&len), Some(&1)) = (r.0.get(25), r.0.get(26)) {
                u.name = r.text(27, usize::from(len).saturating_sub(2));
            }
        }
        _ => return None,
    }
    Some(u)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A translator that uses a device's data at once, by its address, without waiting for its
    /// address claim.
    fn tr() -> Translator {
        Translator { hold: 0.0, ..Translator::new() }
    }

    fn msg(pgn: u32, src: u8, data: Vec<u8>) -> N2k {
        N2k { prio: 2, pgn, dst: 255, src, ngt_ms: 0, data }
    }

    fn sentences(out: &[Out]) -> Vec<String> {
        out.iter()
            .filter_map(|o| match o {
                Out::Sentence(s) => Some(s.clone()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn checksum_and_coordinates() {
        assert_eq!(sentence("GPGLL,4916.45,N,12311.12,W,225444,A"), "$GPGLL,4916.45,N,12311.12,W,225444,A*31");
        assert_eq!(coords(-41.263_7, 173.280_1), ["4115.822000".to_string(), "S".into(), "17316.806000".into(), "E".into()]);
        // a minute that rounds up to 60 carries into the degrees
        assert_eq!(coords(10.999_999_999, 0.0)[0], "1100.000000");
    }

    #[test]
    fn rollover_moves_on_whole_weeks() {
        let now = 1_796_092_000.0; // 2026-12-01
                                   // 2007-04-17 is day 13620
        assert_eq!(correct_rollover(13_620, now), (13_620 + 7168, true));
        assert_eq!(correct_rollover(20_788, now), (20_788, false));
        assert_eq!(civil_from_days(20_788), (2026, 12, 1));
    }

    #[test]
    fn times() {
        assert_eq!(hms(1_796_095_571.999), "032612.00");
        assert_eq!(hms(1_796_083_199.996), "000000.00");
        assert_eq!(dmy(1_796_083_199.996), (1, 12, 2026));
    }

    #[test]
    fn stamps_never_go_back() {
        let mut g = Gnss { base: Some((1000.0, 0.0)), ..Default::default() };
        assert_eq!(g.stamp(0.0, 0.5), 1000.5);
        // a new GNSS time a little older than what has been stamped
        g.base = Some((1000.2, 0.6));
        assert_eq!(g.stamp(0.0, 0.6), 1000.5);
        assert_eq!(g.stamp(0.0, 1.0), 1000.6);
    }

    #[test]
    fn one_device_per_kind_until_it_is_quiet() {
        let mut t = tr();
        let wind = |src| msg(130306, src, vec![0, 0x04, 0x04, 0, 0, 0xfa, 0xff, 0xff]);
        assert_eq!(t.push(&wind(36), 0.0, 0.0).len(), 1);
        assert!(t.push(&wind(40), 0.0, 1.0).is_empty());
        assert_eq!(t.push(&wind(36), 0.0, 2.0).len(), 1);
        // 36 quiet for longer than STALE: 40 takes over
        assert_eq!(t.push(&wind(40), 0.0, 8.0).len(), 1);
        assert!(t.push(&wind(36), 0.0, 9.0).is_empty());
    }

    #[test]
    fn not_available_fields_are_left_empty() {
        let mut t = tr();
        // position rapid, all ones
        assert!(t.push(&msg(129025, 36, vec![0xff, 0xff, 0xff, 0x7f, 0xff, 0xff, 0xff, 0x7f]), 0.0, 0.0).is_empty());
        // COG not available, SOG 0.5 m/s
        let s = sentences(&t.push(&msg(129026, 36, vec![1, 0xfc, 0xff, 0xff, 50, 0, 0xff, 0xff]), 0.0, 0.0));
        assert!(s[0].starts_with("\\s:N2K@36*") && s[0].contains("$GPVTG,,T,,M,0.97,N,1.80,K,"), "{s:?}");
    }

    #[test]
    fn heading_magnetic_with_an_old_model_uses_wmm2025() {
        let mut t = tr();
        t.pos = Some((-41.2637, 173.2801));
        // the PB200's variation: 21.795° from WMM2005
        t.push(&msg(127258, 36, vec![0xc6, 0xf5, 0x34, 0x35, 0xdc, 0x0e, 0xff, 0xff]), 1_796_092_000.0, 0.0);
        // heading 0x56b5 (1.2722 rad = 72.9°) magnetic, deviation 0, variation 0x0edc
        let s = sentences(&t.push(&msg(127250, 36, vec![0xd3, 0x35, 0x31, 0, 0, 0xdc, 0x0e, 0xfd]), 1_796_092_000.0, 0.1));
        assert!(s[0].starts_with("$HCHDG,"), "{s:?}");
        assert!(s[0].contains(",0.0,E,23.1,E*"), "{s:?}");
        assert!(t.summary().iter().any(|l| l.contains("WMM2005")), "{:?}", t.summary());
        // a device that says its figure is manual keeps it
        t.push(&msg(127258, 36, vec![0xc6, 0xf0, 0x34, 0x35, 0xdc, 0x0e, 0xff, 0xff]), 1_796_092_000.0, 0.2);
        let s = sentences(&t.push(&msg(127250, 36, vec![0xd3, 0x35, 0x31, 0, 0, 0xdc, 0x0e, 0xfd]), 1_796_092_000.0, 0.3));
        assert!(s[0].contains(",21.8,E*"), "{s:?}");
    }

    #[test]
    fn asks_who_is_there() {
        let mut t = tr();
        assert_eq!(t.requests(0.0), vec![(60_928, 255), (126_996, 255)]);
        let heading = |src| msg(127250, src, vec![0, 0x35, 0x31, 0, 0, 0, 0, 0xfd]);
        t.push(&heading(36), 0.0, 1.0);
        // not before the first has had time
        assert!(t.requests(2.0).is_empty());
        t.push(&heading(36), 0.0, 11.0);
        assert_eq!(t.requests(11.0), vec![(126_996, 36)]);
        t.push(&heading(36), 0.0, 30.0);
        assert!(t.requests(30.0).is_empty());
        // named: no more asking
        let mut info = vec![0x34, 0x08, 0x11, 0x00];
        info.extend_from_slice(b"PB200 WeatherStation");
        info.resize(134, 0xff);
        t.push(&msg(126996, 36, info), 0.0, 75.0);
        assert_eq!(t.devices().next().unwrap().model.as_deref(), Some("PB200 WeatherStation"));
        assert!(t.requests(75.0).is_empty());
        // three times at most for one that never answers
        let mut asked = 0;
        for k in 0..10 {
            let at = 100.0 + f64::from(k) * 61.0;
            t.push(&heading(40), 0.0, at);
            asked += t.requests(at).len();
        }
        assert_eq!(asked, 3);
    }

    #[test]
    fn every_gnss_receiver_is_passed_on_labelled() {
        let mut t = tr();
        let rapid = |src, lat: i32| {
            let mut d = lat.to_le_bytes().to_vec();
            d.extend_from_slice(&1_732_801_000i32.to_le_bytes());
            msg(129025, src, d)
        };
        let a = sentences(&t.push(&rapid(36, -412_637_000), 1_796_092_000.0, 0.0));
        let b = sentences(&t.push(&rapid(3, -412_638_000), 1_796_092_000.0, 0.05));
        assert!(a[0].starts_with("\\s:N2K@36*") && a[0].contains("$GPGLL,4115.822000,S,"), "{a:?}");
        assert!(b[0].starts_with("\\s:N2K@3*") && b[0].contains("$GPGLL,4115.828000,S,"), "{b:?}");
        assert_eq!(t.gnss_names().iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), vec!["N2K@3", "N2K@36"]);
        assert!(t.summary().iter().filter(|l| l.contains("GNSS")).count() == 2, "{:?}", t.summary());
    }

    /// An address claim: unique number 0x0D4A7B, manufacturer `code`.
    fn claim(src: u8, code: u16, unique: u32) -> N2k {
        let name: u64 = u64::from(unique & 0x1F_FFFF) | (u64::from(code & 0x7FF) << 21) | (1 << 63);
        msg(60928, src, name.to_le_bytes().to_vec())
    }

    fn depth(src: u8) -> N2k {
        msg(128267, src, vec![0, 0xe8, 0x03, 0, 0, 0xf4, 0x01, 0xff])
    }

    #[test]
    fn a_chosen_device_is_used_and_another_only_while_it_is_quiet() {
        let mut t = tr();
        t.set_choices([("depth", "N2K@40")]);
        // the chosen one heard: the other is not used
        assert!(!t.push(&depth(40), 0.0, 0.0).is_empty());
        assert!(t.push(&depth(41), 0.0, 0.1).is_empty());
        // the chosen one quiet: the other takes over, and the change is reported
        assert!(!t.push(&depth(41), 0.0, 6.0).is_empty());
        assert_eq!(t.take_switches().len(), 1);
        // back again: the chosen one at once
        assert!(!t.push(&depth(40), 0.0, 7.0).is_empty());
        assert!(t.push(&depth(41), 0.0, 7.1).is_empty());
        assert_eq!(t.take_switches().iter().map(|(k, _, to)| (k.id(), to.as_str())).collect::<Vec<_>>(), vec![("depth", "Address 40")]);
        // without failover the other is never used
        let mut t = tr();
        t.failover = false;
        t.set_choices([("depth", "N2K@40")]);
        t.push(&depth(40), 0.0, 0.0);
        assert!(t.push(&depth(41), 0.0, 60.0).is_empty());
        // nothing chosen: the first heard, until it is quiet
        let mut t = tr();
        assert!(!t.push(&depth(41), 0.0, 0.0).is_empty());
        assert!(t.push(&depth(40), 0.0, 1.0).is_empty());
        // position is never chosen here (the GPS stream logic does that)
        t.set_choices([("position", "N2K@40"), ("nonsense", "x")]);
        assert!(t.choices.is_empty());
    }

    #[test]
    fn devices_go_by_their_identity_not_their_address() {
        let mut t = Translator::new();
        // before its address claim, its data waits (hold)
        assert!(t.push(&depth(40), 0.0, 0.0).is_empty());
        t.push(&claim(40, 1855, 0x0D4A7B), 0.0, 0.5);
        assert!(!t.push(&depth(40), 0.0, 1.0).is_empty());
        let key = "N2K-E7ED4A7B";
        assert_eq!(t.status().devices[0].key, key);
        // chosen by identity, it keeps the choice when it moves address
        t.set_choices([("depth", key)]);
        t.push(&claim(52, 1855, 0x0D4A7B), 0.0, 2.0);
        assert!(!t.push(&depth(52), 0.0, 2.1).is_empty());
        t.push(&claim(41, 1851, 0x77), 0.0, 2.2);
        assert!(t.push(&depth(41), 0.0, 2.3).is_empty());
        // one that never says who it is: by its address once `hold` has passed
        assert!(t.push(&depth(60), 0.0, 3.0).is_empty());
        t.push(&depth(60), 0.0, 9.0);
        assert!(t.status().devices.iter().any(|d| d.key == "N2K@60"));
    }

    #[test]
    fn a_late_identity_keeps_the_key_in_use() {
        let mut t = tr();
        let rapid = msg(129025, 36, [(-412_637_000i32).to_le_bytes(), 1_732_801_000i32.to_le_bytes()].concat());
        assert!(sentences(&t.push(&rapid, 0.0, 0.0))[0].starts_with("\\s:N2K@36*"));
        t.push(&claim(36, 135, 0x123), 0.0, 1.0);
        // its GPS stream doesn't change; a choice saved by its identity finds it
        assert!(sentences(&t.push(&rapid, 0.0, 2.0))[0].starts_with("\\s:N2K@36*"));
        let d = &t.status().devices[0];
        assert_eq!((d.key.as_str(), d.stream.as_str()), ("N2K-10E00123", "N2K@36"));
        assert_eq!(t.stream_for("N2K-10E00123"), "N2K@36");
    }

    #[test]
    fn status_lists_each_kind_and_its_sources() {
        let mut t = tr();
        t.set_choices([("depth", "N2K@41")]);
        t.push(&depth(40), 0.0, 0.0);
        t.push(&depth(41), 0.0, 0.1);
        let st = t.status();
        let depth = st.kinds.iter().find(|k| k.kind == "depth").unwrap();
        assert_eq!(depth.devices, vec!["N2K@40", "N2K@41"]);
        assert_eq!(depth.chosen.as_deref(), Some("N2K@41"));
        assert_eq!(depth.in_use.as_deref(), Some("N2K@41"));
        assert_eq!(depth.title, "Depth");
        assert_eq!(st.devices.iter().map(|d| d.kinds.clone()).collect::<Vec<_>>(), vec![vec!["depth"], vec!["depth"]]);
    }

    #[test]
    fn requests_for_navigation_data_are_noted() {
        let mut t = tr();
        // an RD-33's request to everyone for 129285 (as on Morgane's bus), and one to another device
        t.push(&msg(59904, 4, vec![0x05, 0xf9, 0x01]), 0.0, 0.0);
        t.push(&N2k { prio: 6, pgn: 59904, dst: 36, src: 5, ngt_ms: 0, data: vec![0x04, 0xf9, 0x01] }, 0.0, 0.0);
        t.push(&msg(59904, 4, vec![0x14, 0xf0, 0x01]), 0.0, 0.0);
        assert_eq!(t.take_requested().into_iter().collect::<Vec<_>>(), vec![129_285]);
        assert!(t.take_requested().is_empty());
    }

    #[test]
    fn rate_of_turn_is_averaged() {
        let mut t = tr();
        // the PB200's steps: ±54175 (5.8°/min)
        let rot = |v: i32| {
            let mut d = vec![0u8];
            d.extend_from_slice(&v.to_le_bytes());
            d.extend_from_slice(&[0xff; 3]);
            msg(127251, 36, d)
        };
        t.push(&rot(54175), 0.0, 0.0);
        t.push(&rot(0), 0.0, 0.1);
        let s = sentences(&t.push(&rot(-54175), 0.0, 0.2));
        assert_eq!(s, vec![sentence("TIROT,0.0,A")]);
    }

    #[test]
    fn ais_class_a_position() {
        let mut d = vec![1u8];
        d.extend_from_slice(&512_000_123u32.to_le_bytes());
        d.extend_from_slice(&1_732_801_000i32.to_le_bytes());
        d.extend_from_slice(&(-412_637_000i32).to_le_bytes());
        d.push(0);
        d.extend_from_slice(&15708u16.to_le_bytes()); // COG 90°
        d.extend_from_slice(&514u16.to_le_bytes()); // 5.14 m/s, 10 kn
        d.extend_from_slice(&[0, 0, 0]);
        d.extend_from_slice(&15708u16.to_le_bytes());
        d.extend_from_slice(&0i16.to_le_bytes());
        d.push(5); // moored
        let out = tr().push(&msg(129038, 3, d), 0.0, 0.0);
        let Out::Ais(u) = &out[0] else { panic!() };
        assert_eq!(u.mmsi, 512_000_123);
        let (lat, lon) = u.pos.unwrap();
        assert!((lat + 41.2637).abs() < 1e-6 && (lon - 173.2801).abs() < 1e-6);
        assert!((u.cog.unwrap() - 90.0).abs() < 0.01 && (u.sog.unwrap() - 10.0).abs() < 0.01);
        assert_eq!((u.status, u.class), (Some(5), Some("A")));
    }
}
