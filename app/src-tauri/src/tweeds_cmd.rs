//! TweedsMarine data: the subscription account (Settings › Account) and the downloads that
//! go through data.tweedsmarine.nz. The work is in the `tweedsdata` crate; these are the
//! page's commands. Nothing here goes on the internet unless the user pressed a button.

use super::*;

/// This PC's key and the account's last answer: `<app data>\tweedsdata` (the dev data folder
/// when there is one, like the other data).
fn account_dir(app: &tauri::AppHandle) -> PathBuf {
    let dev = dev_root();
    if dev.is_dir() {
        return dev.join("tweedsdata");
    }
    app.path().app_data_dir().map(|p| p.join("tweedsdata")).unwrap_or_else(|_| PathBuf::from("tweedsdata"))
}

pub(crate) fn client(app: &tauri::AppHandle) -> Result<tweedsdata::Client, String> {
    tweedsdata::Client::new(&account_dir(app), env!("CARGO_PKG_VERSION"))
}

/// The models that come with the subscription (and HYCOM beyond its surface temperature).
#[tauri::command]
pub(crate) fn tweeds_subscription_models() -> serde_json::Value {
    let models: Vec<gribdl::Model> = gribdl::Model::all().into_iter().filter(|m| m.subscription()).collect();
    serde_json::json!({ "models": models, "hycom_free_params": ["sst"], "server": tweedsdata::server_url() })
}

/// What's known without asking the server: activated or not, and its last answer.
#[tauri::command]
pub(crate) fn tweeds_account(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let s = client(&app)?.saved();
    Ok(
        serde_json::json!({ "activated": s.device_id.is_some(), "device_id": s.device_id, "account": s.account, "checked": s.checked, "server": tweedsdata::server_url() }),
    )
}

#[tauri::command]
pub(crate) async fn tweeds_check(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || client(&app)?.check()).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn tweeds_activate(
    app: tauri::AppHandle,
    email: String,
    code: String,
    pc_name: String,
    replace: Option<String>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || client(&app)?.activate(&email, &code, &pc_name, replace.as_deref())).await.map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn tweeds_trial(
    app: tauri::AppHandle,
    email: String,
    vessel: String,
    name: String,
    mmsi: String,
    phone: String,
    pc_name: String,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || client(&app)?.trial(&email, &vessel, &name, &mmsi, &phone, &pc_name)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn tweeds_release(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || client(&app)?.release()).await.map_err(|e| e.to_string())?
}

/// Forget this PC's activation here only (after the server said it was released elsewhere).
#[tauri::command]
pub(crate) fn tweeds_forget(app: tauri::AppHandle) -> Result<(), String> {
    client(&app)?.forget()
}

/// Developer mode: a debug build, the `TWEEDS_DEV` environment variable set to 1, or a
/// developer's data folder (`C:\dev\tweedplot-data`, see `dev_root`). Only then does
/// Settings › Account show the developer switch below.
pub(crate) fn dev_mode() -> bool {
    cfg!(debug_assertions) || std::env::var("TWEEDS_DEV").is_ok_and(|v| v.trim() == "1") || dev_root().is_dir()
}

/// The developer switch is on when this file exists beside the PC's key.
fn dev_flag(app: &tauri::AppHandle) -> PathBuf {
    account_dir(app).join("dev-direct")
}

/// Developer switch on (and developer mode): subscription downloads are fetched straight from
/// the public sources on this PC, as the server would fetch them, instead of through
/// data.tweedsmarine.nz. For testing new sources before the server has them.
pub(crate) fn dev_direct(app: &tauri::AppHandle) -> bool {
    dev_mode() && dev_flag(app).exists()
}

#[tauri::command]
pub(crate) fn tweeds_dev(app: tauri::AppHandle) -> serde_json::Value {
    serde_json::json!({ "available": dev_mode(), "direct": dev_direct(&app) })
}

#[tauri::command]
pub(crate) fn tweeds_set_dev_direct(app: tauri::AppHandle, on: bool) -> Result<bool, String> {
    if !dev_mode() {
        return Err("Developer mode is off on this PC.".into());
    }
    let f = dev_flag(&app);
    if on {
        if let Some(d) = f.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        std::fs::write(&f, b"subscription downloads go direct to the sources (developer testing)\n").map_err(|e| e.to_string())?;
    } else if f.exists() {
        std::fs::remove_file(&f).map_err(|e| e.to_string())?;
    }
    Ok(dev_direct(&app))
}

/// A subscription download (called from `gribdl_start` on its blocking thread).
pub(crate) fn download(app: &tauri::AppHandle, req: &gribdl::Request, dir: &std::path::Path) -> Result<serde_json::Value, String> {
    let c = client(app)?;
    if c.saved().device_id.is_none() {
        return Err("This data comes with a TweedsMarine data subscription. Start a free trial or enter your code in Settings › Account.".into());
    }
    let progress = |stage: &str, done: usize, total: usize, bytes: u64| {
        let _ = app.emit("gribdl-progress", serde_json::json!({ "stage": stage, "done": done, "total": total, "bytes": bytes }));
    };
    let got = c.download(req, dir, &progress, &grib_cmd::DL_CANCEL)?;
    Ok(serde_json::json!({ "path": got.path, "run": got.run, "name": got.name, "note": got.note, "via": "tweedsmarine" }))
}
