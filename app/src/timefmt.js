// One way to write when something happened, everywhere it is recorded: the full date and the
// 24-hour time, year first, "2026-12-11 09:40:00" (ISO 8601 with a space), in this computer's
// local time. Forecast and tide times, chart axes and live clocks keep their own short forms.

const p2 = (n) => String(n).padStart(2, "0");

/** "2026-12-11" for a Date. */
export const isoDay = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
/** "2026-12-11 09:40:00" for a Date (no seconds: "2026-12-11 09:40"). */
export const isoStamp = (d, seconds = true) => `${isoDay(d)} ${p2(d.getHours())}:${p2(d.getMinutes())}${seconds ? `:${p2(d.getSeconds())}` : ""}`;

/** Unix seconds -> "2026-12-11 09:40:00" ("" for none). */
export const stamp = (s) => (s == null || s === "" ? "" : isoStamp(new Date(s * 1000)));
/** Milliseconds -> "2026-12-11 09:40:00". */
export const stampMs = (ms) => (ms == null ? "" : isoStamp(new Date(ms)));
/** Unix seconds -> "2026-12-11". */
export const dateOf = (s) => (s == null || s === "" ? "" : isoDay(new Date(s * 1000)));

/**
 * Local date and time, then UTC: with its own date when that differs from the local one (in
 * New Zealand the UTC date is the day before until 13:00 NZDT), so "19 Dec … 19:47 UTC" never
 * puts the local date beside a UTC time on another day.
 */
export function timeBoth(t, zone) {
  const d = new Date(t);
  // zone: only for the tests (the computer's own zone otherwise)
  const localDay = d.toLocaleDateString("en-NZ", { day: "numeric", month: "short", timeZone: zone });
  const utcDay = d.toLocaleDateString("en-NZ", { day: "numeric", month: "short", timeZone: "UTC" });
  return `<span class="t-part">${localDay} ${d.toLocaleTimeString("en-NZ", { hour12: false, timeZone: zone })}<span class="u">local</span></span> ` +
    `<span class="t-part">${utcDay === localDay ? "" : `${utcDay} `}${d.toISOString().slice(11, 16)}<span class="u">UTC</span></span>`;
}
