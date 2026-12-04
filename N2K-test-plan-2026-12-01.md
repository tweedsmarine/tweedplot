# NMEA 2000 test with the Actisense NGT-1: plan

The aim is to record everything on the network, with notes saying what you were doing at each moment, so the NMEA 2000 input can be built from real data. Everything is saved on the laptop; no internet is needed. Send the files when you are back online.

## Before you go (with internet)

1. Pull the new build: `git fetch tweedplot-openbridge-n2k-2026-11-30.bundle openbridge:openbridge` then build as usual.
2. Check the NGT-1 driver is installed (Actisense's FTDI driver). With the NGT-1 plugged in, Device Manager should show a COM port for it. Note the number.
3. Optional fallback: install Actisense **NMEA Reader** too, in case TweedPlot's capture has a problem on the day.

## On the boat

### 1. Set up (5 minutes)
- Plug the NGT-1 into the backbone (a drop cable and T-piece, not on a terminator) and into the laptop.
- In TweedPlot, **Settings › Connections › NMEA 0183 inputs**: turn off any input that uses the NGT-1's COM port. (Only one program can open a port; close NMEA Reader too.)
- **Settings › Connections › NMEA 2000**: choose the port (↻ if it isn't listed). Leave **Ask it for every PGN** ticked.
- Press **Start capture**.

### 2. Check it is working (first minute)
- **Bytes** should climb at once. If they stay at 0: wrong port, or the NGT-1 isn't powered from the bus (its LED).
- **Messages** should climb too. Bytes but no messages: write a note, stop, and try NMEA Reader to see if it decodes.
- **Bad** (bad checksums) should stay at or near 0. Note it if it climbs.
- The PGN table fills with what is on the bus. Take a screenshot of it after a minute.

### 3. A quiet baseline (5 minutes)
Everything on and settled, boat stationary. Note: "baseline, alongside, all on".

### 4. Exercise each device, with a note before each step
Type a note *before* you change anything, e.g. "wind display: changing damping". Keep each step to a minute or so. Skip what the boat hasn't got.

| Device | What to do |
|---|---|
| GPS | Note fix status; if possible, cover or unplug the antenna for 30 s and restore |
| Heading / compass | Note the heading shown on a display; turn the boat or the sensor if it can be moved |
| Rate of turn | Same as heading |
| Wind | Note the wind shown; spin the cups by hand if reachable |
| Depth | Note the depth shown on a display |
| Speed log | Spin the paddlewheel by hand if reachable; note STW shown |
| Water and air temperature, pressure | Note the values shown |
| Rudder angle | Hard to port, centre, hard to stbd, slowly; note the readings at each end |
| Autopilot | Standby → Auto → +10° → −10° → Wind (if it has it) → Track/Nav → Standby. A note at each mode change. Also note the rudder limits shown in the autopilot's own settings |
| Engine | Start, idle, some revs, stop. Note RPM, temperatures, hours shown |
| Tanks, batteries | Note the levels and voltages shown |
| AIS | Leave it running a while to catch other vessels' class A and B messages |
| Displays / MFDs | Change a setting (e.g. a waypoint or route on the plotter) to see what it sends |
| Power cycle | Turn one device off and on again (its address claim and product info appear) |

### 5. A second short capture without "every PGN"
**Stop capture**, untick **Ask it for every PGN**, start again for 2 minutes, stop. This shows what the NGT-1 passes by default.

### 6. Finish
- **Stop capture**.
- **Show the files** opens the folder. Each capture is a `.ngt` (raw bytes) and a `.csv` (readable, with your notes).
- Zip the whole `n2k` folder, together with the screenshots and a list of the devices on board (make and model, if you know them).

## If something goes wrong
- "Couldn't open the port": another program or an NMEA 0183 input has it, or the wrong port.
- TweedPlot shows nothing at all: record a few minutes with NMEA Reader (its log file) and send that instead.
- Write a note of anything odd as it happens; the time in the note lines it up with the data.

## Back online
Send the zip. I'll decode it, list each device and what it sends, and build the NMEA 2000 input from it.
