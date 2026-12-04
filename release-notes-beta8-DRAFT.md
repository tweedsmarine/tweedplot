Test build. Not for navigation.

**Installers:**
- **Windows:** `TweedPlot_1.0.0-beta.8_x64-setup.exe` for most PCs; `TweedPlot_1.0.0-beta.8_arm64-setup.exe` for Windows on Arm (Snapdragon, Surface Pro X …). Not code-signed yet: Windows SmartScreen will warn ("Windows protected your PC"): choose More info › Run anyway.
- **Mac:** `TweedPlot_1.0.0-beta.8_universal.dmg`, for Apple silicon and Intel Macs, macOS 11 or later. Not notarised yet: the first start is blocked ("Apple could not verify…"): choose Done, then System Settings › Privacy & Security › Open Anyway.
- **Linux (x64):** `.deb` for Debian, Ubuntu and Mint; `.rpm` for Fedora and openSUSE; `.AppImage` for others (make it executable, then run it). For a serial NMEA input, add yourself to the `dialout` group. Only the AppImage updates itself; for the .deb or .rpm, install the new package.
- The S-63 Charts plugin is Windows only.

**Mac and Linux testers wanted.** The Mac and Linux builds have had no reports yet. If you can install either, please tell us how it went, good or bad: whether it starts, whether the charts draw, whether your instruments connect.

Installed copies offer this update themselves if you allowed update checks.

## What's new since beta.7

**A new, bridge-style screen.** TweedPlot now takes its layout, colours, controls and icons from OpenBridge, the open design system for ships' bridges (web components under the AGPL-3.0, credited in the notices). The chart itself keeps the IHO S-52 colours and symbols.
- **Nothing covers the chart:** panels sit beside it and the chart narrows to make room.
- **Top bar** in every view: ☰ menu, the four views (Navigation, Planning, Environment, Instruments), chart detail with **Std** to get back to Standard in one press, the alerts, the colours, **Event**, the anchor, **MOB** beside the clock, and UTC.
- **Toolbar** down the chart's left edge, with OpenBridge's icons.
- **Left panel** in Planning and Environment: the chart time and the route plan; Explore and Get data.
- **Data panel:** the same own-ship block in every view (HDG, COG, SOG, STW, depth, position, local and UTC time), then a **position quality** line (GNSS fix, HDOP, datum) that opens to the inputs and a satellite sky view.
- **Alerts** all in the top bar: the most important unacknowledged one as a message, and the alert button with the count; click for the list, with ACK for each.
- **Event** replaces Drop: a time-stamped event mark at the boat, with no alarm.
- **Colours:** OpenBridge's bright, day, dusk and night palettes round the chart, matched to the IHO day, dusk and night chart colours, with a brightness slider (N steps through them). Red and flashing are kept for alarms; alert levels have fixed colours; a reading whose data has stopped keeps its last value, outlined, with STALE.
- Noto Sans throughout, at one size, scaled from the screen calibration.

**Safety**
- **Look-ahead zone:** an anti-grounding cone or frame ahead of the boat, curved by the rate of turn and sized from the boat's length and speed. It checks the charts first, as an ECDIS does: water shallower than the safety contour, land and dangers.
- **Search patterns:** the IAMSAR patterns (expanding square, sector, parallel sweep, creeping line, trackline) and a lost gear line, laid out from a MOB, the boat or a position, moved on with the drift, checked against the charts and steered as a route.
- **Paused plotting:** with the boat placed by hand, only that position shows; the instruments' readings are cleared instead of showing as stale, and the position line says "Paused · boat placed by hand".

**Connections**
- **NMEA 2000 direct** through an Actisense NGT-1, with a choice of device for each kind of data and failover between them. Route and cross-track data go to an NMEA 2000 autopilot.
- A **rudder angle** graphic in OpenBridge's style.
- A UDP input's **Send to** address is optional again (empty: listen only).

**Recording**
- **Voyage recording:** one Record button records the track, the instruments, events and, if chosen, AIS targets and raw NMEA, split by day.

**Weather and tides**
- **Tide card:** sunrise, sunset, civil and nautical twilight, moonrise, moonset and the moon's phase for the station, with night shaded on the tide curve.
- Secondary tide ports, their gauges and the tidal stream diamonds show from about 1:400,000, so the small-scale chart isn't crowded with them.

**Chart**
- The coarse world coastline no longer shows through the charts: it is drawn only where no chart is.
- Clicking an AIS target in the list or the data panel turns Follow off, so the chart stays on the target.

**Fishing**
- Line shooting: **Finish** gives five seconds for the second press, and is greyed out once the set is finished.

**Fixes**
- A job's **Cancel** (on downloads, imports and the like) asks twice ("Stop it?"), so a slip doesn't throw away a long download; ✕ only hides the card.

**The manual** has been rewritten for the new screen, with new pictures throughout.

**Not yet tested on real equipment:** NMEA 2000 through the NGT-1 and the NMEA 2000 autopilot output were tested with recorded and simulated data. Please report how they behave with your instruments and autopilot.

Please report problems and ideas as GitHub issues, with a Capture screenshot where it helps.
