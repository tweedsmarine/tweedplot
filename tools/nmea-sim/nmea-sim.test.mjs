// node --test tools/nmea-sim/nmea-sim.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { checksum, checksumOk, plainSentence, timeOf, timeline } from "./nmea-sim.mjs";

const s = (body) => `$${body}*${checksum(body)}`;
const rmc = (talker, hms) => s(`${talker}RMC,${hms},A,4056.000,S,17348.000,E,8.0,054.0,061226,22.0,E,A`);
const gga = (talker, hms) => s(`${talker}GGA,${hms},4056.000,S,17348.000,E,1,10,0.9,5.0,M,20.0,M,,`);

test("logged lines made plain", () => {
  assert.equal(plainSentence("2026-12-06T10:00:00.123Z;$GPHDT,054.0,T*1F"), "$GPHDT,054.0,T*1F");
  assert.equal(plainSentence("$GP*00"), null, "too short to be a sentence");
  assert.equal(plainSentence("\\s:gps2,c:1765015200*5B\\!AIVDM,1,1,,A,13u?etPv2;0n:dDPwUM1U1Cb069D,0*24"), "!AIVDM,1,1,,A,13u?etPv2;0n:dDPwUM1U1Cb069D,0*24");
  assert.equal(plainSentence("# a comment"), null);
  assert.equal(plainSentence(""), null);
  assert.ok(checksumOk(rmc("GP", "100000.00")));
  assert.ok(!checksumOk("$GPHDT,054.0,T*00"));
  assert.equal(timeOf(rmc("GP", "101502.50")), 36902.5);
  assert.equal(timeOf("$GPHDT,054.0,T*1F"), null);
});

test("two GPS out of order: one clock, time never runs backwards", () => {
  const lines = [
    "garbage before the first fix",
    "$HEHDT,050.0,T*2B",
    rmc("GP", "100000.00"), gga("GP", "100000.00"), rmc("GN", "095959.00"), "$HEHDT,051.0,T*2A",
    rmc("GP", "100001.00"), rmc("GN", "100000.00"), gga("GP", "100001.00"),
    rmc("GP", "100001.00"), // a late duplicate
    rmc("GN", "100001.00"), rmc("GP", "100002.00"),
    rmc("GP", "100000.00"), // a stray old one: stays in its step
    rmc("GP", "100005.00"), // a gap
  ];
  const { steps, clock } = timeline(lines);
  assert.equal(clock, "GPRMC", "the most frequent RMC");
  assert.deepEqual(steps.map((g) => g.t), [0, 1, 2, 5]);
  assert.equal(steps[0].lines.length, 5, "the heading before the first fix goes with the first step");
  assert.equal(steps[1].lines.length, 5, "the late GN fix and the duplicate stay in step 1");
  assert.equal(steps[2].lines.length, 2);
  assert.equal(steps.flatMap((g) => g.lines).length, 13, "every sentence sent once");
});

test("clock chosen by hand, GGA when there is no RMC, and midnight", () => {
  assert.equal(timeline([rmc("GP", "100000"), rmc("GN", "100000"), rmc("GN", "100001")], { clock: "GPRMC" }).clock, "GPRMC");
  assert.equal(timeline([gga("GN", "100000"), gga("GN", "100001")]).clock, "GNGGA");
  const night = timeline([rmc("GP", "235958.00"), rmc("GP", "235959.00"), rmc("GP", "000000.00"), rmc("GP", "000001.00")]);
  assert.deepEqual(night.steps.map((g) => g.t), [0, 1, 2, 3]);
  const none = timeline(["$HEHDT,050.0,T*2B", "$HEHDT,051.0,T*2A"]);
  assert.equal(none.clock, null);
  assert.equal(none.steps.length, 1);
});
