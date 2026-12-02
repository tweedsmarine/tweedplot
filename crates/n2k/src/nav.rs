//! The leg being navigated as NMEA 2000, what chart plotters send for an autopilot in Track/Nav
//! mode and for displays: cross-track error (129283), navigation data (129284: distance and
//! bearings to the mark, arrival, ETA) and route/waypoint information (129285: the leg's two
//! marks, by number, name and position). The same leg as the NMEA 0183 output
//! (`marine_nmea::autopilot::AutopilotNav`). Field layouts as canboat's PGN database.
//!
//! Cross-track error: + = the boat is right of the track (steer left), as in the NMEA 0183
//! sentences (RMB/XTE "L") and Signal K's conversions to and from 129283.

use marine_nmea::autopilot::{waypoint_id, AutopilotNav};

/// Priorities, as canboat gives them.
pub const PRIO_XTE: u8 = 3;
pub const PRIO_NAV: u8 = 3;
pub const PRIO_ROUTE: u8 = 6;

const NM: f64 = 1852.0;

fn u16_or_na(v: Option<f64>) -> [u8; 2] {
    v.filter(|v| v.is_finite() && (0.0..65_533.0).contains(v)).map_or(0xFFFF, |v| v.round() as u16).to_le_bytes()
}

/// A bearing (degrees) in 1e-4 rad.
fn bearing(deg: f64) -> [u8; 2] {
    u16_or_na(deg.is_finite().then(|| deg.rem_euclid(360.0).to_radians() * 1e4))
}

/// Latitude/longitude in 1e-7 degrees.
fn coord(deg: Option<f64>) -> [u8; 4] {
    deg.filter(|d| d.is_finite() && d.abs() <= 180.0).map_or(0x7FFF_FFFF, |d| (d * 1e7).round() as i32).to_le_bytes()
}

/// A STRING_LAU: length (counting itself and the encoding byte), 1 (ASCII), the text.
fn lau(text: &str) -> Vec<u8> {
    let text: Vec<u8> = text.chars().filter(|c| c.is_ascii() && !c.is_ascii_control()).map(|c| c as u8).take(32).collect();
    let mut out = vec![text.len() as u8 + 2, 1];
    out.extend(text);
    out
}

/// 129283 cross-track error: SID, mode (autonomous) and "navigation terminated", XTE (0.01 m).
pub fn xte(sid: u8, nav: Option<&AutopilotNav>) -> Vec<u8> {
    let terminated = nav.is_none();
    let mut d = vec![sid, (u8::from(terminated) << 6) | 0b0011_0000];
    let xte = nav.map_or(0x7FFF_FFFF, |n| (n.xte_nm * NM * 100.0).round().clamp(-2.0e9, 2.0e9) as i32);
    d.extend_from_slice(&xte.to_le_bytes());
    d.extend_from_slice(&[0xFF, 0xFF]);
    d
}

/// 129284 navigation data: SID, distance to the mark (0.01 m), bearings true, perpendicular
/// crossed and arrival circle entered, great circle, ETA (when making way towards it), bearing
/// origin to mark and boat to mark, the two marks' numbers, the mark's position, closing velocity.
/// `now`: seconds since 1970, for the ETA.
pub fn navigation_data(sid: u8, nav: &AutopilotNav, origin_no: u32, dest_no: u32, now: f64) -> Vec<u8> {
    let mut d = vec![sid];
    d.extend_from_slice(&((nav.range_nm.max(0.0) * NM * 100.0).round().min(4.0e9) as u32).to_le_bytes());
    // reference 0 true, perpendicular crossed, arrival circle entered, calculation 0 great circle
    d.push(u8::from(nav.passed) << 2 | u8::from(nav.arrived) << 4);
    match nav.vmc_kn.filter(|v| *v > 0.1) {
        Some(vmc) => {
            let eta = now + nav.range_nm / vmc * 3600.0;
            d.extend_from_slice(&((eta.rem_euclid(86_400.0) * 1e4).round() as u32 % 864_000_000).to_le_bytes());
            d.extend_from_slice(&((eta / 86_400.0).floor() as u16).to_le_bytes());
        }
        None => d.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]),
    }
    d.extend_from_slice(&bearing(nav.bearing_leg_true));
    d.extend_from_slice(&bearing(nav.bearing_true));
    d.extend_from_slice(&origin_no.to_le_bytes());
    d.extend_from_slice(&dest_no.to_le_bytes());
    d.extend_from_slice(&coord(Some(nav.dest_lat)));
    d.extend_from_slice(&coord(Some(nav.dest_lon)));
    let vmc = nav.vmc_kn.map_or(0x7FFF, |v| (v / 1.943_844_5 * 100.0).round().clamp(-32_000.0, 32_000.0) as i16);
    d.extend_from_slice(&vmc.to_le_bytes());
    d
}

/// 129285 route/waypoint information: the leg's two marks (numbers, names, positions), from the
/// origin; forward; route name "TweedPlot".
/// `route`: the route's ID, new for each leg, so a display that keeps route information by
/// route takes the new leg's marks (the RD-33 on Morgane went on asking for 129285 after the
/// first leg while the ID stayed the same).
pub fn route_information(nav: &AutopilotNav, origin_no: u32, dest_no: u32, route: u16) -> Vec<u8> {
    let mut d = Vec::new();
    d.extend_from_slice(&(origin_no as u16).to_le_bytes()); // start RPS: the first item's number
    d.extend_from_slice(&2u16.to_le_bytes());
    d.extend_from_slice(&0u16.to_le_bytes()); // database
    d.extend_from_slice(&route.to_le_bytes());
    d.push(0b1110_0000); // direction forward, no supplementary data, reserved bits 1
    d.extend(lau("TweedPlot"));
    d.push(0xFF);
    let marks = [(origin_no, &nav.origin_id, nav.origin_lat, nav.origin_lon), (dest_no, &nav.dest_id, Some(nav.dest_lat), Some(nav.dest_lon))];
    for (no, name, lat, lon) in marks {
        d.extend_from_slice(&(no as u16).to_le_bytes());
        d.extend(lau(&waypoint_id(name)));
        d.extend_from_slice(&coord(lat));
        d.extend_from_slice(&coord(lon));
    }
    d
}

/// The numbers of the leg's marks: a new pair each time the mark steered for changes, so a
/// display doesn't keep the old mark's name for the new one.
#[derive(Debug, Default)]
pub struct LegNumbers {
    last: Option<(String, i64, i64)>,
    origin: u32,
    sid: u8,
    route: u16,
    /// Number every leg 0 → 1, as the first (the route ID still changes): for trying displays.
    pub restart: bool,
}

impl LegNumbers {
    /// (origin, destination) for this leg, and whether it is a new leg.
    pub fn numbers(&mut self, nav: &AutopilotNav) -> (u32, u32, bool) {
        let key = (nav.dest_id.clone(), (nav.dest_lat * 1e6).round() as i64, (nav.dest_lon * 1e6).round() as i64);
        let new = self.last.as_ref() != Some(&key);
        if new {
            if self.last.is_some() {
                self.origin = (self.origin + 1) % 60_000;
                self.route = (self.route + 1) % 60_000;
            }
            self.last = Some(key);
        }
        if self.restart {
            return (0, 1, new);
        }
        (self.origin, self.origin + 1, new)
    }

    /// The route ID of this leg.
    pub fn route(&self) -> u16 {
        self.route
    }

    /// The next sequence ID (0–252), the same for the messages of one moment.
    pub fn sid(&mut self) -> u8 {
        self.sid = (self.sid + 1) % 253;
        self.sid
    }

    /// Navigation has stopped: the next leg is a new one.
    pub fn stop(&mut self) {
        self.last = None;
        self.origin = (self.origin + 2) % 60_000;
        self.route = (self.route + 1) % 60_000;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nav() -> AutopilotNav {
        AutopilotNav {
            xte_nm: 0.123,
            origin_id: "Current Basin".into(),
            dest_id: "French Pass".into(),
            dest_lat: -40.9333,
            dest_lon: 173.8260,
            range_nm: 3.31,
            bearing_true: 54.2,
            bearing_leg_true: 51.0,
            vmc_kn: Some(8.0),
            steer_true: Some(48.3),
            arrived: false,
            passed: false,
            arrival_radius_nm: Some(0.05),
            variation: Some(22.0),
            origin_lat: Some(-41.2637),
            origin_lon: Some(173.2801),
        }
    }

    fn i32_at(d: &[u8], o: usize) -> i32 {
        i32::from_le_bytes(d[o..o + 4].try_into().unwrap())
    }

    #[test]
    fn cross_track_error_right_of_track_is_positive() {
        let d = xte(7, Some(&nav()));
        assert_eq!(d.len(), 8);
        assert_eq!(d[0], 7);
        // mode autonomous (0), reserved bits 1, not terminated
        assert_eq!(d[1], 0b0011_0000);
        // 0.123 NM = 227.80 m
        assert_eq!(i32_at(&d, 2), 22_780);
        let mut left = nav();
        left.xte_nm = -0.05;
        assert_eq!(i32_at(&xte(0, Some(&left)), 2), -9_260);
        // stopped: terminated, XTE not available
        let d = xte(1, None);
        assert_eq!(d[1] >> 6 & 3, 1);
        assert_eq!(i32_at(&d, 2), 0x7FFF_FFFF);
    }

    #[test]
    fn navigation_data_fields() {
        let mut n = nav();
        n.arrived = true;
        let d = navigation_data(9, &n, 4, 5, 1_796_083_200.0);
        assert_eq!(d.len(), 34);
        assert_eq!(u32::from_le_bytes(d[1..5].try_into().unwrap()), 613_012); // 3.31 NM, cm
        assert_eq!(d[5], 0b0001_0000); // true, not crossed, arrived, great circle
                                       // ETA: 3.31 NM at 8 kn = 24.825 min after midnight 1 Dec 2026
        assert_eq!(u32::from_le_bytes(d[6..10].try_into().unwrap()), 14_895_000);
        assert_eq!(u16::from_le_bytes(d[10..12].try_into().unwrap()), 20_788);
        assert_eq!(u16::from_le_bytes(d[12..14].try_into().unwrap()), 8_901); // 51.0°
        assert_eq!(u16::from_le_bytes(d[14..16].try_into().unwrap()), 9_460); // 54.2°
        assert_eq!((u32::from_le_bytes(d[16..20].try_into().unwrap()), u32::from_le_bytes(d[20..24].try_into().unwrap())), (4, 5));
        assert_eq!((i32_at(&d, 24), i32_at(&d, 28)), (-409_333_000, 1_738_260_000));
        assert_eq!(i16::from_le_bytes(d[32..34].try_into().unwrap()), 412); // 8 kn
                                                                            // not closing: no ETA
        n.vmc_kn = None;
        assert_eq!(&navigation_data(9, &n, 4, 5, 0.0)[6..12], &[0xFF; 6]);
    }

    #[test]
    fn route_information_lists_the_two_marks() {
        let d = route_information(&nav(), 4, 5, 3);
        assert_eq!(&d[0..8], &[4, 0, 2, 0, 0, 0, 3, 0]);
        assert_eq!(d[8], 0b1110_0000);
        // route name "TweedPlot", then a reserved byte
        assert_eq!(&d[9..11], &[11, 1]);
        assert_eq!(&d[11..20], b"TweedPlot");
        assert_eq!(d[20], 0xFF);
        // first mark: 4, "Current" (8 characters at most, as the NMEA 0183 IDs), its position
        assert_eq!(&d[21..23], &[4, 0]);
        assert_eq!(&d[23..25], &[9, 1]);
        assert_eq!(&d[25..32], b"Current");
        assert_eq!((i32_at(&d, 32), i32_at(&d, 36)), (-412_637_000, 1_732_801_000));
        // second: 5, "French P"
        assert_eq!(&d[40..42], &[5, 0]);
        assert_eq!(&d[42..44], &[10, 1]);
        assert_eq!(&d[44..52], b"French P");
        assert_eq!((i32_at(&d, 52), i32_at(&d, 56)), (-409_333_000, 1_738_260_000));
        assert_eq!(d.len(), 60);
    }

    #[test]
    fn a_new_mark_gets_new_numbers() {
        let mut ln = LegNumbers::default();
        assert_eq!(ln.numbers(&nav()), (0, 1, true));
        assert_eq!(ln.numbers(&nav()), (0, 1, false));
        let mut next = nav();
        next.dest_id = "Wellington".into();
        next.dest_lat = -41.3;
        assert_eq!(ln.numbers(&next), (1, 2, true));
        assert_eq!(ln.route(), 1);
        ln.stop();
        assert!(ln.numbers(&next).2);
        assert_eq!(ln.route(), 2);
        // every leg numbered as the first, the route still new
        let mut ln = LegNumbers { restart: true, ..Default::default() };
        ln.numbers(&nav());
        assert_eq!(ln.numbers(&next), (0, 1, true));
        assert_eq!(ln.route(), 1);
    }
}
