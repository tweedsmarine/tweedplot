//! The satellites a GNSS receiver can see (GSV) and those it uses in its fix (GSA), for a sky plot.
//!
//! GSV comes as a set of sentences per constellation (talker GP, GL, GA, GB/BD, GQ, GI; and, from
//! NMEA 4.10, per signal), four satellites a sentence; a set is complete at its last sentence.
//! GSA lists the satellites used in the fix, twelve a sentence, one per constellation (with GN,
//! the constellation is the system ID at the end, NMEA 4.11, or found from the PRN).
use crate::Sentence;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

/// One satellite as the receiver reports it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SkySat {
    /// The satellite's number (PRN, or slot for GLONASS).
    pub id: u16,
    /// gps, glonass, galileo, beidou, qzss, navic, sbas, or "" when not known.
    pub system: &'static str,
    /// Degrees above the horizon, and from north (None while the receiver hasn't placed it).
    pub elevation: Option<f64>,
    pub azimuth: Option<f64>,
    /// Signal to noise, dB-Hz (None: not being tracked).
    pub snr: Option<f64>,
    /// Used in the fix (from GSA).
    pub used: bool,
}

/// How long a constellation's satellites are kept without a new GSV set.
const KEEP: Duration = Duration::from_secs(10);

#[derive(Debug, Default)]
pub struct Sky {
    /// Complete sets, by talker and signal: (when, satellites).
    sets: BTreeMap<String, (Instant, Vec<SkySat>)>,
    /// The set being read, by talker and signal.
    building: BTreeMap<String, Vec<SkySat>>,
    /// Satellites used in the fix, by system.
    used: BTreeMap<&'static str, (Instant, BTreeSet<u16>)>,
}

fn talker_system(talker: &str) -> &'static str {
    match talker {
        "GP" => "gps",
        "GL" => "glonass",
        "GA" => "galileo",
        "GB" | "BD" => "beidou",
        "GQ" | "QZ" => "qzss",
        "GI" => "navic",
        _ => "",
    }
}

/// The system from a PRN (NMEA numbering), when the talker doesn't say (GN).
fn prn_system(prn: u16) -> &'static str {
    match prn {
        1..=32 => "gps",
        33..=64 | 120..=158 => "sbas",
        65..=96 => "glonass",
        193..=202 => "qzss",
        201..=263 if prn > 202 => "beidou",
        301..=336 => "galileo",
        _ => "",
    }
}

/// The system from GSA's system ID (NMEA 4.11).
fn id_system(id: &str) -> Option<&'static str> {
    Some(match id.trim() {
        "1" => "gps",
        "2" => "glonass",
        "3" => "galileo",
        "4" => "beidou",
        "5" => "qzss",
        "6" => "navic",
        _ => return None,
    })
}

fn num(s: &str) -> Option<f64> {
    let s = s.trim();
    if s.is_empty() {
        None
    } else {
        s.parse().ok()
    }
}

impl Sky {
    /// Fold in one sentence. True when the sky changed (a GSV set completed, or GSA changed the
    /// satellites in use).
    pub fn apply(&mut self, s: &Sentence) -> bool {
        let f = &s.fields;
        match s.formatter.as_str() {
            "GSV" if f.len() >= 3 => {
                let (Some(total), Some(n)) = (num(&f[0]), num(&f[1])) else { return false };
                // satellites in fours from field 3; one field left over is NMEA 4.10's signal ID
                let groups = (f.len() - 3) / 4;
                let signal = if (f.len() - 3) % 4 == 1 { f[f.len() - 1].trim().to_string() } else { String::new() };
                let key = format!("{}{}", s.talker, signal);
                if n as u32 == 1 {
                    self.building.insert(key.clone(), Vec::new());
                }
                let Some(list) = self.building.get_mut(&key) else { return false };
                let by_talker = talker_system(&s.talker);
                for g in 0..groups {
                    let b = 3 + g * 4;
                    let Some(id) = num(&f[b]).map(|x| x as u16) else { continue };
                    let system = if by_talker.is_empty() { prn_system(id) } else { by_talker };
                    list.push(SkySat { id, system, elevation: num(&f[b + 1]), azimuth: num(&f[b + 2]), snr: num(&f[b + 3]), used: false });
                }
                if n >= total {
                    let done = self.building.remove(&key).unwrap_or_default();
                    self.sets.insert(key, (Instant::now(), done));
                    return true;
                }
                false
            }
            "GSA" if f.len() >= 14 => {
                let prns: BTreeSet<u16> = f[2..14].iter().filter_map(|x| num(x)).map(|x| x as u16).collect();
                let system = f.get(17).and_then(|x| id_system(x)).unwrap_or_else(|| {
                    let t = talker_system(&s.talker);
                    if !t.is_empty() {
                        t
                    } else {
                        prns.iter().next().map(|p| prn_system(*p)).unwrap_or("")
                    }
                });
                let before = self.used.get(system).map(|(_, p)| p.clone());
                let changed = before.as_ref() != Some(&prns);
                self.used.insert(system, (Instant::now(), prns));
                changed
            }
            _ => false,
        }
    }

    /// The satellites in view now, each marked used or not; the same satellite heard on two
    /// signals once (the stronger).
    pub fn satellites(&mut self) -> Vec<SkySat> {
        let now = Instant::now();
        self.sets.retain(|_, (at, _)| now.duration_since(*at) < KEEP);
        self.used.retain(|_, (at, _)| now.duration_since(*at) < KEEP);
        let mut out: BTreeMap<(&'static str, u16), SkySat> = BTreeMap::new();
        for (_, list) in self.sets.values() {
            for sat in list {
                let used = self.used.get(sat.system).is_some_and(|(_, p)| p.contains(&sat.id))
                    // a GN GSA without system IDs keeps them under the PRN's system
                    || self.used.get("").is_some_and(|(_, p)| p.contains(&sat.id));
                let e = out.entry((sat.system, sat.id)).or_insert_with(|| SkySat { used, ..sat.clone() });
                if sat.snr.unwrap_or(0.0) > e.snr.unwrap_or(0.0) {
                    e.snr = sat.snr;
                }
                e.used |= used;
                if e.elevation.is_none() {
                    e.elevation = sat.elevation;
                    e.azimuth = sat.azimuth;
                }
            }
        }
        out.into_values().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_sentence;

    fn feed(sky: &mut Sky, s: &str) -> bool {
        let body = s.trim_start_matches('$');
        let sum = body.bytes().fold(0u8, |a, b| a ^ b);
        sky.apply(&parse_sentence(format!("${body}*{sum:02X}").as_bytes(), 200).unwrap())
    }

    #[test]
    fn gsv_sets_and_gsa_in_use() {
        let mut sky = Sky::default();
        assert!(!feed(&mut sky, "GPGSV,2,1,05,04,62,045,44,05,30,120,38,09,10,300,,12,75,200,47"));
        assert!(feed(&mut sky, "GPGSV,2,2,05,24,05,010,20"));
        assert!(feed(&mut sky, "GLGSV,1,1,02,70,40,090,35,71,20,180,30"));
        assert!(feed(&mut sky, "GPGSA,A,3,04,05,,12,,,,,,,,,2.5,1.3,2.1"));
        assert!(feed(&mut sky, "GNGSA,A,3,70,,,,,,,,,,,,2.5,1.3,2.1,2"));
        let s = sky.satellites();
        assert_eq!(s.len(), 7);
        let g4 = s.iter().find(|x| x.system == "gps" && x.id == 4).unwrap();
        assert!(g4.used && g4.snr == Some(44.0) && g4.elevation == Some(62.0) && g4.azimuth == Some(45.0));
        let g9 = s.iter().find(|x| x.id == 9).unwrap();
        assert!(!g9.used && g9.snr.is_none());
        assert!(s.iter().find(|x| x.id == 70).unwrap().used && s.iter().find(|x| x.id == 70).unwrap().system == "glonass");
        assert!(!s.iter().find(|x| x.id == 71).unwrap().used);
    }

    #[test]
    fn signal_ids_and_gn_talker() {
        let mut sky = Sky::default();
        // NMEA 4.10: a signal ID after the satellites; the same satellite on two signals is one
        assert!(feed(&mut sky, "GPGSV,1,1,01,04,62,045,40,1"));
        assert!(feed(&mut sky, "GPGSV,1,1,01,04,62,045,47,8"));
        // GN with no system ID: the PRN says GLONASS
        assert!(feed(&mut sky, "GNGSV,1,1,01,65,10,100,30"));
        let s = sky.satellites();
        assert_eq!(s.len(), 2);
        assert_eq!(s.iter().find(|x| x.id == 4).unwrap().snr, Some(47.0));
        assert_eq!(s.iter().find(|x| x.id == 65).unwrap().system, "glonass");
    }
}
