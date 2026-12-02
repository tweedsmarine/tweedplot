//! NMEA 2000 for TweedPlot: the Actisense NGT-1's framing ([`actisense`]), and NMEA 2000
//! messages translated into the NMEA 0183 sentences the rest of the app already understands
//! ([`translate`]), so a bus feeds the multiplexer like any other input. The only messages sent
//! onto the bus are ISO requests asking devices to identify themselves.

pub mod actisense;
pub mod nav;
pub mod translate;
pub mod txlist;
pub mod wmm;

pub use actisense::{iso_request, parse_plain, N2k};
pub use translate::{Out, Translator};
