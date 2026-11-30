//! NMEA 2000 capture from an Actisense NGT-1 (USB serial), to build direct NMEA 2000 support
//! from real data. Read-only: the only thing sent to the NGT-1 is, if asked, the command that
//! makes it pass every PGN on the bus ("receive all", as canboat's actisense-serial does).
//!
//! The NGT-1 speaks Actisense's BST framing at 115200 baud: DLE STX, a command byte, a length,
//! the data (any DLE doubled), a checksum making the bytes sum to 0, DLE ETX. Command 0x93 is an
//! NMEA 2000 message received (fast packets already put together by the NGT-1): priority, PGN
//! (3 bytes LE), destination, source, the NGT-1's time (4 bytes LE, ms), length, data. 0xA0 is
//! the NGT-1's own replies.
//!
//! A capture writes two files in the logs folder (`n2k/`): the raw bytes as they came
//! (`.ngt`), and each message as a line of canboat's plain format (`.csv`:
//! `time,prio,pgn,src,dst,len,hex,…`; notes typed during the test as `# time note …`), which
//! canboat's `analyzer` reads.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const DLE: u8 = 0x10;
pub const STX: u8 = 0x02;
pub const ETX: u8 = 0x03;
pub const N2K_MSG_RECEIVED: u8 = 0x93;
pub const NGT_MSG_RECEIVED: u8 = 0xA0;
pub const NGT_MSG_SEND: u8 = 0xA1;

/// One BST message: its command and data, and whether its checksum was right.
#[derive(Debug, Clone, PartialEq)]
pub struct Bst {
    pub cmd: u8,
    pub data: Vec<u8>,
    pub ok: bool,
}

/// Splits the NGT-1's byte stream into BST messages (feed it bytes as they come).
#[derive(Default)]
pub struct Framer {
    inside: bool,
    escaped: bool,
    buf: Vec<u8>,
}

impl Framer {
    pub fn feed(&mut self, bytes: &[u8], out: &mut Vec<Bst>) {
        for &b in bytes {
            if self.escaped {
                self.escaped = false;
                match b {
                    STX => {
                        self.inside = true;
                        self.buf.clear();
                    }
                    ETX if self.inside => {
                        self.inside = false;
                        if let Some(m) = Self::message(&self.buf) {
                            out.push(m);
                        }
                        self.buf.clear();
                    }
                    DLE if self.inside => self.buf.push(DLE),
                    _ => {
                        // a stray DLE pair: drop what was being gathered
                        self.inside = false;
                        self.buf.clear();
                    }
                }
            } else if b == DLE {
                self.escaped = true;
            } else if self.inside {
                self.buf.push(b);
                if self.buf.len() > 600 {
                    self.inside = false;
                    self.buf.clear();
                }
            }
        }
    }

    /// cmd, len, data[len], checksum: the bytes sum to 0 (mod 256) when it is right.
    fn message(b: &[u8]) -> Option<Bst> {
        if b.len() < 3 {
            return None;
        }
        let cmd = b[0];
        let len = b[1] as usize;
        let data = b.get(2..2 + len)?.to_vec();
        let sum = b.iter().take(2 + len + 1).fold(0u8, |s, &x| s.wrapping_add(x));
        Some(Bst { cmd, data, ok: b.len() == len + 3 && sum == 0 })
    }
}

/// A BST message for the NGT-1: DLE STX, command, length, data, checksum, DLE ETX (DLEs doubled).
pub fn frame(cmd: u8, data: &[u8]) -> Vec<u8> {
    let mut body = vec![cmd, data.len() as u8];
    body.extend_from_slice(data);
    let sum = body.iter().fold(0u8, |s, &x| s.wrapping_add(x));
    body.push(0u8.wrapping_sub(sum));
    let mut out = vec![DLE, STX];
    for b in body {
        if b == DLE {
            out.push(DLE);
        }
        out.push(b);
    }
    out.extend_from_slice(&[DLE, ETX]);
    out
}

/// "Receive all": the NGT-1 passes every PGN on the bus, not only its default list.
pub fn rx_all_command() -> Vec<u8> {
    frame(NGT_MSG_SEND, &[0x11, 0x02, 0x00])
}

/// An NMEA 2000 message from a 0x93 BST message.
#[derive(Debug, Clone, PartialEq)]
pub struct N2k {
    pub prio: u8,
    pub pgn: u32,
    pub dst: u8,
    pub src: u8,
    pub ngt_ms: u32,
    pub data: Vec<u8>,
}

pub fn n2k_of(m: &Bst) -> Option<N2k> {
    let d = &m.data;
    if m.cmd != N2K_MSG_RECEIVED || d.len() < 11 {
        return None;
    }
    let len = d[10] as usize;
    Some(N2k {
        prio: d[0],
        pgn: u32::from(d[1]) | u32::from(d[2]) << 8 | u32::from(d[3]) << 16,
        dst: d[4],
        src: d[5],
        ngt_ms: u32::from_le_bytes([d[6], d[7], d[8], d[9]]),
        data: d.get(11..11 + len)?.to_vec(),
    })
}

/// The line canboat's analyzer reads: time,prio,pgn,src,dst,len,hex,…
pub fn plain_line(time: &str, m: &N2k) -> String {
    let mut s = format!("{time},{},{},{},{},{}", m.prio, m.pgn, m.src, m.dst, m.data.len());
    for b in &m.data {
        s.push_str(&format!(",{b:02x}"));
    }
    s
}

/// Names for the PGNs most likely on a boat's bus (for the live list only).
pub fn pgn_name(pgn: u32) -> &'static str {
    match pgn {
        59392 => "ISO acknowledgement",
        59904 => "ISO request",
        60928 => "ISO address claim",
        126208 => "Group function",
        126464 => "PGN list",
        126992 => "System time",
        126993 => "Heartbeat",
        126996 => "Product information",
        126998 => "Configuration information",
        127237 => "Heading/track control (autopilot)",
        127245 => "Rudder",
        127250 => "Vessel heading",
        127251 => "Rate of turn",
        127257 => "Attitude",
        127258 => "Magnetic variation",
        127488 => "Engine, rapid",
        127489 => "Engine, dynamic",
        127493 => "Transmission",
        127505 => "Fluid level",
        127508 => "Battery status",
        128259 => "Speed through water",
        128267 => "Water depth",
        128275 => "Distance log",
        129025 => "Position, rapid",
        129026 => "COG & SOG, rapid",
        129029 => "GNSS position",
        129033 => "Time & date",
        129038 => "AIS class A position",
        129039 => "AIS class B position",
        129040 => "AIS class B extended",
        129041 => "AIS aid to navigation",
        129283 => "Cross track error",
        129284 => "Navigation data",
        129285 => "Route/waypoint",
        129539 => "GNSS DOPs",
        129540 => "GNSS satellites in view",
        129794 => "AIS class A static",
        129809 => "AIS class B static A",
        129810 => "AIS class B static B",
        130306 => "Wind",
        130310 => "Environment (outside)",
        130311 => "Environment",
        130312 => "Temperature",
        130313 => "Humidity",
        130314 => "Pressure",
        130316 => "Temperature, extended",
        130577 => "Direction data",
        _ => "",
    }
}

#[derive(Default, Clone, serde::Serialize)]
pub struct PgnStat {
    pub pgn: u32,
    pub name: &'static str,
    pub count: u64,
    pub sources: Vec<u8>,
    pub last: String,
}

#[derive(Default)]
struct Shared {
    running: bool,
    file: String,
    bytes: u64,
    frames: u64,
    bad: u64,
    ngt: u64,
    error: String,
    pgns: BTreeMap<u32, PgnStat>,
    notes: Vec<String>,
}

struct Capture {
    stop: Arc<AtomicBool>,
    shared: Arc<Mutex<Shared>>,
}

static CAPTURE: Mutex<Option<Capture>> = Mutex::new(None);
static LAST: Mutex<Option<Arc<Mutex<Shared>>>> = Mutex::new(None);

pub fn capture_dir(app: &tauri::AppHandle) -> PathBuf {
    crate::live::log_dir(app).unwrap_or_else(|| PathBuf::from("logs")).join("n2k")
}

fn now_text() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Start capturing from `port` (an NGT-1). `rx_all`: ask it for every PGN first.
#[tauri::command(async)]
pub fn n2k_capture_start(app: tauri::AppHandle, port: String, baud: Option<u32>, rx_all: bool) -> Result<String, String> {
    let mut cap = CAPTURE.lock().unwrap_or_else(|e| e.into_inner());
    if cap.is_some() {
        return Err("A capture is already running: stop it first.".into());
    }
    let baud = baud.unwrap_or(115_200);
    let mut serial = serialport::new(&port, baud)
        .timeout(Duration::from_millis(250))
        .open()
        .map_err(|e| format!("Could not open {port}: {e}. Is it set up as an NMEA 0183 input too? Turn that off for the capture."))?;
    let dir = capture_dir(&app);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stem = format!("n2k-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    let raw_path = dir.join(format!("{stem}.ngt"));
    let csv_path = dir.join(format!("{stem}.csv"));
    let mut raw = std::io::BufWriter::new(std::fs::File::create(&raw_path).map_err(|e| e.to_string())?);
    let mut csv = std::io::BufWriter::new(std::fs::File::create(&csv_path).map_err(|e| e.to_string())?);
    let version = env!("CARGO_PKG_VERSION");
    let _ = writeln!(csv, "# TweedPlot {version} NMEA 2000 capture, {port} at {baud} baud, receive all: {rx_all}, started {}", now_text());
    if rx_all {
        serial.write_all(&rx_all_command()).map_err(|e| format!("Could not send to {port}: {e}"))?;
        let _ = writeln!(csv, "# {} sent: receive all PGNs", now_text());
    }
    let stop = Arc::new(AtomicBool::new(false));
    let shared = Arc::new(Mutex::new(Shared { running: true, file: csv_path.to_string_lossy().into(), ..Default::default() }));
    let (stop2, shared2) = (stop.clone(), shared.clone());
    std::thread::spawn(move || {
        let mut framer = Framer::default();
        let mut buf = [0u8; 4096];
        let mut msgs = Vec::new();
        let mut flushed = std::time::Instant::now();
        while !stop2.load(Ordering::Relaxed) {
            match serial.read(&mut buf) {
                Ok(0) => {}
                Ok(n) => {
                    let _ = raw.write_all(&buf[..n]);
                    msgs.clear();
                    framer.feed(&buf[..n], &mut msgs);
                    let t = now_text();
                    let mut sh = shared2.lock().unwrap_or_else(|e| e.into_inner());
                    sh.bytes += n as u64;
                    for m in &msgs {
                        if !m.ok {
                            sh.bad += 1;
                            continue;
                        }
                        if m.cmd == NGT_MSG_RECEIVED {
                            sh.ngt += 1;
                            let hex: Vec<String> = m.data.iter().map(|b| format!("{b:02x}")).collect();
                            let _ = writeln!(csv, "# {t} NGT-1 reply: {}", hex.join(" "));
                            continue;
                        }
                        if let Some(n2k) = n2k_of(m) {
                            sh.frames += 1;
                            let _ = writeln!(csv, "{}", plain_line(&t, &n2k));
                            let st = sh.pgns.entry(n2k.pgn).or_insert_with(|| PgnStat { pgn: n2k.pgn, name: pgn_name(n2k.pgn), ..Default::default() });
                            st.count += 1;
                            if !st.sources.contains(&n2k.src) {
                                st.sources.push(n2k.src);
                                st.sources.sort_unstable();
                            }
                            st.last = n2k.data.iter().take(16).map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(" ");
                        }
                    }
                    let notes: Vec<String> = std::mem::take(&mut sh.notes);
                    drop(sh);
                    for note in notes {
                        let _ = writeln!(csv, "# {t} note: {note}");
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {
                    let notes: Vec<String> = std::mem::take(&mut shared2.lock().unwrap_or_else(|e| e.into_inner()).notes);
                    for note in notes {
                        let _ = writeln!(csv, "# {} note: {note}", now_text());
                    }
                }
                Err(e) => {
                    shared2.lock().unwrap_or_else(|e| e.into_inner()).error = format!("Reading stopped: {e}");
                    break;
                }
            }
            if flushed.elapsed() > Duration::from_secs(2) {
                let _ = raw.flush();
                let _ = csv.flush();
                flushed = std::time::Instant::now();
            }
        }
        let _ = writeln!(csv, "# stopped {}", now_text());
        let _ = raw.flush();
        let _ = csv.flush();
        shared2.lock().unwrap_or_else(|e| e.into_inner()).running = false;
    });
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = Some(shared.clone());
    *cap = Some(Capture { stop, shared });
    Ok(csv_path.to_string_lossy().into())
}

#[tauri::command]
pub fn n2k_capture_stop() {
    if let Some(c) = CAPTURE.lock().unwrap_or_else(|e| e.into_inner()).take() {
        c.stop.store(true, Ordering::Relaxed);
    }
}

/// A note in the capture (what was done on the bus then: "autopilot engaged", "engine started").
#[tauri::command]
pub fn n2k_capture_note(text: String) -> Result<(), String> {
    let cap = CAPTURE.lock().unwrap_or_else(|e| e.into_inner());
    let c = cap.as_ref().ok_or("No capture is running.")?;
    let text: String = text.chars().filter(|c| !c.is_control()).take(300).collect();
    c.shared.lock().unwrap_or_else(|e| e.into_inner()).notes.push(text);
    Ok(())
}

/// How the capture is going (or the last one went): counts, PGNs seen, the file, any error.
#[tauri::command]
pub fn n2k_capture_status(app: tauri::AppHandle) -> serde_json::Value {
    let last = LAST.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let dir = capture_dir(&app).to_string_lossy().to_string();
    let Some(sh) = last else {
        return serde_json::json!({ "running": false, "dir": dir });
    };
    let sh = sh.lock().unwrap_or_else(|e| e.into_inner());
    serde_json::json!({
        "running": sh.running, "file": sh.file, "dir": dir, "bytes": sh.bytes, "frames": sh.frames,
        "bad": sh.bad, "ngt": sh.ngt, "error": sh.error, "pgns": sh.pgns.values().collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip_with_escaped_dle() {
        // heading (127250) from source 0x10, a DLE, with a DLE in the data too
        let data = [0x02u8, 0x12, 0xf1, 0x01, 0xff, 0x10, 0x00, 0x00, 0x00, 0x00, 0x02, 0x10, 0x20];
        let bytes = frame(N2K_MSG_RECEIVED, &data);
        let mut f = Framer::default();
        let mut out = Vec::new();
        // noise first, then the message in two pieces
        f.feed(&[0x55, 0x10, 0x55], &mut out);
        f.feed(&bytes[..5], &mut out);
        f.feed(&bytes[5..], &mut out);
        assert_eq!(out.len(), 1);
        assert!(out[0].ok);
        assert_eq!(out[0].data, data);
        let m = n2k_of(&out[0]).unwrap();
        assert_eq!((m.prio, m.pgn, m.dst, m.src), (2, 127250, 0xff, 0x10));
        assert_eq!(m.data, vec![0x10, 0x20]);
    }

    #[test]
    fn checksum_caught() {
        let mut bytes = frame(N2K_MSG_RECEIVED, &[2, 0x12, 0xf1, 0x01, 0xff, 7, 0, 0, 0, 0, 1, 9]);
        let n = bytes.len();
        bytes[n - 4] ^= 0x01; // a data byte changed
        let mut f = Framer::default();
        let mut out = Vec::new();
        f.feed(&bytes, &mut out);
        assert_eq!(out.len(), 1);
        assert!(!out[0].ok);
    }

    #[test]
    fn rx_all_is_canboats() {
        // A1 03 11 02 00, checksum 0x100 - (0xA1+3+0x11+2) = 0x49
        assert_eq!(rx_all_command(), vec![DLE, STX, 0xA1, 0x03, 0x11, 0x02, 0x00, 0x49, DLE, ETX]);
    }

    #[test]
    fn plain_line_for_canboat() {
        let m = N2k { prio: 2, pgn: 127250, dst: 255, src: 7, ngt_ms: 0, data: vec![0xff, 0x7c, 0x2b] };
        assert_eq!(plain_line("2026-12-01T01:02:03.004Z", &m), "2026-12-01T01:02:03.004Z,2,127250,7,255,3,ff,7c,2b");
    }
}
