// The Library's own window (Library view › Pop out) has no chart and no drawers: what its lists
// do to the chart (show a track, open a route, go to a mark) must happen in the main window.
// relay(name, fn) gives a function that runs fn here and, from the Library window, also asks the
// main window to run its own fn of that name with the same arguments (plain data: ids, not
// objects). { focus: true } brings the main window to the front, for "Open in the Route drawer".

import { listen, emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { PRIMARY, LIB_ONLY } from "./role.js";

const handlers = new Map();
let listening = false;

export function relay(name, fn, { focus = false } = {}) {
  handlers.set(name, { fn, focus });
  if (PRIMARY && !listening) {
    listening = true;
    listen("lib-relay", ({ payload }) => {
      const h = handlers.get(payload?.name);
      if (!h) return;
      try { h.fn(...(payload.args ?? [])); } catch (e) { console.error(`lib-relay ${payload.name}`, e); }
      if (h.focus) { try { getCurrentWindow().setFocus(); } catch { /* not in Tauri */ } }
    }).catch(() => {});
  }
  return (...args) => {
    fn(...args);
    if (LIB_ONLY) emit("lib-relay", { name, args }).catch(() => {});
  };
}
