Test build. Not for navigation.

**Installers:** as for beta.9.
- **Windows:** `TweedPlot_1.0.0-beta.10_x64-setup.exe` for most PCs; `TweedPlot_1.0.0-beta.10_arm64-setup.exe` for Windows on Arm. Not code-signed yet: choose More info › Run anyway at the SmartScreen warning.
- **Mac:** `TweedPlot_1.0.0-beta.10_universal.dmg` (macOS 11 or later). Not notarised yet: System Settings › Privacy & Security › Open Anyway.
- **Linux (x64):** `.deb`, `.rpm` or `.AppImage`.

Installed copies offer this update themselves if you allowed update checks.

## What's new since beta.9

- **Replay an NMEA 0183 file.** Settings › Connections › Replay a log › **Play an NMEA 0183 file…** plays a plain text file of NMEA sentences (from a logger, a terminal program or OpenCPN) in place of your NMEA inputs. The file can hold several instruments, or two GPS receivers, logged out of order. The same bar controls it as a Signal K log: pause, speed and position. Nothing is recorded from a replay.
- **Own soundings from NMEA logs.** Get data › Own soundings › **From NMEA log…** reads one log or a whole folder of them (Ctrl+A in the file chooser) without playing them. Each depth is placed at the GPS fix and reduced to chart datum with the tide at the time it was logged. It is then checked as tracks are.
- **Offshore check against the world depths.** Where no chart has depth areas, new soundings are now checked against the world depths off the continental shelf. This leaves out a sounder that lost the bottom over deep ocean. **Check offshore** applies the same check to the soundings you already have; nothing is deleted, and **Show left out** marks them.
- **The look-ahead cone follows real turns.** It curves when the course is really changing. It ignores small course corrections and yaw, so a narrow channel gives fewer false alarms. Without a rate-of-turn sensor it works the turn out from the course or heading.
- **Look-ahead settings from Chart › Safety.** A link there goes to Alarms › Look-ahead, where the cone's length is set.
- **Shorter Own soundings list.** The list of files and tracks your soundings came from is folded into one line (**Added from …**). Open it to see every file.
- **Manual pictures retaken.** Pictures that showed the coarse world coastline through the charts have been replaced.

Please report problems and ideas as GitHub issues, with a Capture screenshot where it helps.
