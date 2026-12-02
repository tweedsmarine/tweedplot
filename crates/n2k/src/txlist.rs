//! The NGT-1's transmit list: it puts onto the bus only the PGNs in its "Tx PGN Enable" list and
//! quietly drops the rest, so TweedPlot adds the PGNs it sends when it connects.
//!
//! The NGT-1 is configured with BEM commands, sent in BST message 0xA1 (the BEM id, then its
//! data). It answers each with a BST message 0xA0: the BEM id, a sequence number, the model
//! (u16), the serial number (u32), an error code (i32, 0 when done), then data (all little
//! endian), as in the Actisense SDK and as the NGT-1 on Morgane answered the operating mode
//! command (`a0 0e 11 01 0e 00 f4 04 02 00 00 00 00 00 02 00`).
//!
//! The steps, one at a time so each answer belongs to the command before it:
//! 1. Set Tx PGN Enable (0x47) for each PGN: PGN (u32), enable (1), rate and timeout
//!    0xFFFFFFFE ("the PGN's default"), no priority byte (the PGN's default priority), as canboat
//!    sends it. The answer's error code is 0 when the PGN was added, −996 when it was already in
//!    the list; anything else is a refusal.
//! 2. Only if a PGN was added: Activate PGN Enable Lists (0x4B), so the new list is used now,
//!    then Commit To EEPROM (0x01), so the NGT-1 keeps it when powered off. Nothing is written to
//!    the NGT-1's memory when every PGN was already there, so connecting doesn't wear it.

use crate::actisense::{frame, Bst, NGT_MSG_RECEIVED, NGT_MSG_SEND};

pub const BEM_COMMIT_EEPROM: u8 = 0x01;
pub const BEM_OPERATING_MODE: u8 = 0x11;
pub const BEM_TX_PGN_ENABLE: u8 = 0x47;
pub const BEM_ACTIVATE_LISTS: u8 = 0x4B;
pub const BEM_NEGATIVE_ACK: u8 = 0xF4;
/// The error code of an enable for a PGN already in the list.
pub const ALREADY_ENABLED: i32 = -996;

/// The PGNs TweedPlot puts on the bus: the ISO request (who is there), and the autopilot's
/// cross-track error, navigation data and route/waypoint information.
pub const SENT_PGNS: [u32; 4] = [59_904, 129_283, 129_284, 129_285];

/// How long to wait for an answer before asking again (once), then giving up on that step.
const WAIT: f64 = 2.0;

/// An answer from the NGT-1 to a BEM command (BST 0xA0).
#[derive(Debug, Clone, PartialEq)]
pub struct Bem {
    pub id: u8,
    pub seq: u8,
    pub model: u16,
    pub serial: u32,
    pub error: i32,
    pub data: Vec<u8>,
}

pub fn bem_of(m: &Bst) -> Option<Bem> {
    let d = &m.data;
    if m.cmd != NGT_MSG_RECEIVED || !m.ok || d.len() < 12 {
        return None;
    }
    Some(Bem {
        id: d[0],
        seq: d[1],
        model: u16::from_le_bytes([d[2], d[3]]),
        serial: u32::from_le_bytes([d[4], d[5], d[6], d[7]]),
        error: i32::from_le_bytes([d[8], d[9], d[10], d[11]]),
        data: d[12..].to_vec(),
    })
}

/// Set Tx PGN Enable: put a PGN in the NGT-1's transmit list (in its working copy; see Activate).
pub fn tx_pgn_enable(pgn: u32) -> Vec<u8> {
    let mut d = vec![BEM_TX_PGN_ENABLE];
    d.extend_from_slice(&pgn.to_le_bytes());
    d.push(1);
    d.extend_from_slice(&0xFFFF_FFFEu32.to_le_bytes());
    d.extend_from_slice(&0xFFFF_FFFEu32.to_le_bytes());
    frame(NGT_MSG_SEND, &d)
}

/// Activate PGN Enable Lists: the NGT-1 uses its changed lists from now.
pub fn activate_lists() -> Vec<u8> {
    frame(NGT_MSG_SEND, &[BEM_ACTIVATE_LISTS])
}

/// Commit To EEPROM: the NGT-1 keeps its settings when powered off.
pub fn commit_eeprom() -> Vec<u8> {
    frame(NGT_MSG_SEND, &[BEM_COMMIT_EEPROM])
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Outcome {
    Added,
    Already,
    Refused(i32),
    NoAnswer,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Step {
    Idle,
    Enabling(usize),
    Activating,
    Saving,
    Done,
}

/// Brings the NGT-1's transmit list up to date: `start` when the port opens, then every
/// answer from the NGT-1 to `on_bem` and the time to `tick`; each returns the bytes to send.
#[derive(Debug, Clone)]
pub struct TxList {
    pgns: Vec<u32>,
    results: Vec<Option<Outcome>>,
    step: Step,
    asked_at: f64,
    retried: bool,
    activated: Option<Result<(), i32>>,
    saved: Option<Result<(), i32>>,
}

impl TxList {
    pub fn new(pgns: &[u32]) -> Self {
        Self { pgns: pgns.to_vec(), results: vec![None; pgns.len()], step: Step::Idle, asked_at: 0.0, retried: false, activated: None, saved: None }
    }

    pub fn start(&mut self, mono: f64) -> Vec<Vec<u8>> {
        self.go(Step::Enabling(0), mono)
    }

    pub fn done(&self) -> bool {
        self.step == Step::Done
    }

    /// What is being waited for and the bytes to ask for it.
    fn command(&self) -> Option<(u8, Vec<u8>)> {
        match self.step {
            Step::Enabling(i) => Some((BEM_TX_PGN_ENABLE, tx_pgn_enable(self.pgns[i]))),
            Step::Activating => Some((BEM_ACTIVATE_LISTS, activate_lists())),
            Step::Saving => Some((BEM_COMMIT_EEPROM, commit_eeprom())),
            Step::Idle | Step::Done => None,
        }
    }

    fn go(&mut self, step: Step, mono: f64) -> Vec<Vec<u8>> {
        let step = match step {
            Step::Enabling(i) if i >= self.pgns.len() => {
                if self.results.contains(&Some(Outcome::Added)) {
                    Step::Activating
                } else {
                    Step::Done
                }
            }
            s => s,
        };
        self.step = step;
        self.asked_at = mono;
        self.retried = false;
        self.command().map(|(_, bytes)| vec![bytes]).unwrap_or_default()
    }

    /// The step after this one, having had `ok` for it (`Err(i32::MIN)`: no answer).
    fn next(&mut self, ok: Result<(), i32>, mono: f64) -> Vec<Vec<u8>> {
        match self.step {
            Step::Enabling(i) => {
                self.results[i] = Some(match ok {
                    Ok(()) => Outcome::Added,
                    Err(ALREADY_ENABLED) => Outcome::Already,
                    Err(i32::MIN) => Outcome::NoAnswer,
                    Err(e) => Outcome::Refused(e),
                });
                self.go(Step::Enabling(i + 1), mono)
            }
            Step::Activating => {
                self.activated = Some(ok);
                // keep the list in the NGT-1's memory only once it is in use
                if ok.is_ok() {
                    self.go(Step::Saving, mono)
                } else {
                    self.go(Step::Done, mono)
                }
            }
            Step::Saving => {
                self.saved = Some(ok);
                self.go(Step::Done, mono)
            }
            Step::Idle | Step::Done => Vec::new(),
        }
    }

    pub fn on_bem(&mut self, bem: &Bem, mono: f64) -> Vec<Vec<u8>> {
        let Some((id, _)) = self.command() else { return Vec::new() };
        if bem.id == id {
            let ok = if bem.error == 0 { Ok(()) } else { Err(bem.error) };
            return self.next(ok, mono);
        }
        // a negative acknowledgement: the command wasn't accepted at all
        if bem.id == BEM_NEGATIVE_ACK {
            return self.next(Err(if bem.error == 0 { -1 } else { bem.error }), mono);
        }
        Vec::new()
    }

    pub fn tick(&mut self, mono: f64) -> Vec<Vec<u8>> {
        let Some((_, bytes)) = self.command() else { return Vec::new() };
        if mono - self.asked_at < WAIT {
            return Vec::new();
        }
        if !self.retried {
            self.retried = true;
            self.asked_at = mono;
            return vec![bytes];
        }
        self.next(Err(i32::MIN), mono)
    }

    /// One line for the input's status, or None before it starts.
    pub fn note(&self) -> Option<String> {
        let list = |o: &dyn Fn(&Outcome) -> bool| {
            let v: Vec<String> = self.pgns.iter().zip(&self.results).filter(|(_, r)| r.as_ref().is_some_and(o)).map(|(p, _)| p.to_string()).collect();
            v.join(", ")
        };
        match self.step {
            Step::Idle => None,
            Step::Enabling(_) | Step::Activating | Step::Saving => Some("Checking the NGT-1's transmit list…".into()),
            Step::Done => {
                let mut parts = Vec::new();
                let added = list(&|o| *o == Outcome::Added);
                let refused: Vec<String> = self
                    .pgns
                    .iter()
                    .zip(&self.results)
                    .filter_map(|(p, r)| match r {
                        Some(Outcome::Refused(e)) => Some(format!("{p} (error {e})")),
                        _ => None,
                    })
                    .collect();
                let silent = list(&|o| *o == Outcome::NoAnswer);
                if !silent.is_empty() && silent.split(", ").count() == self.pgns.len() {
                    return Some("The NGT-1 didn't answer about its transmit list: displays and the autopilot may not get what TweedPlot sends.".into());
                }
                if added.is_empty() && refused.is_empty() && silent.is_empty() {
                    parts.push("The NGT-1's transmit list has what TweedPlot sends.".to_string());
                }
                if !added.is_empty() {
                    parts.push(match (self.activated, self.saved) {
                        (Some(Ok(())), Some(Ok(()))) => format!("Added {added} to the NGT-1's transmit list, and saved it in the NGT-1."),
                        (Some(Ok(())), Some(Err(e))) => {
                            format!("Added {added} to the NGT-1's transmit list for now; it didn't save the list ({}), so it is added again next time.", why(e))
                        }
                        (Some(Ok(())), None) => format!("Added {added} to the NGT-1's transmit list for now."),
                        (Some(Err(e)), _) => format!("The NGT-1 took {added} but didn't start using its new transmit list ({}).", why(e)),
                        (None, _) => format!("Added {added} to the NGT-1's transmit list."),
                    });
                }
                if !refused.is_empty() {
                    parts.push(format!("The NGT-1 refused to send {}: they won't reach the bus.", refused.join(", ")));
                }
                if !silent.is_empty() {
                    parts.push(format!("No answer from the NGT-1 about {silent}."));
                }
                Some(parts.join(" "))
            }
        }
    }
}

/// An error code as words: none means the NGT-1 didn't answer.
fn why(e: i32) -> String {
    if e == i32::MIN {
        "no answer".into()
    } else {
        format!("error {e}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actisense::Framer;

    fn answer(id: u8, error: i32) -> Bem {
        Bem { id, seq: 1, model: 0x0e, serial: 132_340, error, data: Vec::new() }
    }

    fn decode(bytes: &[u8]) -> Bst {
        let mut out = Vec::new();
        Framer::default().feed(bytes, &mut out);
        out.remove(0)
    }

    #[test]
    fn reads_the_ngt1s_answer_as_morgane_sent_it() {
        let bytes = [0x10, 0x02, 0xa0, 0x0e, 0x11, 0x01, 0x0e, 0x00, 0xf4, 0x04, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x36, 0x10, 0x03];
        let bem = bem_of(&decode(&bytes)).unwrap();
        assert_eq!(bem, Bem { id: BEM_OPERATING_MODE, seq: 1, model: 14, serial: 132_340, error: 0, data: vec![2, 0] });
    }

    #[test]
    fn enable_command_bytes() {
        let m = decode(&tx_pgn_enable(129_283));
        assert!(m.ok);
        assert_eq!(m.cmd, NGT_MSG_SEND);
        assert_eq!(m.data, vec![0x47, 0x03, 0xf9, 0x01, 0x00, 0x01, 0xfe, 0xff, 0xff, 0xff, 0xfe, 0xff, 0xff, 0xff]);
        assert_eq!(decode(&activate_lists()).data, vec![0x4b]);
        assert_eq!(decode(&commit_eeprom()).data, vec![0x01]);
    }

    #[test]
    fn all_there_already_writes_nothing() {
        let mut t = TxList::new(&SENT_PGNS);
        assert_eq!(t.start(0.0), vec![tx_pgn_enable(59_904)]);
        for (i, _) in SENT_PGNS.iter().enumerate() {
            let out = t.on_bem(&answer(BEM_TX_PGN_ENABLE, ALREADY_ENABLED), 0.1);
            if i + 1 < SENT_PGNS.len() {
                assert_eq!(out, vec![tx_pgn_enable(SENT_PGNS[i + 1])]);
            } else {
                assert!(out.is_empty());
            }
        }
        assert!(t.done());
        assert_eq!(t.note().unwrap(), "The NGT-1's transmit list has what TweedPlot sends.");
    }

    #[test]
    fn added_ones_are_activated_then_saved() {
        let mut t = TxList::new(&SENT_PGNS);
        t.start(0.0);
        t.on_bem(&answer(BEM_TX_PGN_ENABLE, ALREADY_ENABLED), 0.1);
        t.on_bem(&answer(BEM_TX_PGN_ENABLE, 0), 0.2);
        t.on_bem(&answer(BEM_TX_PGN_ENABLE, 0), 0.3);
        // an answer to something else is ignored
        assert!(t.on_bem(&answer(BEM_OPERATING_MODE, 0), 0.35).is_empty());
        assert_eq!(t.on_bem(&answer(BEM_TX_PGN_ENABLE, 0), 0.4), vec![activate_lists()]);
        assert_eq!(t.on_bem(&answer(BEM_ACTIVATE_LISTS, 0), 0.5), vec![commit_eeprom()]);
        assert!(t.on_bem(&answer(BEM_COMMIT_EEPROM, 0), 0.6).is_empty());
        assert!(t.done());
        assert_eq!(t.note().unwrap(), "Added 129283, 129284, 129285 to the NGT-1's transmit list, and saved it in the NGT-1.");
    }

    #[test]
    fn refusals_and_silence_are_reported() {
        let mut t = TxList::new(&[129_283, 129_284]);
        t.start(0.0);
        t.on_bem(&answer(BEM_TX_PGN_ENABLE, -997), 0.1);
        // no answer: asked once more after 2 s, then given up after another 2 s
        assert!(t.tick(1.0).is_empty());
        assert_eq!(t.tick(2.2), vec![tx_pgn_enable(129_284)]);
        assert!(t.tick(3.0).is_empty());
        assert!(t.tick(4.3).is_empty());
        assert!(t.done());
        assert_eq!(t.note().unwrap(), "The NGT-1 refused to send 129283 (error -997): they won't reach the bus. No answer from the NGT-1 about 129284.");
    }

    #[test]
    fn no_answer_at_all() {
        let mut t = TxList::new(&[129_283]);
        t.start(0.0);
        t.tick(2.1);
        t.tick(4.2);
        assert!(t.done());
        assert!(t.note().unwrap().starts_with("The NGT-1 didn't answer"));
    }

    #[test]
    fn a_negative_ack_is_a_refusal() {
        let mut t = TxList::new(&[129_285]);
        t.start(0.0);
        t.on_bem(&answer(BEM_NEGATIVE_ACK, 0), 0.1);
        assert!(t.done());
        assert_eq!(t.note().unwrap(), "The NGT-1 refused to send 129285 (error -1): they won't reach the bus.");
    }
}
