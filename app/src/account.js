// Settings › Account: the TweedsMarine data subscription on this PC.
//
// Shown from what was last heard (kept on disk), so it opens offline. The server is only
// asked when a button here is pressed (no internet unasked).

import { stamp, dateOf } from "./timefmt.js";
import { ask } from "./ask.js";

// the API module, not window.__TAURI__ (that global is only there with withGlobalTauri, which TweedPlot doesn't set)
import { invoke } from "@tauri-apps/api/core";
const $ = (id) => document.getElementById(id);
const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const PLANS = "https://tweedsmarine.nz/data";

/** One line for a status from the server. */
export function statusText(a, now = Date.now() / 1000) {
  const st = a?.status ?? {};
  switch (st.state) {
    case "active": {
      const days = Math.ceil((st.until - now) / 86400);
      return { text: `Paid to ${dateOf(st.until)}`, caution: days <= 7 ? `Ends in ${days} day${days === 1 ? "" : "s"}: renew to keep downloading.` : "" };
    }
    case "grace":
      return { text: `Due on ${dateOf(st.due)}`, caution: `Downloads keep working until ${dateOf(st.grace_until)} while your payment arrives. Reference: ${a.reference}.` };
    case "trial":
      return st.ends ? { text: `Free trial until ${stamp(st.ends)}`, caution: "" } : { text: "Free trial: its 3 days start with your first download", caution: "" };
    case "trial_ended":
      return { text: `Free trial ended ${stamp(st.ended)}`, caution: "Subscribe to keep downloading (Plans and prices), then enter the code that comes with it (I have a code). The data you downloaded stays usable." };
    case "awaiting_payment":
      return { text: "Waiting for your payment", caution: `Downloads start once it's recorded. Reference: ${a.reference}.` };
    case "ended":
      return { text: `Ended ${dateOf(st.ended)}`, caution: "Renew to download new data. The data you downloaded stays usable." };
    case "suspended":
      return { text: "Suspended", caution: "Contact TweedsMarine." };
    default:
      return { text: "", caution: "" };
  }
}

export function setupAccount() {
  if (!$("acct-state")) return;
  let saved = null;
  const msg = (t, kind) => { $("acct-msg").textContent = t ?? ""; $("acct-msg").className = `wx-note${kind === "bad" ? " acct-caution" : ""}`; };
  const show = (id, on) => { $(id).hidden = !on; };
  const openUrl = (url) => invoke("open_url", { url }).catch(() => window.open(url));
  const pcDefault = (vessel) => `${vessel || "Vessel"} planning PC`;

  function render() {
    const a = saved?.account;
    const on = !!saved?.activated;
    show("acct-start", !on);
    show("acct-active", on);
    const state = a?.status?.state;
    const onTrial = state === "trial" || state === "trial_ended";
    // on a free trial, a subscription's code moves this PC onto the subscription
    show("acct-code-btn2", on && onTrial);
    if (on) { show("acct-trial", false); if (!onTrial) show("acct-code", false); }
    if (!on) { $("acct-state").innerHTML = "<div>This PC isn't set up for TweedsMarine data.</div>"; return; }
    const st = statusText(a);
    const me = a?.this_device;
    const pcs = (a?.devices ?? []).map((d) => `${esc(d.name)}${d.this ? " (this PC)" : ""}${d.last_used ? `, last used ${stamp(d.last_used)}` : ""}`).join("; ");
    const m = a?.month;
    const use = m ? `${m.downloads} download${m.downloads === 1 ? "" : "s"}, ${(m.bytes / 1e6).toFixed(1)} MB${m.quota_bytes ? ` of ${(m.quota_bytes / 1e6).toFixed(0)} MB fair use` : ""}` : "";
    $("acct-state").innerHTML = [
      // the status already says "Free trial…": the plan's name would only repeat it
      `<div class="acct-head">${esc(a?.vessel || "")}${a?.plan_name && !onTrial ? ` · ${esc(a.plan_name)}` : ""} · ${esc(st.text)}</div>`,
      st.caution ? `<div class="acct-caution">${esc(st.caution)}</div>` : "",
      `<div>This PC: ${esc(me?.name ?? "")} · PCs: ${(a?.devices ?? []).length} of ${a?.seats ?? 2}${pcs ? ` (${pcs})` : ""}</div>`,
      use ? `<div>This month: ${esc(use)}</div>` : "",
      `<div class="wx-note">As of ${saved?.checked ? stamp(saved.checked) : "—"} · account ${esc(a?.reference ?? "")}${a?.email ? ` · ${esc(a.email)}` : ""}</div>`,
    ].join("");
  }

  async function load() {
    saved = await invoke("tweeds_account").catch(() => null);
    render();
  }
  async function busy(button, work) {
    button.disabled = true;
    msg("Asking TweedsMarine data…");
    try { await work(); } catch (e) { msg(String(e), "bad"); } finally { button.disabled = false; }
  }

  $("acct-try").onclick = () => { show("acct-trial", true); show("acct-code", false); $("acct-t-email").focus(); };
  const openCode = () => {
    show("acct-code", true); show("acct-trial", false); $("acct-replace").hidden = true;
    const a = saved?.account;
    if (a?.email && !$("acct-c-email").value) $("acct-c-email").value = a.email;
    if (a?.this_device?.name && !$("acct-c-pc").value) $("acct-c-pc").value = a.this_device.name;
    $(a?.email ? "acct-c-code" : "acct-c-email").focus();
  };
  $("acct-code-btn").onclick = openCode;
  $("acct-code-btn2").onclick = openCode;
  for (const b of document.querySelectorAll(".acct-cancel")) b.onclick = () => { show("acct-trial", false); show("acct-code", false); msg(""); };
  $("acct-plans").onclick = () => openUrl(saved?.account?.plans_url || PLANS);
  $("acct-renew").onclick = () => openUrl(saved?.account?.plans_url || PLANS);
  $("acct-t-vessel").oninput = (e) => { if (!$("acct-t-pc").dataset.typed) $("acct-t-pc").value = pcDefault(e.target.value.trim()); };
  $("acct-t-pc").oninput = (e) => { e.target.dataset.typed = "1"; };

  $("acct-trial").onsubmit = (e) => {
    e.preventDefault();
    const b = e.submitter ?? $("acct-trial").querySelector("button[type=submit]");
    busy(b, async () => {
      await invoke("tweeds_trial", { email: $("acct-t-email").value, vessel: $("acct-t-vessel").value, name: $("acct-t-name").value, mmsi: $("acct-t-mmsi").value, phone: "", pcName: $("acct-t-pc").value || pcDefault($("acct-t-vessel").value) });
      msg("Free trial started. Choose a source marked \"subscription\" in Environment › Get data › Download GRIBs.");
      await load();
    });
  };

  // both PCs in use: the server lists them, and one can be replaced (once a month)
  function offerReplace(err) {
    let offer = null;
    try { offer = JSON.parse(err); } catch { return false; }
    if (!offer?.devices?.length) return false;
    $("acct-replace").hidden = false;
    $("acct-replace").className = "acct-replace";
    $("acct-replace").innerHTML = `<div class="acct-caution">${esc(offer.message)}</div>` +
      offer.devices.map((d, i) => `<label><input type="radio" name="acct-rep" value="${esc(d.id)}"${i === 0 ? " checked" : ""}/> Replace ${esc(d.name)}${d.last_used ? ` (last used ${stamp(d.last_used)})` : ""}</label>`).join("");
    msg("Choose the PC this one replaces, then press Activate again.");
    return true;
  }
  $("acct-code").onsubmit = (e) => {
    e.preventDefault();
    const b = e.submitter ?? $("acct-code").querySelector("button[type=submit]");
    const replace = $("acct-replace").hidden ? null : document.querySelector("input[name=acct-rep]:checked")?.value ?? null;
    busy(b, async () => {
      try {
        await invoke("tweeds_activate", { email: $("acct-c-email").value, code: $("acct-c-code").value, pcName: $("acct-c-pc").value || pcDefault(""), replace });
      } catch (err) {
        if (offerReplace(String(err))) return;
        throw err;
      }
      msg("This PC is activated.");
      await load();
    });
  };

  $("acct-check").onclick = () => busy($("acct-check"), async () => {
    try {
      await invoke("tweeds_check");
      msg("");
    } catch (err) {
      const s = String(err);
      // released or replaced on the server: this PC's activation is no use any more
      if (/released|isn't registered/.test(s)) {
        await invoke("tweeds_forget").catch(() => {});
        msg(`${s} It has been cleared from this PC.`, "bad");
      } else throw err;
    }
    await load();
  });
  $("acct-release").onclick = async () => {
    const ok = await ask({ title: "Release this PC?", note: "Its place on the subscription can then be used by another PC. Data you've downloaded stays. To use TweedsMarine data here again you'll need a new activation code.", ok: "Release" });
    if (!ok) return;
    busy($("acct-release"), async () => {
      await invoke("tweeds_release");
      msg("This PC has been released.");
      await load();
    });
  };
  // developer switch: only offered on a developer's PC (debug build, TWEEDS_DEV=1, or C:\dev\tweedplot-data)
  let dev = { available: false, direct: false };
  const showDev = () => {
    $("acct-dev").hidden = !dev.available;
    $("acct-dev-direct").checked = !!dev.direct;
  };
  $("acct-dev-direct").onchange = async (e) => {
    try {
      const on = await invoke("tweeds_set_dev_direct", { on: e.target.checked });
      dev.direct = on;
      msg(on ? "Developer: subscription downloads now go straight to the sources from this PC." : "Developer: subscription downloads go through TweedsMarine data again.");
    } catch (err) { msg(String(err), "bad"); }
    showDev();
  };
  invoke("tweeds_dev").then((d) => { dev = d ?? dev; showDev(); }).catch(() => {});
  load();
  return { refresh: load, get: () => saved, direct: () => !!(dev.available && dev.direct) };
}
