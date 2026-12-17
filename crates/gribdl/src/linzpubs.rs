//! LINZ's nautical publications: the New Zealand Nautical Almanac (NZ 204) and its Annual
//! New Zealand Notices to Mariners, one PDF per notice. Fetched from linz.govt.nz into a
//! folder with an `index.json` (TweedPlot's publications folder, or the TweedsMarine data
//! server's mirror of it). A new edition comes out each 1 July; the file names carry it
//! (hydro_202627-almanac_ANTM-19_pdf.pdf). Crown copyright: "Sourced from Land Information
//! New Zealand, Crown Copyright Reserved."

use serde::{Deserialize, Serialize};
use std::path::Path;

const SITE: &str = "https://www.linz.govt.nz";
const NOTICES_PAGE: &str = "https://www.linz.govt.nz/products-services/maritime-safety/notices-mariners/nz-annual-notices-mariners";
const ALMANAC_PAGE: &str = "https://www.linz.govt.nz/products-services/maritime-safety/new-zealand-nautical-almanac/nz-nautical-almanac-nz-204-full-version";
const UA: &str = concat!("TweedPlot/", env!("CARGO_PKG_VERSION"), " (marine chart plotter; +https://tweedsmarine.nz)");

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Notice {
    /// "19", "4A"
    pub no: String,
    pub title: String,
    pub url: String,
    /// the file kept, in the publications folder
    pub file: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Index {
    /// "2026/27"
    pub edition: String,
    /// when downloaded (unix seconds)
    pub fetched: i64,
    pub notices: Vec<Notice>,
    /// the full almanac's file, when downloaded
    pub almanac: Option<String>,
}

pub fn read_index(dir: &Path) -> Option<Index> {
    serde_json::from_slice(&std::fs::read(dir.join("index.json")).ok()?).ok()
}

/// "2026/27" from a LINZ almanac file name (hydro_202627-…).
pub fn edition_of(url: &str) -> Option<String> {
    let i = url.find("hydro_")? + 6;
    let d = url.get(i..i + 6)?;
    d.bytes().all(|c| c.is_ascii_digit()).then(|| format!("{}/{}", &d[..4], &d[4..]))
}

/// Every link in `html` (href, text without tags) whose href contains `needle` and ends in .pdf.
pub fn pdf_links(html: &str, needle: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut rest = html;
    while let Some(i) = rest.find("href=\"") {
        rest = &rest[i + 6..];
        let Some(j) = rest.find('"') else { break };
        let href = rest[..j].replace("&amp;", "&");
        rest = &rest[j..];
        if !href.contains(needle) || !href.to_ascii_lowercase().ends_with(".pdf") {
            continue;
        }
        // the link's text: up to </a>, tags removed
        let text = rest.find('>').and_then(|k| {
            let after = &rest[k + 1..];
            after.find("</a>").map(|e| &after[..e])
        });
        let mut t = String::new();
        let mut tag = false;
        for c in text.unwrap_or("").chars() {
            match c {
                '<' => tag = true,
                '>' => tag = false,
                _ if !tag => t.push(c),
                _ => {}
            }
        }
        let t = t
            .replace("&amp;", "&")
            .replace("&nbsp;", " ")
            .replace("&ndash;", "–")
            .replace("&mdash;", "–")
            .replace("&#8211;", "–")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let url = if href.starts_with("http") { href } else { format!("{SITE}{href}") };
        out.push((url, t));
    }
    out
}

/// The full almanac's PDF on LINZ's "full version" page. LINZ has named it differently from one
/// edition to the next ("hydro_202324-almanac_full-nautical-almanac_pdf.pdf", then "New Zealand
/// Nautical Almanac 2025-26 Edition - NZ 204_1.pdf" under /system/files), so it is chosen by what
/// the link says rather than one file name: a PDF about the almanac or NZ 204 that isn't an Annual
/// Notice, an extract or a section, "full" and "edition" preferred. A page with one other PDF only
/// (a plain "Download" link) gives that one.
pub fn almanac_link(html: &str) -> Option<String> {
    let links = pdf_links(html, "");
    let words = |url: &str, text: &str| format!("{} {}", url.replace("%20", " ").replace(['_', '-'], " "), text).to_ascii_lowercase();
    let other = |w: &str| w.contains("antm") || w.contains("notice to mariners") || w.contains("extract") || w.contains("section");
    let mut best: Option<(i32, String)> = None;
    for (url, text) in &links {
        let w = words(url, text);
        if other(&w) || !(w.contains("almanac") || w.contains("nz 204") || w.contains("nz204")) {
            continue;
        }
        let score = 3 * i32::from(w.contains("full")) + 2 * i32::from(w.contains("edition")) + i32::from(w.contains("204"));
        if best.as_ref().is_none_or(|(b, _)| score > *b) {
            best = Some((score, url.clone()));
        }
    }
    if best.is_none() {
        let rest: Vec<_> = links.iter().filter(|(u, t)| !other(&words(u, t))).collect();
        if rest.len() == 1 {
            return Some(rest[0].0.clone());
        }
    }
    best.map(|(_, u)| u)
}

/// The Annual Notices listed on LINZ's page: number, title, PDF.
pub fn parse_notices(html: &str) -> Vec<Notice> {
    let mut v: Vec<Notice> = Vec::new();
    for (url, text) in pdf_links(html, "almanac_ANTM-") {
        let Some(i) = url.find("almanac_ANTM-") else { continue };
        let no: String = url[i + 13..].chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
        if no.is_empty() || v.iter().any(|n| n.no == no) {
            continue;
        }
        // "Annual Notice to Mariners No. 19 – Rocket launch … - NZ Nautical Almanac 2026/27": the title
        let mut title = text.split(" - NZ Nautical Almanac").next().unwrap_or("").trim().to_string();
        for sep in [" – ", " - ", ": "] {
            if let Some((head, tail)) = title.split_once(sep) {
                if head.to_ascii_lowercase().contains("notice") {
                    title = tail.trim().to_string();
                    break;
                }
            }
        }
        v.push(Notice { file: format!("ANTM-{no}.pdf"), no, title, url });
    }
    v.sort_by_key(|n| {
        let d: String = n.no.chars().take_while(|c| c.is_ascii_digit()).collect();
        (d.parse::<u32>().unwrap_or(999), n.no.clone())
    });
    v
}

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder().user_agent(UA).timeout(std::time::Duration::from_secs(60)).build().map_err(|e| e.to_string())
}

fn get_text(c: &reqwest::blocking::Client, url: &str) -> Result<String, String> {
    let r = c.get(url).send().map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("{url}: HTTP {}", r.status()));
    }
    r.text().map_err(|e| e.to_string())
}

fn get_pdf(c: &reqwest::blocking::Client, url: &str, to: &Path) -> Result<(), String> {
    let r = c.get(url).send().map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("{url}: HTTP {}", r.status()));
    }
    let ctype = r.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let b = r.bytes().map_err(|e| e.to_string())?;
    if !b.starts_with(b"%PDF") {
        // LINZ's site answers a quick run of downloads with an empty page, not the file
        if b.len() < 2000 || ctype.starts_with("text/html") {
            return Err(format!("{url}: LINZ sent an empty page ({} bytes, {ctype}) instead of the PDF: it is turning downloads away for now", b.len()));
        }
        return Err(format!("{url}: not a PDF ({} bytes, {ctype})", b.len()));
    }
    let tmp = to.with_extension("part");
    std::fs::write(&tmp, &b).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, to).map_err(|e| e.to_string())
}

/// Download the current Annual Notices to Mariners (and, with `almanac`, the full Almanac,
/// about 9 MB) from LINZ into `d`, replacing an older edition. Without `almanac`, an almanac
/// of the same edition already there is kept.
pub fn fetch(d: &Path, almanac: bool) -> Result<Index, String> {
    fetch_from(d, almanac, NOTICES_PAGE, ALMANAC_PAGE)
}

fn fetch_from(d: &Path, almanac: bool, notices_page: &str, almanac_page: &str) -> Result<Index, String> {
    std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    let c = client()?;
    let page = get_text(&c, notices_page)?;
    let notices = parse_notices(&page);
    if notices.is_empty() {
        // LINZ's site answers a quick run of requests with an empty page (12 Dec 2026), which
        // isn't the page having changed
        if page.trim().len() < 2000 {
            return Err(format!(
                "LINZ sent an empty page for the Annual Notices to Mariners ({} bytes): it is refusing downloads for now; try again later",
                page.trim().len()
            ));
        }
        return Err("LINZ's Annual Notices to Mariners page has changed: no notices found on it".into());
    }
    let edition = edition_of(&notices[0].url).unwrap_or_default();
    // the files fetched so far are kept in `.new` from one try to the next (for this edition), so
    // a run LINZ cuts short carries on where it stopped instead of starting again
    let fresh = d.join(".new");
    let mark = fresh.join("edition.txt");
    if std::fs::read_to_string(&mark).ok().as_deref() != Some(edition.as_str()) {
        let _ = std::fs::remove_dir_all(&fresh);
    }
    std::fs::create_dir_all(&fresh).map_err(|e| e.to_string())?;
    std::fs::write(&mark, &edition).map_err(|e| e.to_string())?;
    // the copies already in use, where the same edition lists the same file
    let old = read_index(d).filter(|i| i.edition == edition);
    let in_use = |file: &str, url: &str| -> Option<std::path::PathBuf> {
        let o = old.as_ref()?;
        // by path: a replaced notice gets a new path (…_pdf_0.pdf)
        let path = |u: &str| u.splitn(4, '/').nth(3).unwrap_or(u).to_string();
        let same = o.notices.iter().any(|n| n.file == file && path(&n.url) == path(url)) || (o.almanac.as_deref() == Some(file) && url.is_empty());
        let p = d.join(file);
        (same && is_pdf(&p)).then_some(p)
    };
    // paced on the TweedsMarine data server (RACENAV_LINZ_PUBS_PAUSE_MS): LINZ's site turns away
    // quick runs of downloads; a person downloading in TweedPlot doesn't wait
    let pause = std::env::var("RACENAV_LINZ_PUBS_PAUSE_MS").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
    let total = notices.len() + usize::from(almanac);
    let mut have = 0;
    let mut first = true;
    let mut get = |url: &str, file: &str, have: &mut usize| -> Result<(), String> {
        let to = fresh.join(file);
        if is_pdf(&to) {
            *have += 1;
            return Ok(());
        }
        if let Some(p) = in_use(file, url) {
            std::fs::copy(&p, &to).map_err(|e| e.to_string())?;
            *have += 1;
            return Ok(());
        }
        if !first {
            std::thread::sleep(std::time::Duration::from_millis(pause));
        }
        first = false;
        get_pdf(&c, url, &to)?;
        *have += 1;
        Ok(())
    };
    let cut_short = |e: String, have: usize| format!("{have} of {total} files so far (kept; the rest come on the next try). {e}");
    for n in &notices {
        get(&n.url, &n.file, &mut have).map_err(|e| cut_short(e, have))?;
    }
    let mut alm = None;
    if almanac {
        let page = get_text(&c, almanac_page).map_err(|e| cut_short(e, have))?;
        if let Some(url) = almanac_link(&page) {
            // the almanac's own name carries the edition, so a copy in use of this edition will do
            let f = "NZ204-almanac.pdf";
            let to = fresh.join(f);
            if !is_pdf(&to) {
                if let Some(o) = old.as_ref().and_then(|o| o.almanac.clone()).filter(|a| a == f && is_pdf(&d.join(a))) {
                    std::fs::copy(d.join(o), &to).map_err(|e| e.to_string())?;
                }
            }
            get(&url, f, &mut have).map_err(|e| cut_short(e, have))?;
            alm = Some(f.to_string());
        }
    } else if let Some(old) = read_index(d).and_then(|i| i.almanac.filter(|_| i.edition == edition)) {
        // the same edition's almanac kept
        let _ = std::fs::copy(d.join(&old), fresh.join(&old));
        alm = Some(old);
    }
    let idx = Index {
        edition,
        fetched: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|t| t.as_secs() as i64).unwrap_or(0),
        notices,
        almanac: alm,
    };
    std::fs::write(fresh.join("index.json"), serde_json::to_vec_pretty(&idx).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&mark);
    swap_in(&fresh, d)?;
    Ok(idx)
}

/// A whole PDF there (starts "%PDF", ends with "%%EOF" near the end).
fn is_pdf(p: &Path) -> bool {
    let Ok(b) = std::fs::read(p) else { return false };
    b.starts_with(b"%PDF") && b[b.len().saturating_sub(1024)..].windows(5).any(|w| w == b"%%EOF")
}

/// Replace the files in `d` with those in `fresh` (then removed).
pub fn swap_in(fresh: &Path, d: &Path) -> Result<(), String> {
    for e in std::fs::read_dir(d).into_iter().flatten().flatten() {
        if e.path().is_file() {
            let _ = std::fs::remove_file(e.path());
        }
    }
    for e in std::fs::read_dir(fresh).map_err(|e| e.to_string())?.flatten() {
        std::fs::rename(e.path(), d.join(e.file_name())).map_err(|e| e.to_string())?;
    }
    let _ = std::fs::remove_dir(fresh);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A LINZ stand-in that sends the first `allow` PDFs and then empty pages, as LINZ does.
    fn linz(allow: usize) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{BufRead, BufReader, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let served = std::sync::Arc::new(AtomicUsize::new(0));
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (b2, n2) = (base.clone(), served.clone());
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                let _ = r.read_line(&mut line);
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap_or(0) <= 2 {
                        break;
                    }
                }
                let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
                let (ctype, body): (&str, Vec<u8>) = if path == "/notices" {
                    let links: String = ["1", "2", "3", "3A", "4"]
                        .iter()
                        .map(|n| format!("<a href=\"{b2}/files/hydro_202627-almanac_ANTM-{n}_pdf.pdf\">{n}. Notice - NZ Nautical Almanac 2026/27</a>"))
                        .collect();
                    ("text/html", format!("<html>{links}{}</html>", " ".repeat(3000)).into_bytes())
                } else if path == "/almanac" {
                    ("text/html", format!("<a href=\"{b2}/files/hydro_202627-almanac_full-nautical-almanac_pdf.pdf\">New Zealand Nautical Almanac 2026/27 Edition | NZ 204</a>").into_bytes())
                } else if n2.fetch_add(1, Ordering::SeqCst) < allow {
                    ("application/pdf", format!("%PDF-1.7 {path}\n%%EOF\n").into_bytes())
                } else {
                    ("text/html; charset=UTF-8", Vec::new())
                };
                let mut s = s;
                let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = s.write_all(&body);
            }
        });
        (base, served)
    }

    #[test]
    fn a_run_cut_short_carries_on_next_time() {
        let d = std::env::temp_dir().join(format!("linzpubs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        // LINZ sends three files, then empty pages
        let (base, _) = linz(3);
        let e = fetch_from(&d, true, &format!("{base}/notices"), &format!("{base}/almanac")).unwrap_err();
        assert!(e.starts_with("3 of 6 files so far"), "{e}");
        assert!(e.contains("empty page") && e.contains("ANTM-3A"), "{e}");
        assert!(read_index(&d).is_none(), "nothing swapped in yet");
        // the next try asks only for the other three
        let (base, served) = linz(3);
        let i = fetch_from(&d, true, &format!("{base}/notices"), &format!("{base}/almanac")).unwrap();
        assert_eq!(served.load(std::sync::atomic::Ordering::SeqCst), 3);
        assert_eq!(i.notices.len(), 5);
        assert_eq!(i.almanac.as_deref(), Some("NZ204-almanac.pdf"));
        assert!(d.join("ANTM-3A.pdf").is_file() && d.join("NZ204-almanac.pdf").is_file() && !d.join(".new").exists());
        // a later refresh of the same edition takes the files in use and asks LINZ for none
        let (base, served) = linz(0);
        fetch_from(&d, true, &format!("{base}/notices"), &format!("{base}/almanac")).unwrap();
        assert_eq!(served.load(std::sync::atomic::Ordering::SeqCst), 0);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn finds_the_almanac_however_linz_names_it() {
        // 2025/26: under /system/files, named for the edition
        let a = r#"<a href="/sites/default/files/2026-06/hydro_202627-almanac_title-section-pages-1-and-2_pdf.pdf">Title section</a>
          <a href="/system/files/2025-06/New%20Zealand%20Nautical%20Almanac%202025-26%20Edition%20-%20NZ%20204_1.pdf">New Zealand Nautical Almanac 2025-26 Edition - NZ 204</a>
          <a href="/sites/default/files/2025-06/hydro_202526-almanac_ANTM-1_pdf.pdf">Annual Notice to Mariners No. 1</a>"#;
        assert_eq!(
            almanac_link(a).as_deref(),
            Some("https://www.linz.govt.nz/system/files/2025-06/New%20Zealand%20Nautical%20Almanac%202025-26%20Edition%20-%20NZ%20204_1.pdf")
        );
        // 2023/24: the old name
        let b = r#"<a href="/sites/default/files/2023-06/hydro_202324-almanac_full-nautical-almanac_pdf.pdf"><span>Download</span></a>"#;
        assert_eq!(almanac_link(b).as_deref(), Some("https://www.linz.govt.nz/sites/default/files/2023-06/hydro_202324-almanac_full-nautical-almanac_pdf.pdf"));
        // a page with one plain download link
        let c = r#"<a href="/system/files/2026-06/nz204_2026.pdf">Download (PDF, 9 MB)</a><a href="/about">About</a>"#;
        assert_eq!(almanac_link(c).as_deref(), Some("https://www.linz.govt.nz/system/files/2026-06/nz204_2026.pdf"));
        // nothing that is the almanac
        let d = r#"<a href="/x/hydro_202627-almanac_ANTM-19_pdf.pdf">Annual Notice to Mariners No. 19</a>"#;
        assert_eq!(almanac_link(d), None);
    }

    #[test]
    fn reads_the_notices_page() {
        let html = r#"<ul><li><a href="/sites/default/files/2026-06/hydro_202627-almanac_ANTM-19_pdf.pdf" type="application/pdf">Annual Notice to Mariners No. 19 - Rocket launch hazard areas and warnings - NZ Nautical Almanac 2026/27</a> <span>(47.47 KB)</span></li>
          <li><a href="/sites/default/files/2026-06/hydro_202627-almanac_ANTM-4A_pdf.pdf"><span class="x">Annual Notice to Mariners No. 4A &ndash; </span>Modernised Australian ship tracking</a></li>
          <li><a href="/sites/default/files/2026-06/hydro_202627-almanac_ANTM-1_pdf_0.pdf">Annual Notice to Mariners No. 1 - New Zealand charting and Notices to Mariners - NZ Nautical Almanac 2026/27</a></li>
          <li><a href="/about">About</a></li></ul>"#;
        let n = parse_notices(html);
        assert_eq!(n.iter().map(|n| n.no.as_str()).collect::<Vec<_>>(), ["1", "4A", "19"]);
        assert_eq!(n[2].title, "Rocket launch hazard areas and warnings");
        assert_eq!(n[2].url, "https://www.linz.govt.nz/sites/default/files/2026-06/hydro_202627-almanac_ANTM-19_pdf.pdf");
        assert_eq!(n[0].title, "New Zealand charting and Notices to Mariners");
        assert_eq!(edition_of(&n[0].url).as_deref(), Some("2026/27"));
    }
}
