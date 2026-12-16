//! Nautical publications the chart notes refer to: LINZ's New Zealand Nautical Almanac
//! (NZ 204) and its Annual New Zealand Notices to Mariners, one PDF per notice (see
//! `gribdl::linzpubs`). Not shipped with TweedPlot: downloaded on the mariner's request
//! (from the TweedsMarine data server's mirror, else from linz.govt.nz), kept in
//! `<data>/publications`, and opened in the PDF viewer.

use gribdl::linzpubs::read_index;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub fn dir(app: &tauri::AppHandle) -> PathBuf {
    use tauri::Manager;
    let dev = crate::dev_root();
    if dev.is_dir() {
        return dev.join("publications");
    }
    app.path().app_data_dir().map(|p| p.join("publications")).unwrap_or_else(|_| PathBuf::from("publications"))
}

fn status_of(dir: &Path) -> Value {
    match read_index(dir) {
        Some(i) => json!({ "edition": i.edition, "fetched": i.fetched, "notices": i.notices, "almanac": i.almanac.is_some() }),
        None => json!({ "edition": null, "notices": [] }),
    }
}

/// What has been downloaded: { edition, fetched, notices: [{no, title, url, file}], almanac }.
#[tauri::command]
pub async fn pubs_status(app: tauri::AppHandle) -> Value {
    status_of(&dir(&app))
}

/// Download the current Annual Notices to Mariners (and, with `almanac`, the full
/// Almanac, about 9 MB), replacing an older edition: from the TweedsMarine data server's
/// mirror, else from LINZ.
#[tauri::command]
pub async fn pubs_download(app: tauri::AppHandle, almanac: bool) -> Result<Value, String> {
    let d = dir(&app);
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let mirrored = crate::tweeds_cmd::from_mirror_publications(&d, almanac);
        if let Err(e) = mirrored {
            eprintln!("publications: TweedsMarine data mirror: {e}; trying LINZ");
            gribdl::linzpubs::fetch(&d, almanac)?;
        }
        Ok(status_of(&d))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Open an Annual Notice ("19", "4A") or the full almanac ("almanac") in the PDF viewer.
/// False when it hasn't been downloaded.
#[tauri::command]
pub async fn pub_open(app: tauri::AppHandle, no: String) -> Result<bool, String> {
    let d = dir(&app);
    let Some(i) = read_index(&d) else { return Ok(false) };
    let file = if no == "almanac" { i.almanac } else { i.notices.iter().find(|n| n.no.eq_ignore_ascii_case(&no)).map(|n| n.file.clone()) };
    let Some(file) = file else { return Ok(false) };
    let p = d.join(file);
    if !p.is_file() {
        return Ok(false);
    }
    // Explorer opens a file as a double-click does (ShellExecute, the PDF program the user chose).
    // rundll32's url.dll FileProtocolHandler, used before, did nothing at all on Chris's PC.
    #[cfg(windows)]
    let r = std::process::Command::new("explorer.exe").arg(&p).spawn();
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(&p).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(&p).spawn();
    r.map(|_| true).map_err(|e| e.to_string())
}
