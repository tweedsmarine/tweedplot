//! Turn an NMEA 2000 recording into the NMEA 0183 sentences TweedPlot makes of it, to check what
//! a bus will give before going to the boat: `cargo run -p n2k --example n2k_to_0183 -- <file>`
//! with a capture's raw `.ngt` (the NGT-1's bytes) or `.csv` (canboat plain). The sentences go
//! to standard output; a count of messages, bad checksums and the devices found to standard error.

use n2k::actisense::{n2k_of, Framer};
use n2k::{parse_plain, Out, Translator};

fn main() {
    let Some(path) = std::env::args().nth(1) else {
        eprintln!("usage: n2k_to_0183 <capture.ngt | capture.csv>");
        std::process::exit(2);
    };
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let mut t = Translator::new();
    let (mut messages, mut bad, mut sentences, mut ais) = (0u64, 0u64, 0u64, 0u64);
    let mut emit = |t: &mut Translator, m: &n2k::N2k, now: f64, mono: f64| {
        for out in t.push(m, now, mono) {
            match out {
                Out::Sentence(s) => {
                    sentences += 1;
                    println!("{s}");
                }
                Out::Ais(u) => {
                    ais += 1;
                    println!("# AIS {u:?}");
                }
            }
        }
    };
    // no time of day in either file to go by for the steady clock: the messages' own order, a
    // tenth of a second apart (the capture's times are used for the .csv)
    let start = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    if path.ends_with(".csv") {
        let text = String::from_utf8_lossy(&bytes);
        for (i, line) in text.lines().enumerate() {
            if let Some((_, m)) = parse_plain(line) {
                messages += 1;
                let mono = i as f64 * 0.01;
                emit(&mut t, &m, start + mono, mono);
            }
        }
    } else {
        let mut framer = Framer::default();
        let mut out = Vec::new();
        framer.feed(&bytes, &mut out);
        for (i, b) in out.iter().enumerate() {
            if !b.ok {
                bad += 1;
                continue;
            }
            if let Some(m) = n2k_of(b) {
                messages += 1;
                // the NGT-1's own clock (ms) when it has one
                let mono = if m.ngt_ms > 0 { f64::from(m.ngt_ms) / 1000.0 } else { i as f64 * 0.01 };
                emit(&mut t, &m, start + mono, mono);
            }
        }
    }
    eprintln!("{messages} messages, {bad} bad checksums, {sentences} sentences, {ais} AIS updates");
    for line in t.summary() {
        eprintln!("  {line}");
    }
}
