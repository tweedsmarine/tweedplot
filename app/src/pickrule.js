// The rule for a click on the chart while an info box is open (pickgate.js).

/** The decision for one click: "pass" (nothing open, a drag, or placing), "switch" (close and let
 *  it pick what was clicked) or "dismiss" (close only, the click goes no further). */
export function pickDecision({ open, moved, placing: busy, onTarget }) {
  if (!open || moved || busy) return "pass";
  return onTarget ? "switch" : "dismiss";
}
