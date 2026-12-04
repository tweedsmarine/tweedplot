//! Real NMEA 2000 from Morgane's bus (an Airmar PB200 weather station on an Actisense NGT-1,
//! 1 Dec 2026, alongside in Nelson), through the translator and on into the same NMEA 0183
//! parsing, observation and GPS-stream code every other input goes through.

use marine_nmea::fixstreams::{FixStreams, Verdict};
use marine_nmea::{parse_sentence, Observation};
use n2k::translate::civil_from_days;
use n2k::{parse_plain, Out, Translator};

/// Seconds since 1970 of "2026-12-01T02:46:11.445Z".
fn unix(t: &str) -> f64 {
    let (y, m, d): (i64, i64, i64) = (t[0..4].parse().unwrap(), t[5..7].parse().unwrap(), t[8..10].parse().unwrap());
    // days from civil (inverse of civil_from_days), checked against it below
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    assert_eq!(civil_from_days(days), (y, m as u32, d as u32));
    let s: f64 = t[11..13].parse::<f64>().unwrap() * 3600.0 + t[14..16].parse::<f64>().unwrap() * 60.0 + t[17..t.len() - 1].parse::<f64>().unwrap();
    days as f64 * 86_400.0 + s
}

struct Run {
    observation: Observation,
    streams: FixStreams,
    sentences: Vec<String>,
    ignored: usize,
    translator: Translator,
}

fn run(file: &str) -> Run {
    let text = std::fs::read_to_string(format!("{}/tests/data/{file}", env!("CARGO_MANIFEST_DIR"))).unwrap();
    let mut r = Run { observation: Observation::default(), streams: FixStreams::default(), sentences: Vec::new(), ignored: 0, translator: Translator::new() };
    let mut t0 = None;
    for line in text.lines() {
        let Some((time, m)) = parse_plain(line) else { continue };
        let now = unix(&time);
        let mono = now - *t0.get_or_insert(now);
        for out in r.translator.push(&m, now, mono) {
            let Out::Sentence(s) = out else { continue };
            let sentence = parse_sentence(s.as_bytes(), 200).unwrap_or_else(|e| panic!("{s}: {e:?}"));
            assert!(sentence.checksum_valid, "{s}");
            if r.streams.accept(&sentence, mono) == Verdict::Ignore {
                r.ignored += 1;
            }
            r.observation.apply(&sentence);
            // the sentence without its TAG block
            r.sentences.push(s.rsplit('\\').next().unwrap_or_default().to_string());
        }
    }
    r
}

#[test]
fn steady_fix_alongside_in_nelson() {
    let r = run("morgane-steady.csv");
    let o = &r.observation;
    // position
    assert!((o.lat.unwrap() + 41.2637).abs() < 0.0005 && (o.lon.unwrap() - 173.2801).abs() < 0.0005, "{:?} {:?}", o.lat, o.lon);
    // the date: the PB200 sends 2007-04-17 (GPS week rollover), corrected
    assert!(o.datetime.as_deref().unwrap().starts_with("2026-12-01T02:4"), "{:?}", o.datetime);
    assert!(r.translator.rollover_corrected);
    // heading magnetic about 322–329°, true with WMM2025's 23.1°E, not the PB200's WMM2005 21.8°E
    let (mag, var, hdg) = (o.heading_mag.unwrap(), o.variation.unwrap(), o.heading.unwrap());
    assert!((320.0..331.0).contains(&mag), "{mag}");
    assert!((var - 23.1).abs() < 0.06, "{var}");
    assert!(((hdg - mag - var).rem_euclid(360.0)).abs() < 0.11, "{hdg} {mag} {var}");
    // wind: apparent and true direction; weather: air temperature and pressure
    assert!(o.aws.is_some() && o.awa.is_some() && o.twd.is_some());
    assert!((5.0..20.0).contains(&o.air_temp.unwrap()), "{:?}", o.air_temp);
    assert!((980.0..990.0).contains(&o.pressure.unwrap()), "{:?}", o.pressure);
    // heel and pitch, rate of turn
    assert!(o.heel.is_some() && o.pitch.is_some() && o.rot.is_some());
    // GNSS quality: 3D fix, HDOP 0.8 (129539's, the same as 129029's here), in GGA too
    assert_eq!(o.fix_dim, Some(3.0));
    assert!((o.hdop.unwrap() - 0.8).abs() < 0.01, "{:?}", o.hdop);
    assert!(r.sentences.iter().rfind(|s| s.starts_with("$GPGGA")).is_some_and(|s| s.split(',').nth(8) == Some("0.80")));
    assert_eq!(o.datum.as_deref(), Some("W84"));
    // every position sentence one GPS stream, none dropped for going back in time
    assert_eq!(r.ignored, 0);
    assert_eq!(r.streams.count(), 1);
    // satellites in view (GSV) for the sky view
    assert!(r.sentences.iter().any(|s| s.starts_with("$GPGSV,3,1,")), "{:?}", r.sentences.iter().find(|s| s.contains("GSV")));
    // the PB200's GNSS sentences labelled as its own: one GPS stream, keyed by its address
    // (no address claims in this capture: by its address, after the 5 s hold)
    assert_eq!(r.streams.in_use(), Some("N2K@36"));
    // the device, named
    let summary = r.translator.summary().join("\n");
    assert!(summary.contains("Address 36") || summary.contains("PB200"), "{summary}");
    assert!(summary.contains("rollover"), "{summary}");
}

#[test]
fn start_up_names_the_devices() {
    let r = run("morgane-startup.csv");
    let names: Vec<String> = r.translator.devices().map(|d| d.label()).collect();
    assert!(names.iter().any(|n| n == "PB200 WeatherStation (Airmar, address 36)"), "{names:?}");
    assert!(names.iter().any(|n| n.starts_with("RD-33 (Furuno")), "{names:?}");
    assert_eq!(r.ignored, 0);
    assert!(r.observation.lat.is_some());
    // it said who it is minutes in: its lasting key from that, its GPS stream unchanged
    let st = r.translator.status();
    let pb200 = st.devices.iter().find(|d| d.address == 36).unwrap();
    assert!(pb200.key.starts_with("N2K-") && pb200.stream == "N2K@36", "{pb200:?}");
    assert_eq!(r.streams.count(), 1);
}
