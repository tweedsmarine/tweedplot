// "library-changed" says what changed: { kinds: ["marks", …] } (marks, routes, routings, tracks,
// barriers, trips), or nothing for anything (a library switched, merged, imported). Each list
// reloads only for the kinds it shows, so saving a mark no longer reloads every track, trip and event.

/** The kinds in a "library-changed" event, or null for anything. */
export function libKinds(e) {
  const k = e?.payload?.kinds;
  return Array.isArray(k) ? new Set(k) : null;
}

/** A "library-changed" listener: `run(kinds)` once things settle (`delay` ms), only when one of the
 * `wanted` kinds (or anything) changed; `kinds` is a Set of the wanted kinds that did, or null for all. */
export function onLibChange(wanted, delay, run) {
  let all = false, got = new Set(), timer = 0;
  return (e) => {
    const k = libKinds(e);
    if (k && !wanted.some((w) => k.has(w))) return;
    if (!k) all = true;
    else for (const w of wanted) if (k.has(w)) got.add(w);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const kinds = all ? null : got;
      all = false; got = new Set();
      run(kinds);
    }, delay);
  };
}
