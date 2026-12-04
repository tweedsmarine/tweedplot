//! Actisense NGT-1 framing (BST) and NMEA 2000 messages, and canboat's plain text format.
//!
//! The NGT-1 speaks Actisense's BST framing at 115200 baud: DLE STX, a command byte, a length,
//! the data (any DLE doubled), a checksum making the bytes sum to 0, DLE ETX. Command 0x93 is an
//! NMEA 2000 message received (fast packets already put together by the NGT-1): priority, PGN
//! (3 bytes LE), destination, source, the NGT-1's time (4 bytes LE, ms), length, data. 0x94 is
//! one to send onto the bus. 0xA0/0xA1 are the NGT-1's own replies and commands.

pub const DLE: u8 = 0x10;
pub const STX: u8 = 0x02;
pub const ETX: u8 = 0x03;
pub const N2K_MSG_RECEIVED: u8 = 0x93;
pub const NGT_MSG_RECEIVED: u8 = 0xA0;
pub const NGT_MSG_SEND: u8 = 0xA1;
pub const N2K_MSG_SEND: u8 = 0x94;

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

/// An NMEA 2000 message for the NGT-1 to put on the bus (from the NGT-1's own address):
/// priority, PGN (3 bytes LE), destination (255 everyone), length, data.
pub fn send_command(prio: u8, pgn: u32, dst: u8, data: &[u8]) -> Vec<u8> {
    let p = pgn.to_le_bytes();
    let mut body = vec![prio, p[0], p[1], p[2], dst, data.len().min(223) as u8];
    body.extend_from_slice(&data[..data.len().min(223)]);
    frame(N2K_MSG_SEND, &body)
}

/// An ISO request (59904) for a PGN, to one device or to everyone (255): how a device is asked
/// for its address claim (60928) or product information (126996).
pub fn iso_request(pgn: u32, dst: u8) -> Vec<u8> {
    send_command(6, 59_904, dst, &pgn.to_le_bytes()[..3])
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

/// A line of canboat's plain format (`time,prio,pgn,src,dst,len,hex,…`), as TweedPlot's capture
/// writes it: the time as written, and the message. Comments (`#`) and anything malformed: None.
pub fn parse_plain(line: &str) -> Option<(String, N2k)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let mut f = line.split(',');
    let time = f.next()?.to_string();
    let prio = f.next()?.trim().parse().ok()?;
    let pgn = f.next()?.trim().parse().ok()?;
    let src = f.next()?.trim().parse().ok()?;
    let dst = f.next()?.trim().parse().ok()?;
    let len: usize = f.next()?.trim().parse().ok()?;
    let data: Vec<u8> = f.map(|h| u8::from_str_radix(h.trim(), 16)).collect::<Result<_, _>>().ok()?;
    (data.len() == len).then_some((time, N2k { prio, pgn, dst, src, ngt_ms: 0, data }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip_with_doubled_dle() {
        // a 0x93 message whose data has a DLE in it
        let mut data = vec![2, 0x12, 0xf1, 0x01, 255, 36, 0x10, 0, 0, 0, 3, 0x10, 0x20, 0x30];
        data[6] = DLE;
        let bytes = frame(N2K_MSG_RECEIVED, &data);
        let mut f = Framer::default();
        let mut out = Vec::new();
        // in two pieces, split inside the doubled DLE
        let cut = bytes.iter().position(|&b| b == DLE).unwrap() + 4;
        f.feed(&bytes[..cut], &mut out);
        f.feed(&bytes[cut..], &mut out);
        assert_eq!(out.len(), 1);
        assert!(out[0].ok);
        let m = n2k_of(&out[0]).unwrap();
        assert_eq!((m.pgn, m.src, m.data.clone()), (0x01f112, 36, vec![0x10, 0x20, 0x30]));
    }

    #[test]
    fn a_bad_checksum_is_marked() {
        let mut bytes = frame(N2K_MSG_RECEIVED, &[2, 0x12, 0xf1, 0x01, 255, 36, 0, 0, 0, 0, 1, 7]);
        let n = bytes.len();
        bytes[n - 3] ^= 1;
        let mut out = Vec::new();
        Framer::default().feed(&bytes, &mut out);
        assert!(!out[0].ok);
    }

    #[test]
    fn an_iso_request_for_product_information() {
        let bytes = iso_request(126_996, 36);
        // DLE STX, send, length 9, prio 6, PGN 59904 (00 EA 00), to 36, 3 bytes: 126996 (14 F0 01)
        assert_eq!(&bytes[..13], &[DLE, STX, N2K_MSG_SEND, 9, 6, 0x00, 0xEA, 0x00, 36, 3, 0x14, 0xF0, 0x01]);
        assert_eq!(bytes.iter().skip(2).take(bytes.len() - 4).fold(0u8, |a, b| a.wrapping_add(*b)), 0);
        assert_eq!(&bytes[bytes.len() - 2..], &[DLE, ETX]);
    }

    #[test]
    fn plain_lines() {
        let (t, m) = parse_plain("2026-12-01T02:46:11.445Z,2,129025,36,255,8,da,a8,67,e7,2a,72,48,67").unwrap();
        assert_eq!(t, "2026-12-01T02:46:11.445Z");
        assert_eq!((m.prio, m.pgn, m.src, m.dst, m.data.len()), (2, 129025, 36, 255, 8));
        assert!(parse_plain("# a note").is_none());
        assert!(parse_plain("x,2,129025,36,255,3,da,a8").is_none());
        assert_eq!(plain_line(&t, &m), "2026-12-01T02:46:11.445Z,2,129025,36,255,8,da,a8,67,e7,2a,72,48,67");
    }
}
