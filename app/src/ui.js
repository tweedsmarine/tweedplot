// Icon rail and drawer: one panel open at a time, so the chart keeps the screen.

import { placing } from "./modes.js";

const KEY = "racenav.ui";

export function setupRail(map) {
  const rail = document.getElementById("rail");
  const drawer = document.getElementById("drawer");
  const title = document.getElementById("drawer-title");
  for (const pane of document.querySelectorAll(".pane[data-pane]")) {
    if (!drawer.contains(pane)) drawer.append(pane);
  }
  const panes = [...drawer.querySelectorAll(".pane")];
  const listeners = [];
  let current = null;
  let started = false;
  // panes that live elsewhere now (the Library: the Library view): opening one calls go(tab)
  const redirects = {};

  function open(name) {
    if (name && redirects[name]) { redirects[name](); return; }
    // opening a panel from anywhere (a click on a target, a menu) must be seen
    if (name && started && document.documentElement.classList.contains("no-tools")) window.dispatchEvent(new Event("racenav-need-tools"));
    current = name;
    for (const b of rail.querySelectorAll("button")) b.classList.toggle("on", b.dataset.pane === name);
    for (const p of panes) p.hidden = p.dataset.pane !== name;
    drawer.hidden = !name;
    document.body.classList.toggle("drawer-open", !!name);
    title.textContent = name ? panes.find((p) => p.dataset.pane === name)?.dataset.title ?? "" : "";
    try { localStorage.setItem(KEY, JSON.stringify({ pane: name })); } catch { /* ignore */ }
    for (const f of listeners) f(name);
    map.resize();
  }
  rail.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-pane]");
    if (b) open(current === b.dataset.pane ? null : b.dataset.pane);
  });
  document.getElementById("drawer-close").onclick = () => open(null);
  // links between drawers: <a data-goto="pane"> or data-goto="pane:tab"; data-goto-el="id" also
  // scrolls to that control's row in the pane and flashes it
  drawer.addEventListener("click", (e) => {
    const a = e.target.closest("[data-goto]");
    if (!a) return;
    e.preventDefault();
    const [pane, tab] = a.dataset.goto.split(":");
    if (redirects[pane]) { redirects[pane](tab); return; }
    open(pane);
    if (tab) drawer.querySelector(`.pane[data-pane="${pane}"] .tabs button[data-tab="${tab}"]`)?.click();
    const el = a.dataset.gotoEl && document.getElementById(a.dataset.gotoEl);
    if (el) {
      const row = el.closest(".wx-row") ?? el;
      requestAnimationFrame(() => {
        row.scrollIntoView({ block: "center" });
        row.classList.remove("goto-flash");
        void row.offsetWidth; // restart the animation
        row.classList.add("goto-flash");
        setTimeout(() => row.classList.remove("goto-flash"), 1700);
      });
    }
  });
  window.addEventListener("keydown", (e) => {
    // Esc closes the drawer only when nothing else (menus, modes, selections) wants it
    if (e.key === "Escape" && !e.defaultPrevented && current && !document.querySelector(".ctx:not([hidden])") && !placing()) {
      if (document.activeElement && drawer.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
      open(null);
    }
  });

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(KEY) || "{}").pane; } catch { /* ignore */ }
  open(saved === undefined ? "weather" : saved === "route" ? "course" : saved === "boat" ? "settings" : saved);
  started = true;

  // Tabs inside a pane
  for (const tabs of drawer.querySelectorAll(".tabs")) {
    tabs.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-tab]");
      if (!b) return;
      for (const x of tabs.querySelectorAll("button")) x.classList.toggle("on", x === b);
      for (const t of tabs.parentElement.querySelectorAll(".tab")) t.hidden = t.dataset.tab !== b.dataset.tab;
      for (const f of listeners) f(current, b.dataset.tab);
    });
  }

  return {
    open,
    current: () => current,
    onChange: (f) => listeners.push(f),
    /** A pane that lives elsewhere now: its rail button goes, and opening it calls go(tab). */
    redirect(name, go) {
      redirects[name] = go;
      const i = panes.findIndex((p) => p.dataset.pane === name);
      if (i >= 0) panes.splice(i, 1);
      rail.querySelector(`button[data-pane="${name}"]`)?.remove();
      if (current === name) open(null);
    },
    /** Open a pane and one of its tabs. */
    openTab(pane, tab) {
      if (redirects[pane]) { redirects[pane](tab); return; }
      open(pane);
      drawer.querySelector(`.pane[data-pane="${pane}"] .tabs button[data-tab="${tab}"]`)?.click();
    },
  };
}
