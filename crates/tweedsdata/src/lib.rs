//! TweedPlot's side of TweedsMarine data (data.tweedsmarine.nz), the subscription service for
//! fine-grained and below-the-surface data.
//!
//! - **This PC's key.** On activation (or a free trial) TweedPlot makes an Ed25519 key in its
//!   own folder. The private key never leaves the PC; the server keeps the public half. Every
//!   request is signed with it (time, nonce, method, path, body), so there's no password to
//!   remember or share.
//! - **Downloads.** A download that needs the subscription ([`gribdl::Request::needs_subscription`])
//!   goes to the server instead of the data's source: the server runs the same downloader for
//!   the area and keeps one small file, which comes down here (resuming after a dropped link)
//!   into the GRIB folder like any other download.
//! - **Free downloads cut by the server.** The free models whose direct download is whole
//!   global fields ([`gribdl::Request::served_free`]) can come from the server too, with no
//!   account: [`Client::download_free`]. When the server can't (down, or the day's limit
//!   reached), TweedPlot fetches them direct as before.
//! - **NZ data.** Maritime boundaries, fishing rules (with marine reserves and farms) and
//!   LINZ's publications are kept up to date on the server for everyone: [`Client::nz_sync`].
//! - **No internet unasked.** Nothing here runs except when the user presses a button: the
//!   account's last answer is kept in `account.json` and shown from there.

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub const DEFAULT_SERVER: &str = "https://data.tweedsmarine.nz";

/// The server: `TWEEDS_DATA_URL` (for testing), else data.tweedsmarine.nz.
pub fn server_url() -> String {
    std::env::var("TWEEDS_DATA_URL").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| DEFAULT_SERVER.into()).trim_end_matches('/').to_string()
}

/// What's kept between starts (`account.json` beside the key).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Saved {
    /// This PC's id on the server, once activated.
    pub device_id: Option<String>,
    pub server: Option<String>,
    /// The server's last answer about the account (shown offline).
    pub account: Option<Value>,
    /// When that answer came (unix seconds).
    pub checked: Option<i64>,
}

/// One download's outcome: the file, the run, a label, and a note if data was missing.
#[derive(Debug, Clone, Serialize)]
pub struct Got {
    pub path: PathBuf,
    pub run: gribdl::Run,
    pub name: String,
    pub note: Option<String>,
}

/// How a request is made: signed with this PC's key (activating), signed and naming this PC
/// (the account and its downloads), or open (free downloads and the NZ data).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Auth {
    Key,
    Device,
    Open,
}

pub struct Client {
    dir: PathBuf,
    base: String,
    app_version: String,
    http: reqwest::blocking::Client,
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn random(n: usize) -> Result<Vec<u8>, String> {
    let mut b = vec![0u8; n];
    getrandom::fill(&mut b).map_err(|e| format!("no random numbers: {e}"))?;
    Ok(b)
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// What is signed (the server checks the same): method, path with query, time, nonce, body hash.
pub fn message(method: &str, path_and_query: &str, time: i64, nonce: &str, body: &[u8]) -> Vec<u8> {
    format!("tweeds-data-v1\n{method}\n{path_and_query}\n{time}\n{nonce}\n{}", hex(&Sha256::digest(body))).into_bytes()
}

/// A failed request's sentence: the server's own `error` where it gave one.
fn server_error(status: u16, body: &str) -> String {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    match v["error"].as_str() {
        Some(e) => e.to_string(),
        None if status == 502 || status == 503 || status == 504 => {
            "TweedsMarine data is not answering just now (the server may be restarting): try again in a few minutes.".into()
        }
        None => format!("TweedsMarine data answered {status}"),
    }
}

fn net_error(e: &reqwest::Error) -> String {
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(x) = src {
        s = format!("{s}: {x}");
        src = x.source();
    }
    format!("Can't reach TweedsMarine data ({s}): no internet, or the server is down. Download GRIBs still works for the free data.")
}

impl Client {
    /// `dir`: TweedPlot's folder for the key and `account.json`.
    pub fn new(dir: &Path, app_version: &str) -> Result<Client, String> {
        Client::with_server(dir, app_version, &server_url())
    }

    pub fn with_server(dir: &Path, app_version: &str, base: &str) -> Result<Client, String> {
        let http = reqwest::blocking::Client::builder()
            .user_agent(concat!("TweedPlot/", env!("CARGO_PKG_VERSION"), " (tweedsdata)"))
            .connect_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(600))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Client { dir: dir.to_path_buf(), base: base.trim_end_matches('/').to_string(), app_version: app_version.to_string(), http })
    }

    fn key_path(&self) -> PathBuf {
        self.dir.join("device.key")
    }

    fn saved_path(&self) -> PathBuf {
        self.dir.join("account.json")
    }

    pub fn saved(&self) -> Saved {
        std::fs::read(self.saved_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn save(&self, s: &Saved) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let tmp = self.saved_path().with_extension("json.part");
        std::fs::write(&tmp, serde_json::to_vec_pretty(s).unwrap_or_default()).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, self.saved_path()).map_err(|e| e.to_string())
    }

    /// This PC's key, made on first use.
    fn key(&self) -> Result<SigningKey, String> {
        if let Ok(b) = std::fs::read(self.key_path()) {
            if let Ok(seed) = <[u8; 32]>::try_from(b.as_slice()) {
                return Ok(SigningKey::from_bytes(&seed));
            }
        }
        let seed: [u8; 32] = random(32)?.try_into().map_err(|_| "key")?;
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let tmp = self.key_path().with_extension("part");
        {
            let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
            f.write_all(&seed).map_err(|e| e.to_string())?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, self.key_path()).map_err(|e| e.to_string())?;
        Ok(SigningKey::from_bytes(&seed))
    }

    fn pubkey_b64(&self) -> Result<String, String> {
        Ok(base64::engine::general_purpose::STANDARD.encode(self.key()?.verifying_key().to_bytes()))
    }

    /// A request: signed with this PC's key unless `auth` is [`Auth::Open`] (the free downloads
    /// and the NZ data, which need no account). [`Auth::Device`] also sends this PC's id.
    fn request(&self, method: &str, path: &str, body: Option<&Value>, auth: Auth, range_from: u64) -> Result<reqwest::blocking::Response, String> {
        let b = body.map(|v| serde_json::to_vec(v).unwrap_or_default()).unwrap_or_default();
        let url = format!("{}{path}", self.base);
        let mut r = match method {
            "GET" => self.http.get(&url),
            "DELETE" => self.http.delete(&url),
            _ => self.http.post(&url),
        };
        r = r.header("x-tp-app", &self.app_version);
        if auth != Auth::Open {
            let key = self.key()?;
            let t = now();
            let nonce = hex(&random(12)?);
            let sig = base64::engine::general_purpose::STANDARD.encode(key.sign(&message(method, path, t, &nonce, &b)).to_bytes());
            r = r.header("x-tp-time", t.to_string()).header("x-tp-nonce", nonce).header("x-tp-sig", sig);
        }
        if auth == Auth::Device {
            let id = self.saved().device_id.ok_or("This PC isn't activated for TweedsMarine data: Settings › Account.")?;
            r = r.header("x-tp-device", id);
        }
        if range_from > 0 {
            r = r.header("range", format!("bytes={range_from}-"));
        }
        if body.is_some() {
            r = r.header("content-type", "application/json").body(b);
        }
        r.send().map_err(|e| net_error(&e))
    }

    fn call(&self, method: &str, path: &str, body: Option<&Value>, device: bool) -> Result<Value, String> {
        self.call_as(method, path, body, if device { Auth::Device } else { Auth::Key })
    }

    fn call_as(&self, method: &str, path: &str, body: Option<&Value>, auth: Auth) -> Result<Value, String> {
        let r = self.request(method, path, body, auth, 0)?;
        let status = r.status().as_u16();
        let text = r.text().map_err(|e| net_error(&e))?;
        if !(200..300).contains(&status) {
            return Err(server_error(status, &text));
        }
        serde_json::from_str(&text).map_err(|e| format!("TweedsMarine data sent something unexpected: {e}"))
    }

    /// Keep the account the server described (and this PC's id, if it gave one).
    fn keep(&self, v: &Value) -> Result<Value, String> {
        let mut s = self.saved();
        if let Some(id) = v["device_id"].as_str() {
            s.device_id = Some(id.to_string());
        }
        let account = if v.get("account").is_some() { v["account"].clone() } else { v.clone() };
        s.account = Some(account.clone());
        s.checked = Some(now());
        s.server = Some(self.base.clone());
        self.save(&s)?;
        Ok(account)
    }

    /// Activate this PC with the email and code TweedsMarine sent. `replace`: a PC to take the
    /// place of, when both seats are in use (the server lists them in its answer).
    pub fn activate(&self, email: &str, code: &str, pc_name: &str, replace: Option<&str>) -> Result<Value, String> {
        let body = json!({ "email": email.trim(), "code": code.trim(), "pc_name": pc_name.trim(), "pubkey": self.pubkey_b64()?, "app_version": self.app_version, "replace": replace });
        let v = self.call("POST", "/v1/activate", Some(&body), false)?;
        self.keep(&v)
    }

    /// Start the free trial on this PC.
    pub fn trial(&self, email: &str, vessel: &str, name: &str, mmsi: &str, phone: &str, pc_name: &str) -> Result<Value, String> {
        let body = json!({ "email": email.trim(), "vessel": vessel.trim(), "name": name.trim(), "mmsi": mmsi.trim(), "phone": phone.trim(), "pc_name": pc_name.trim(), "pubkey": self.pubkey_b64()?, "app_version": self.app_version });
        let v = self.call("POST", "/v1/trial", Some(&body), false)?;
        self.keep(&v)
    }

    /// Ask the server how the account stands now.
    pub fn check(&self) -> Result<Value, String> {
        let v = self.call("GET", "/v1/account", None, true)?;
        self.keep(&v)
    }

    /// Free this PC's seat. Downloaded data stays. The key goes too, so activating again
    /// starts afresh.
    pub fn release(&self) -> Result<(), String> {
        self.call("POST", "/v1/release", None, true)?;
        self.forget()
    }

    /// Forget the activation here (without telling the server), e.g. after the server says
    /// this PC was released elsewhere.
    pub fn forget(&self) -> Result<(), String> {
        let _ = std::fs::remove_file(self.key_path());
        self.save(&Saved::default())
    }

    /// Run a subscription download on the server and bring its file into `dir`.
    /// `progress(stage, done, total, bytes)`.
    pub fn download(&self, req: &gribdl::Request, dir: &Path, progress: &dyn Fn(&str, usize, usize, u64), cancel: &AtomicBool) -> Result<Got, String> {
        self.run_job(req, dir, progress, cancel, false)
    }

    /// A free download ([`gribdl::Request::served_free`]) cut by the server: no account, no
    /// key, a daily limit per connection. An error means "fetch it direct instead".
    pub fn download_free(&self, req: &gribdl::Request, dir: &Path, progress: &dyn Fn(&str, usize, usize, u64), cancel: &AtomicBool) -> Result<Got, String> {
        if !req.served_free() {
            return Err("TweedsMarine data doesn't serve this download free".into());
        }
        self.run_job(req, dir, progress, cancel, true)
    }

    fn run_job(&self, req: &gribdl::Request, dir: &Path, progress: &dyn Fn(&str, usize, usize, u64), cancel: &AtomicBool, free: bool) -> Result<Got, String> {
        let (jobs, auth) = if free { ("/v1/free/jobs", Auth::Open) } else { ("/v1/jobs", Auth::Device) };
        let body = serde_json::to_value(req).map_err(|e| e.to_string())?;
        progress("Asking TweedsMarine data", 0, 0, 0);
        let job = self.call_as("POST", jobs, Some(&body), auth)?;
        let id = job["id"].as_str().ok_or("TweedsMarine data sent no job id")?.to_string();
        // wait for the server to fetch and cut the data
        let mut failures = 0;
        // a free download that waits its turn too long is fetched direct instead
        let asked = std::time::Instant::now();
        let done = loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = self.call_as("DELETE", &format!("{jobs}/{id}"), None, auth);
                return Err("cancelled".into());
            }
            std::thread::sleep(Duration::from_millis(1500));
            let v = match self.call_as("GET", &format!("{jobs}/{id}"), None, auth) {
                Ok(v) => {
                    failures = 0;
                    v
                }
                Err(e) if failures < 5 && e.starts_with("Can't reach") => {
                    failures += 1;
                    continue;
                }
                Err(e) => return Err(e),
            };
            let st = &v["status"];
            match st["state"].as_str().unwrap_or("") {
                "queued" if free && asked.elapsed() > Duration::from_secs(120) => {
                    let _ = self.call_as("DELETE", &format!("{jobs}/{id}"), None, auth);
                    return Err("TweedsMarine data is busy with other downloads".into());
                }
                "queued" => progress("Waiting its turn on TweedsMarine data", 0, 0, 0),
                "running" => progress(
                    &format!("TweedsMarine data is preparing {}", st["stage"].as_str().unwrap_or("your file")),
                    st["done"].as_u64().unwrap_or(0) as usize,
                    st["total"].as_u64().unwrap_or(0) as usize,
                    0,
                ),
                "done" => break st.clone(),
                "failed" => return Err(format!("TweedsMarine data couldn't get it: {}", st["error"].as_str().unwrap_or("unknown problem"))),
                "cancelled" => return Err("cancelled".into()),
                other => return Err(format!("TweedsMarine data sent an unknown state {other:?}")),
            }
        };
        let file = done["file"].as_str().unwrap_or("tweedsmarine.grb2");
        let file = Path::new(file).file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_else(|| "tweedsmarine.grb2".into());
        let size = done["size"].as_u64().unwrap_or(0);
        let run: gribdl::Run = serde_json::from_value(done["run"].clone()).map_err(|e| format!("TweedsMarine data sent a bad run: {e}"))?;
        let name = done["name"].as_str().unwrap_or("TweedsMarine data").to_string();
        let note = done["note"].as_str().map(str::to_string);
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let out = dir.join(&file);
        let part = dir.join(format!("{file}.part"));
        let _ = std::fs::remove_file(&part);
        // fetch, picking up where a dropped link left off
        let mut tries = 0;
        loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = std::fs::remove_file(&part);
                return Err("cancelled".into());
            }
            let have = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            if size > 0 && have >= size {
                break;
            }
            progress("Downloading from TweedsMarine data", have as usize, size as usize, have);
            match self.fetch_into(&format!("{jobs}/{id}/file"), auth, &part, have, size, progress, cancel) {
                Ok(()) => {
                    if size == 0 || std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0) >= size {
                        break;
                    }
                }
                Err(e) if e == "cancelled" => {
                    let _ = std::fs::remove_file(&part);
                    return Err(e);
                }
                Err(e) if tries < 8 && !e.starts_with("TweedsMarine data:") => {
                    tries += 1;
                    std::thread::sleep(Duration::from_secs(2 * tries));
                }
                Err(e) => return Err(e),
            }
        }
        let _ = std::fs::remove_file(&out);
        std::fs::rename(&part, &out).map_err(|e| e.to_string())?;
        progress("Downloaded", size as usize, size as usize, size);
        Ok(Got { path: out, run, name, note })
    }

    #[allow(clippy::too_many_arguments)]
    fn fetch_into(
        &self,
        path: &str,
        auth: Auth,
        part: &Path,
        from: u64,
        size: u64,
        progress: &dyn Fn(&str, usize, usize, u64),
        cancel: &AtomicBool,
    ) -> Result<(), String> {
        let mut r = self.request("GET", path, None, auth, from)?;
        let status = r.status().as_u16();
        if !(200..300).contains(&status) {
            let text = r.text().unwrap_or_default();
            return Err(format!("TweedsMarine data: {}", server_error(status, &text)));
        }
        // a server that ignored the range sends it all again
        let append = status == 206;
        let mut f = std::fs::OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(part).map_err(|e| e.to_string())?;
        let mut have = if append { from } else { 0 };
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err("cancelled".into());
            }
            let n = r.read(&mut buf).map_err(|e| format!("the link dropped: {e}"))?;
            if n == 0 {
                return Ok(());
            }
            f.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            have += n as u64;
            progress("Downloading from TweedsMarine data", have as usize, size as usize, have);
        }
    }
}

/// What [`Client::nz_sync`] did.
#[derive(Debug, Clone, Default, Serialize)]
pub struct NzSync {
    /// When the server last refreshed the set (unix seconds).
    pub updated: i64,
    /// Files brought down, and files already the same here.
    pub fetched: usize,
    pub kept: usize,
    /// The server's notes on its last refresh (e.g. new temporary closures).
    pub notes: Vec<String>,
}

/// A big file's SHA-256, read in blocks.
fn sha256_file_blocks(p: &Path) -> Option<String> {
    let mut f = std::fs::File::open(p).ok()?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            return Some(hex(&h.finalize()));
        }
        h.update(&buf[..n]);
    }
}

fn sha256_file(p: &Path) -> Option<String> {
    let b = std::fs::read(p).ok()?;
    Some(hex(&Sha256::digest(&b)))
}

impl Client {
    /// The NZ data the server keeps for everyone (no account): its sets and their files.
    pub fn nz_index(&self) -> Result<Value, String> {
        self.call_as("GET", "/v1/nz/index.json", None, Auth::Open)
    }

    /// One file of a set of the server's NZ data into the folder `to`, for big files (survey
    /// depth packages, up to 2 GB): it comes down as `<name>.part`, carrying on from where an
    /// earlier try stopped (and again by itself after a dropped link or the 10-minute limit on
    /// one request, while it gets further each time), and is checked against its SHA-256
    /// before it takes its name. `entry` is the file's line in [`Client::nz_index`].
    /// `progress(done, size)`.
    pub fn nz_fetch(&self, set: &str, entry: &Value, to: &Path, progress: &dyn Fn(u64, u64), cancel: &AtomicBool) -> Result<std::path::PathBuf, String> {
        let name = entry["name"].as_str().unwrap_or("");
        if name.is_empty() || name.contains(['/', '\\']) || name.starts_with('.') || name.contains("..") {
            return Err(format!("TweedsMarine data: a bad file name ({name:?})"));
        }
        let size = entry["size"].as_u64().unwrap_or(0);
        let sha = entry["sha256"].as_str().unwrap_or("");
        std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
        let here = to.join(name);
        let part = to.join(format!("{name}.part"));
        let mut tries = 0;
        loop {
            let have = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            if have > size {
                let _ = std::fs::remove_file(&part);
                continue;
            }
            if have == size && size > 0 {
                break;
            }
            let r = self.fetch_into(&format!("/v1/nz/files/{set}/{name}"), Auth::Open, &part, have, size, &|_, _, _, done| progress(done, size), cancel);
            if cancel.load(Ordering::Relaxed) || r.as_ref().is_err_and(|e| e == "cancelled") {
                return Err("cancelled".into());
            }
            let now = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            if now >= size {
                break;
            }
            // short (a dropped link, the 10-minute limit on one request): carry on while each try
            // gets further; give up after 3 that don't
            if now > have {
                tries = 0;
            } else {
                tries += 1;
                if tries >= 3 {
                    return Err(r.err().unwrap_or_else(|| format!("TweedsMarine data: {name} stopped short")));
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(2));
        }
        if !sha.is_empty() && sha256_file_blocks(&part).as_deref() != Some(sha) {
            let _ = std::fs::remove_file(&part);
            return Err(format!("TweedsMarine data: {name} came down damaged; try again"));
        }
        let _ = std::fs::remove_file(&here);
        std::fs::rename(&part, &here).map_err(|e| e.to_string())?;
        Ok(here)
    }

    /// Bring one set of the server's NZ data ("boundaries", "mpi", "publications") into
    /// `local`: only the files that differ (size and SHA-256), each checked whole before it
    /// replaces the one here. `want(name)` picks the files (e.g. not the 9 MB almanac).
    pub fn nz_sync(
        &self,
        set: &str,
        local: &Path,
        want: &dyn Fn(&str) -> bool,
        progress: &dyn Fn(usize, usize),
        cancel: &AtomicBool,
    ) -> Result<NzSync, String> {
        let idx = self.nz_index()?;
        let s = &idx["sets"][set];
        let files: Vec<&Value> = s["files"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
        if files.is_empty() {
            return Err(format!("TweedsMarine data has no {set} yet"));
        }
        std::fs::create_dir_all(local).map_err(|e| e.to_string())?;
        let mut out = NzSync {
            updated: s["updated"].as_i64().unwrap_or(0),
            notes: s["notes"].as_array().into_iter().flatten().filter_map(|n| n.as_str().map(str::to_string)).collect(),
            ..Default::default()
        };
        let picked: Vec<&Value> = files.into_iter().filter(|f| f["name"].as_str().is_some_and(want)).collect();
        for (i, f) in picked.iter().enumerate() {
            if cancel.load(Ordering::Relaxed) {
                return Err("cancelled".into());
            }
            progress(i, picked.len());
            let name = f["name"].as_str().unwrap_or("");
            if name.is_empty() || name.contains(['/', '\\']) || name.starts_with('.') {
                continue;
            }
            let size = f["size"].as_u64().unwrap_or(0);
            let sha = f["sha256"].as_str().unwrap_or("");
            let here = local.join(name);
            if std::fs::metadata(&here).map(|m| m.len()).ok() == Some(size) && sha256_file(&here).as_deref() == Some(sha) {
                out.kept += 1;
                continue;
            }
            let part = local.join(format!("{name}.part"));
            let _ = std::fs::remove_file(&part);
            self.fetch_into(&format!("/v1/nz/files/{set}/{name}"), Auth::Open, &part, 0, size, &|_, _, _, _| {}, cancel)?;
            if !sha.is_empty() && sha256_file(&part).as_deref() != Some(sha) {
                let _ = std::fs::remove_file(&part);
                return Err(format!("TweedsMarine data: {name} came down damaged; try again"));
            }
            std::fs::rename(&part, &here).map_err(|e| e.to_string())?;
            out.fetched += 1;
        }
        progress(picked.len(), picked.len());
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_saved_state() {
        let dir = std::env::temp_dir().join(format!("tweedsdata-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let c = Client::with_server(&dir, "1.0.0", "http://127.0.0.1:9").unwrap();
        let a = c.pubkey_b64().unwrap();
        assert_eq!(a, c.pubkey_b64().unwrap(), "the key is kept");
        assert!(c.saved().device_id.is_none());
        c.keep(&json!({ "device_id": "abc", "account": { "status": { "state": "trial" } } })).unwrap();
        assert_eq!(c.saved().device_id.as_deref(), Some("abc"));
        assert_eq!(c.saved().account.unwrap()["status"]["state"], "trial");
        c.forget().unwrap();
        assert!(c.saved().device_id.is_none());
        assert_ne!(a, c.pubkey_b64().unwrap(), "a fresh key after forgetting");
        // nothing listening: a sentence the user can act on
        let e = c.check().unwrap_err();
        assert!(e.contains("isn't activated"), "{e}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn errors_read_well() {
        assert_eq!(server_error(402, r#"{"error":"Your free trial has ended."}"#), "Your free trial has ended.");
        assert!(server_error(502, "<html>").contains("not answering"));
    }
}
