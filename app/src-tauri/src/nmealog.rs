//! Plain NMEA 0183 logs (one sentence a line, as a logger, a terminal or OpenCPN saves them,
//! from one input or several mixed) cut into timed steps for Settings › Connections › Replay a
//! log. The same rules as `nmea-sim play` (tools/nmea-sim, `timeline`): one sentence type from
//! one talker is the clock (the RMC, else the GGA, sent most often); a new step starts each time
//! the clock's time moves on, and every other sentence goes with the step it arrived in, whatever
//! time it carries. Sentences from several sources that arrive out of order (one GPS a second
//! behind another) therefore never make time run backwards, which is what stops other players.

use chrono::NaiveDate;

/// One step of a log: when it is due (Unix ms, from the clock sentence's date and time) and the
/// sentences in it, in the order they were logged.
#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub ms: i64,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Log {
    pub steps: Vec<Step>,
    /// The clock, as "GPRMC"; None when no sentence carries a time (all of it is one step).
    pub clock: Option<String>,
    /// Sentences whose checksum is wrong (still played: the inputs count them as invalid).
    pub bad: usize,
    pub sentences: usize,
}

/// The sentence in a logged line, without anything a logger put in front of it (a time stamp,
/// a tag block); None for a line with no sentence.
pub fn plain_sentence(line: &str) -> Option<&str> {
    let i = line.find(['$', '!'])?;
    let s = line[i..].trim();
    let b = s.as_bytes();
    let n = b[1..].iter().take_while(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).count();
    (n >= 4 && b.get(1 + n) == Some(&b',')).then_some(s)
}

/// Whether a sentence's checksum is right (true when it has none).
pub fn checksum_ok(s: &str) -> bool {
    let Some((body, sum)) = s.get(1..).and_then(|r| r.rsplit_once('*')) else { return true };
    let Ok(sum) = u8::from_str_radix(sum, 16) else { return sum.is_empty() };
    body.bytes().fold(0u8, |a, c| a ^ c) == sum
}

/// The formatter ("RMC") and fields of a sentence with a two-letter talker ("$GPRMC,…").
fn fields(s: &str) -> Option<(&str, Vec<&str>)> {
    if !s.starts_with('$') || s.len() < 7 || s.as_bytes()[6] != b',' {
        return None;
    }
    let body = s[7..].split('*').next().unwrap_or("");
    Some((&s[3..6], body.split(',').collect()))
}

/// The time of day (s) a RMC, GGA, GLL or ZDA carries; None for any other sentence or no time.
pub fn time_of(s: &str) -> Option<f64> {
    let (f, v) = fields(s)?;
    let v = match f {
        "RMC" | "GGA" | "ZDA" => *v.first()?,
        "GLL" => *v.get(4)?,
        _ => return None,
    };
    let (hms, frac) = v.split_once('.').unwrap_or((v, ""));
    if hms.len() != 6 || !hms.bytes().all(|c| c.is_ascii_digit()) || !frac.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let n = |r: std::ops::Range<usize>| hms[r].parse::<f64>().unwrap_or(0.0);
    let secs: f64 = format!("{}.{}", &hms[4..6], if frac.is_empty() { "0" } else { frac }).parse().ok()?;
    Some(n(0..2) * 3600.0 + n(2..4) * 60.0 + secs)
}

/// The date a RMC (ddmmyy) or ZDA (dd, mm, yyyy) carries.
pub fn date_of(s: &str) -> Option<NaiveDate> {
    let (f, v) = fields(s)?;
    let num = |x: &str| x.parse::<u32>().ok();
    match f {
        "RMC" => {
            let d = v.get(8).filter(|d| d.len() == 6)?;
            let y = num(&d[4..6])? as i32;
            NaiveDate::from_ymd_opt(if y < 80 { 2000 + y } else { 1900 + y }, num(&d[2..4])?, num(&d[0..2])?)
        }
        "ZDA" => NaiveDate::from_ymd_opt(num(v.get(3)?)? as i32, num(v.get(2)?)?, num(v.get(1)?)?),
        _ => None,
    }
}

/// Cut a log into steps. `clock` picks the clock by hand ("GPRMC"); `today` dates a log whose
/// sentences carry no date.
pub fn timeline<'a>(lines: impl IntoIterator<Item = &'a str>, clock: Option<&str>, today: NaiveDate) -> Log {
    let mut log = Log::default();
    let mut plain = Vec::new();
    for line in lines {
        let Some(s) = plain_sentence(line) else { continue };
        if !checksum_ok(s) {
            log.bad += 1;
        }
        plain.push(s);
    }
    log.sentences = plain.len();
    let clock = clock.map(str::to_owned).or_else(|| {
        // the RMC sent most often, else the GGA (the first seen wins a tie)
        let mut counts: Vec<(&str, usize)> = Vec::new();
        for s in &plain {
            if matches!(fields(s), Some(("RMC" | "GGA", _))) && time_of(s).is_some() {
                match counts.iter_mut().find(|(k, _)| *k == &s[1..6]) {
                    Some((_, n)) => *n += 1,
                    None => counts.push((&s[1..6], 1)),
                }
            }
        }
        let pick = |kind: &str| {
            counts.iter().filter(|(k, _)| k.ends_with(kind)).fold(None, |best: Option<(&str, usize)>, &(k, n)| match best {
                Some((_, b)) if b >= n => best,
                _ => Some((k, n)),
            })
        };
        pick("RMC").or_else(|| pick("GGA")).map(|(k, _)| k.to_owned())
    });
    let date = plain.iter().find_map(|s| date_of(s)).unwrap_or(today);
    let midnight = date.and_hms_opt(0, 0, 0).map(|d| d.and_utc().timestamp_millis()).unwrap_or(0);
    // times as seconds from the midnight before the first fix
    let mut steps: Vec<(f64, Vec<String>)> = Vec::new();
    let (mut first, mut day, mut last): (Option<f64>, f64, Option<f64>) = (None, 0.0, None);
    for s in plain {
        let is_clock = clock.as_deref().is_some_and(|c| s.len() > 6 && &s[1..6] == c && s.as_bytes()[6] == b',');
        if let Some(mut t) = is_clock.then(|| time_of(s)).flatten() {
            t += day;
            if last.is_some_and(|l| t < l - 43_200.0) {
                day += 86_400.0; // past midnight
                t += 86_400.0;
            }
            first.get_or_insert(t);
            if last.is_none() && !steps.is_empty() {
                // sentences before the first fix: the first step
                steps[0].0 = t;
                last = Some(t);
            } else if last.is_none_or(|l| t > l + 0.05) {
                steps.push((t, Vec::new()));
                last = Some(t);
            }
        }
        if steps.is_empty() {
            steps.push((0.0, Vec::new()));
        }
        steps.last_mut().expect("a step").1.push(s.to_owned());
    }
    log.steps = steps.into_iter().map(|(t, lines)| Step { ms: midnight + (t * 1000.0).round() as i64, lines }).collect();
    log.clock = clock;
    log
}

/// A depth taken from a log, with where and when.
#[derive(Debug, Clone, PartialEq)]
pub struct LoggedDepth {
    /// Unix s.
    pub t: i64,
    pub lat: f64,
    pub lon: f64,
    /// As logged (m), measured below `kind`: "surface", "keel", or "" for the transducer.
    pub depth: f64,
    pub kind: &'static str,
    /// Speed over ground at the fix (kn), when the log has it.
    pub sog: Option<f64>,
}

#[derive(Debug, Clone, Default)]
pub struct Depths {
    pub depths: Vec<LoggedDepth>,
    /// The depth sentence used, as "SDDPT" (one sounder: the first of DPT, DBT, DBS, DBK found,
    /// from the talker sending it most).
    pub sentence: Option<String>,
    /// Depths with no position within `FIX_WITHIN_MS` of them (none yet, or the GPS lost).
    pub no_fix: usize,
}

/// A depth is placed at the last position fix if it is no older than this (log time).
pub const FIX_WITHIN_MS: i64 = 3000;

/// Degrees from NMEA's ddmm.mmmm and its hemisphere.
fn degrees(v: &str, hemi: &str, deg_digits: usize) -> Option<f64> {
    if v.len() < deg_digits + 2 {
        return None;
    }
    let d: f64 = v[..deg_digits].parse().ok()?;
    let m: f64 = v[deg_digits..].parse().ok()?;
    let x = d + m / 60.0;
    match hemi {
        "N" | "E" => Some(x),
        "S" | "W" => Some(-x),
        _ => None,
    }
}

/// A position fix (lat, lon, sog) from a RMC, GGA or GLL with a valid fix.
fn fix_of(f: &str, v: &[&str]) -> Option<(f64, f64, Option<f64>)> {
    let get = |i: usize| v.get(i).copied().unwrap_or("");
    let (lat, lon, sog) = match f {
        "RMC" if get(1) == "A" => (degrees(get(2), get(3), 2)?, degrees(get(4), get(5), 3)?, get(6).parse().ok()),
        "GGA" if get(5).parse::<u32>().is_ok_and(|q| q > 0) => (degrees(get(1), get(2), 2)?, degrees(get(3), get(4), 3)?, None),
        "GLL" if get(5) == "A" => (degrees(get(0), get(1), 2)?, degrees(get(2), get(3), 3)?, None),
        _ => return None,
    };
    ((-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon) && (lat, lon) != (0.0, 0.0)).then_some((lat, lon, sog))
}

/// A depth (m) and what it is measured below, from a DPT, DBT, DBS or DBK.
fn depth_of(f: &str, v: &[&str]) -> Option<(f64, &'static str)> {
    let num = |i: usize| v.get(i).and_then(|x| x.parse::<f64>().ok());
    let (d, kind) = match f {
        // DPT: below the transducer, and the transducer's offset: + to the waterline, - to the keel
        "DPT" => {
            let d = num(0).filter(|d| *d > 0.0)?;
            match num(1) {
                Some(o) if o > 0.0 => (d + o, "surface"),
                _ => (d, ""),
            }
        }
        // feet, f, metres, M, fathoms, F: the metres, else the feet
        "DBT" | "DBS" | "DBK" => {
            let m = num(2).or_else(|| num(0).map(|ft| ft * 0.3048))?;
            (
                m,
                match f {
                    "DBS" => "surface",
                    "DBK" => "keel",
                    _ => "",
                },
            )
        }
        _ => return None,
    };
    (d.is_finite() && d > 0.0).then_some((d, kind))
}

/// The depths in a log (from `timeline`), each placed at the last position fix and timed by
/// its step. Positions come from the clock's talker (two GPS receivers in a log would otherwise
/// zigzag); depths from one sounder (see `Depths::sentence`).
pub fn depths(log: &Log) -> Depths {
    let mut out = Depths::default();
    let Some(clock) = log.clock.as_deref() else { return out };
    let gps = &clock[..2];
    // the depth sentence: the first kind found in this order, from its busiest talker
    let mut counts: Vec<(String, usize)> = Vec::new();
    for s in log.steps.iter().flat_map(|g| &g.lines) {
        if let Some((f, v)) = fields(s) {
            if depth_of(f, &v).is_some() {
                match counts.iter_mut().find(|(k, _)| k == &s[1..6]) {
                    Some((_, n)) => *n += 1,
                    None => counts.push((s[1..6].to_owned(), 1)),
                }
            }
        }
    }
    let chosen = ["DPT", "DBT", "DBS", "DBK"].iter().find_map(|kind| {
        counts.iter().filter(|(k, _)| k.ends_with(kind)).fold(None, |best: Option<&(String, usize)>, c| match best {
            Some(b) if b.1 >= c.1 => best,
            _ => Some(c),
        })
    });
    let Some((sentence, _)) = chosen else { return out };
    out.sentence = Some(sentence.clone());
    let mut fix: Option<(i64, f64, f64, Option<f64>)> = None;
    for step in &log.steps {
        for s in &step.lines {
            let Some((f, v)) = fields(s) else { continue };
            if &s[1..3] == gps {
                if let Some((lat, lon, sog)) = fix_of(f, &v) {
                    // a GGA or GLL after the RMC keeps the RMC's speed
                    let sog = sog.or(fix.filter(|x| x.0 == step.ms).and_then(|x| x.3));
                    fix = Some((step.ms, lat, lon, sog));
                }
            }
            if &s[1..6] != sentence {
                continue;
            }
            let Some((depth, kind)) = depth_of(f, &v) else { continue };
            match fix.filter(|x| step.ms - x.0 <= FIX_WITHIN_MS) {
                Some((_, lat, lon, sog)) => out.depths.push(LoggedDepth { t: step.ms.div_euclid(1000), lat, lon, depth, kind, sog }),
                None => out.no_fix += 1,
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(body: &str) -> String {
        format!("${body}*{:02X}", body.bytes().fold(0u8, |a, c| a ^ c))
    }
    fn rmc(talker: &str, hms: &str) -> String {
        s(&format!("{talker}RMC,{hms},A,4056.000,S,17348.000,E,8.0,054.0,061226,22.0,E,A"))
    }
    fn gga(talker: &str, hms: &str) -> String {
        s(&format!("{talker}GGA,{hms},4056.000,S,17348.000,E,1,10,0.9,5.0,M,20.0,M,,"))
    }
    fn today() -> NaiveDate {
        NaiveDate::from_ymd_opt(2030, 1, 1).unwrap()
    }
    fn at(d: (i32, u32, u32), secs: f64) -> i64 {
        NaiveDate::from_ymd_opt(d.0, d.1, d.2).unwrap().and_hms_opt(0, 0, 0).unwrap().and_utc().timestamp_millis() + (secs * 1000.0) as i64
    }

    #[test]
    fn logged_lines_made_plain() {
        assert_eq!(plain_sentence("2026-12-06T10:00:00.123Z;$GPHDT,054.0,T*1F"), Some("$GPHDT,054.0,T*1F"));
        assert_eq!(plain_sentence("$GP*00"), None);
        assert_eq!(
            plain_sentence("\\s:gps2,c:1765015200*5B\\!AIVDM,1,1,,A,13u?etPv2;0n:dDPwUM1U1Cb069D,0*24"),
            Some("!AIVDM,1,1,,A,13u?etPv2;0n:dDPwUM1U1Cb069D,0*24")
        );
        assert_eq!(plain_sentence("# a comment"), None);
        assert_eq!(plain_sentence(""), None);
        assert_eq!(plain_sentence("$"), None);
        assert!(checksum_ok(&rmc("GP", "100000.00")));
        assert!(!checksum_ok("$GPHDT,054.0,T*00"));
        assert!(checksum_ok("$GPHDT,054.0,T"));
        assert_eq!(time_of(&rmc("GP", "101502.50")), Some(36902.5));
        assert_eq!(time_of(&gga("GN", "000001")), Some(1.0));
        assert_eq!(time_of("$GPHDT,054.0,T*1F"), None);
        assert_eq!(time_of(&s("GPGLL,4056.000,S,17348.000,E,101502.00,A,A")), Some(36902.0));
        assert_eq!(date_of(&rmc("GP", "100000")), NaiveDate::from_ymd_opt(2026, 12, 6));
        assert_eq!(date_of(&s("GPZDA,100000.00,06,12,2026,13,00")), NaiveDate::from_ymd_opt(2026, 12, 6));
    }

    #[test]
    fn two_gps_out_of_order_one_clock() {
        let lines = [
            "garbage before the first fix".to_owned(),
            s("HEHDT,050.0,T"),
            rmc("GP", "100000.00"),
            gga("GP", "100000.00"),
            rmc("GN", "095959.00"),
            s("HEHDT,051.0,T"),
            rmc("GP", "100001.00"),
            rmc("GN", "100000.00"),
            gga("GP", "100001.00"),
            rmc("GP", "100001.00"), // a late duplicate
            rmc("GN", "100001.00"),
            rmc("GP", "100002.00"),
            rmc("GP", "100000.00"), // a stray old one: stays in its step
            rmc("GP", "100005.00"), // a gap
        ];
        let log = timeline(lines.iter().map(String::as_str), None, today());
        assert_eq!(log.clock.as_deref(), Some("GPRMC"));
        let t0 = at((2026, 12, 6), 36000.0);
        assert_eq!(log.steps.iter().map(|g| g.ms - t0).collect::<Vec<_>>(), [0, 1000, 2000, 5000]);
        assert_eq!(log.steps[0].lines.len(), 5, "the heading before the first fix goes with the first step");
        assert_eq!(log.steps[1].lines.len(), 5, "the late GN fix and the duplicate stay in step 1");
        assert_eq!(log.steps[2].lines.len(), 2);
        assert_eq!(log.steps.iter().map(|g| g.lines.len()).sum::<usize>(), 13, "every sentence once");
        assert_eq!(log.sentences, 13);
        assert_eq!(log.bad, 0);
        let bad = timeline(["$HEHDT,050.0,T*00", "$HEHDT,050.0,T"], None, today());
        assert_eq!((bad.bad, bad.sentences), (1, 2), "a wrong checksum is counted, and still played");
    }

    #[test]
    fn clock_by_hand_gga_midnight_and_no_clock() {
        let l = [rmc("GP", "100000"), rmc("GN", "100000"), rmc("GN", "100001")];
        assert_eq!(timeline(l.iter().map(String::as_str), Some("GPRMC"), today()).clock.as_deref(), Some("GPRMC"));
        assert_eq!(timeline(l.iter().map(String::as_str), None, today()).clock.as_deref(), Some("GNRMC"));
        let g = [gga("GN", "100000"), gga("GN", "100001")];
        let log = timeline(g.iter().map(String::as_str), None, today());
        assert_eq!(log.clock.as_deref(), Some("GNGGA"));
        assert_eq!(log.steps[0].ms, at((2030, 1, 1), 36000.0), "no date in the log: today");
        let n = [rmc("GP", "235958.00"), rmc("GP", "235959.00"), rmc("GP", "000000.00"), rmc("GP", "000001.00")];
        let night = timeline(n.iter().map(String::as_str), None, today());
        let t0 = at((2026, 12, 6), 86398.0);
        assert_eq!(night.steps.iter().map(|g| g.ms - t0).collect::<Vec<_>>(), [0, 1000, 2000, 3000]);
        let none = timeline(["$HEHDT,050.0,T*2B", "$HEHDT,051.0,T*2A"], None, today());
        assert_eq!(none.clock, None);
        assert_eq!(none.steps.len(), 1);
        assert_eq!(none.steps[0].lines.len(), 2);
    }

    #[test]
    fn depths_placed_at_the_fix() {
        let lines = [
            s("SDDPT,12.5,0.5"), // before any fix: no position
            rmc("GP", "100000.00"),
            s("SDDPT,12.4,0.5"),
            s("SDDBT,40.7,f,12.4,M,6.8,F"), // a second kind from the same sounder: not used
            rmc("GN", "100000.50"),         // the other GPS: not used for positions
            rmc("GP", "100001.00"),
            s("SDDPT,12.0,-1.5"),
            rmc("GP", "100005.00"),
            s("SDDPT,0.0,0.5"), // no reading
            rmc("GP", "100010.00"),
        ];
        let log = timeline(lines.iter().map(String::as_str), None, today());
        let d = depths(&log);
        assert_eq!(d.sentence.as_deref(), Some("SDDPT"));
        assert_eq!(d.no_fix, 1);
        assert_eq!(d.depths.len(), 2);
        let t0 = at((2026, 12, 6), 36000.0) / 1000;
        let lat = -(40.0 + 56.0 / 60.0);
        assert_eq!(d.depths[0], LoggedDepth { t: t0, lat, lon: 173.0 + 48.0 / 60.0, depth: 12.9, kind: "surface", sog: Some(8.0) });
        assert_eq!((d.depths[1].t - t0, d.depths[1].depth, d.depths[1].kind), (1, 12.0, ""));
        // a depth more than 3 s after the last fix has no position
        let late = timeline([rmc("GP", "100000"), rmc("GP", "100004"), s("SDDBT,,f,8.0,M,,F")].iter().map(String::as_str), None, today());
        assert_eq!(depths(&late).depths.len(), 1);
        let lost = [s("GPRMC,100000,V,,,,,,,061226,,"), gga("GP", "100000"), s("SDDBS,26.2,f,,M,,F")];
        let d = depths(&timeline(lost.iter().map(String::as_str), None, today()));
        assert_eq!(d.sentence.as_deref(), Some("SDDBS"));
        assert_eq!(d.depths.len(), 1, "the GGA's fix (the RMC is void)");
        assert!((d.depths[0].depth - 26.2 * 0.3048).abs() < 1e-9, "feet when there are no metres");
        assert_eq!(d.depths[0].kind, "surface");
    }
}
