import { test } from "node:test";
import assert from "node:assert/strict";
import { statusText } from "./account.js";
import { dateOf } from "./timefmt.js";

const now = 1_800_000_000;
const DAY = 86400;

test("account status lines", () => {
  assert.equal(statusText({ status: { state: "active", until: now + 40 * DAY } }, now).caution, "");
  assert.match(statusText({ status: { state: "active", until: now + 3 * DAY } }, now).caution, /Ends in 3 days/);
  const g = statusText({ reference: "TWD-1042", status: { state: "grace", due: now - DAY, grace_until: now + 6 * DAY } }, now);
  assert.equal(g.text, `Due on ${dateOf(now - DAY)}`);
  assert.match(g.caution, new RegExp(`until ${dateOf(now + 6 * DAY)} .*TWD-1042`));
  assert.match(statusText({ status: { state: "trial", ends: null } }, now).text, /start with your first download/);
  assert.match(statusText({ status: { state: "trial_ended", ended: now } }, now).caution, /stays usable/);
  assert.match(statusText({ status: { state: "trial_ended", ended: now } }, now).caution, /I have a code/);
  assert.match(statusText({ reference: "TWD-1", status: { state: "awaiting_payment" } }, now).caution, /TWD-1/);
  assert.equal(statusText({}, now).text, "");
});
