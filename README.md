# TweedPlot

**A chart plotter, passage planner and weather router for Windows, macOS and Linux, built for racing, cruising and fishing.** Free and open source, from [TweedsMarine](https://tweedsmarine.nz), Nelson, New Zealand.

![TweedPlot under way through French Pass: the top bar, the toolbar, the chart with the route being navigated, the tidal streams and the COG vector, and the data panel with own ship, the highway to the next mark and the AIS targets](docs/images/hero.jpg)

TweedPlot puts charts, forecast weather, ocean data, weather routing, live instruments, AIS and alarms in one window. Your data stays in plain files on your own PC. There are no accounts and no subscriptions, and once your charts and forecasts are downloaded it works with no internet connection at sea.

It began as a tool for racing skippers who wanted routing, weather and instruments in one place, and has grown to suit fishing boats and cruising yachts as well. It is built in New Zealand, so the New Zealand data (LINZ charts, tides and depths) is the best supported, but nothing stops you using it anywhere in the world with S-57 charts and global weather.

> **Not a certified navigation system.** TweedPlot is a planning and situational-awareness aid, not an ECDIS. Charts and forecasts can be wrong or out of date. Keep a lookout and carry official charts.

> **This is a beta.** It has been used on the water by its author, but not by many people yet. That is why it is here: please try it, tell us what breaks, and tell us what you need. See [Testing and feedback](#testing-and-feedback).
>
> **Mac and Linux testers wanted.** The macOS and Linux builds have had no reports from testers yet. If you can run TweedPlot on either, please tell us how it went.

## A New Look - designed for accessibility

The look follows the [OpenBridge](https://www.openbridge.no) design guidelines used on ship's bridges: a top bar with the menu, the views, the alerts, **Event** and **MOB**; a toolbar down the chart; a panel on the left for planning and weather work; and a data panel you can arrange yourself. Four views (Navigation, Planning, Environment and Instruments) each keep their own layout, and the day, dusk and night colours (including the IHO night palette) keep your night vision.

## What it does now

**Charts**
- LINZ New Zealand vector charts and S-57 ENCs, drawn with the IHO S-52 colours and symbols, with safety depth and contour, Base / Standard / All display, light sectors and chart feature details on a click.
- Encrypted **S-63** charts through the separate TweedPlot S-63 Charts plugin.
- Legacy Kap/BSB charts, GeoTIFF, satellite photos (direct download from Sentinel), MBTiles, KMZ/KML.
- Worldwide coastline and depths, 1 m LINZ high-resolution depths, marine boundaries and fishing rules.
- **Own soundings:** build your own depth picture from your tracks and TimeZero PBG/XYZ files, reduced to chart datum.
- Optional OpenStreetMap and OpenSeaMap layers, off by default and sending nothing while off.

**Weather, ocean and tides**
- A GRIB viewer for many runs at once: time slider, meteograms, and the differences between models and between runs shaded on the chart.
- Downloads of ECMWF, GFS and other models, Copernicus ocean data, sea surface temperature, currents, chlorophyll, water-column temperature and salinity.
- Weather stations, buoys, tide predictions and tidal streams.

**Routing and planning**
- Isochrone weather routing from your polar, with tack and gybe costs, GRIB currents, wave and wind limits, and avoidance of land, shallow water, dangers, marine farms and your own barrier zones.
- Compare routings, run each GRIB in turn, sweep a row of gates to see what each option costs, and see the weather the boat will meet along a route.
- Routes with rounding choices for each mark, rulers, GPX import and export, kept in a library you can also open in QGIS.

**On the water**
- Live data from Signal K, straight from NMEA 0183 over serial, TCP and UDP, or from NMEA 2000 through an Actisense NGT-1, with failover between sources and a choice of device for each kind of data; output to the autopilot (NMEA 0183, or NMEA 2000 through the NGT-1).
- A configurable data panel, an Instruments view with a sounder, 24-hour history, and a replay of recorded passages.
- AIS from your own receiver or the internet (aisstream.io, Open Waters), with CPA and TCPA, your own fleet, and YB race tracking.
- Alarms for depth, safety contour ahead, air draft, off track, arrival, anchor, collision, closed areas and lost position, acknowledged from one alert list. One-press man overboard.
- For fishing: temperature breaks, eddies and chlorophyll on the same chart as the depths, species presets you can adjust, a line-shooting timer, and a catch log.

A full manual is built in (press F1) and works offline.

## Screenshots

| | |
| --- | --- |
| ![Planning view](docs/images/planning.jpg) **Planning**: the route from Nelson to Wellington by French Pass | ![Environment view](docs/images/environment.jpg) **Environment**: wind, currents and the Golden Globe Race fleet south of Australia |
| ![Gate sweep](docs/images/gate-sweep.jpg) **Gate sweep**: seven gates on the way to Hobart, ranked by time lost | ![Weather on route](docs/images/weather-on-route.jpg) **Weather on route**: what the boat meets on the way to Torrent Bay |
| ![Race routings](docs/images/race.jpg) **Racing**: two start times for the Coastal Classic | ![Model agreement](docs/images/agreement.jpg) **Agreement**: where two forecast runs disagree |
| ![Own soundings](docs/images/own-soundings.jpg) **Own soundings**: your own seabed (here the Cook River's drowned valley), with a target depth | ![Instruments view](docs/images/instruments.jpg) **Instruments**: wind dial, highway, compass, rudder angle and sounder |
| ![AIS target](docs/images/ais.jpg) **AIS**: a target's details, with its CPA on the chart | ![Alerts](docs/images/alarms.jpg) **Alerts**: the alert list with ACK |
| ![Man overboard](docs/images/mob.jpg) **Man overboard**: one press, then steer back on the highway | ![Night colours](docs/images/night.jpg) **Night (IHO)**: night colours to keep your night vision |
| ![Line shooting](docs/images/line-shooting.jpg) **Fishing**: the line-shooting timer | |

## What it does not do (yet)

- **It is not certified.** Not for use as a primary means of navigation.
- **Mac and Linux are untested.** Builds for Windows 10 and 11 (Intel and ARM), macOS and Linux are on the Releases page, but only Windows has been used on the water so far. The TweedPlot S-63 Charts plugin is for Windows only. No tablet or phone version yet.
- **NMEA 2000 direct through an Actisense NGT-1 only.** Other NMEA 2000 gateways work through Signal K, or as NMEA 0183 where the gateway converts.
- **S-100 / S-101 charts** are not read yet. (The IHO S-101 symbols are used to draw the charts we do read.)
- **No radar overlay.** Radar (ARPA) targets sent as NMEA are shown, and there is a radar simulator built in that tests the frame rate your hardware can reach: run it and let us know how it goes.
- **Touch screens** are not supported: TweedPlot is laid out for a mouse (or trackball) and keyboard.
- Installers are **not yet code-signed**, so Windows may warn you the first time. A Mac will complain too: right-click the app and choose Open.

## What is coming

In roughly this order, driven by what testers ask for:

1. **macOS and Linux:** fixing what testers find, so all three systems are equally at home.
2. **S-100 family:** S-101 charts first, then bathymetric surfaces, water levels and surface currents.
3. **Better routing:** tidal streams and ocean currents as routing input, ensembles, and a time-lost map.
4. **More weather:** more models and servers, and historical weather and pilot-chart style climatology for passage planning.
5. **A TweedsMarine weather data server:** low-bandwidth weather data from all the models TweedPlot supports, cut to the area, fields and times you ask for, for boats on satellite, 4G or marina Wi-Fi. It will be a paid service; the fee is not set yet and will depend on what the server costs to set up and run, and on how many people use it.
6. **More for racing:** start line tools and laylines with current, target speeds against your polar, a recorder with replay and analysis.
7. **A tablet companion.**

## Download

Installers for Windows 10 and 11 (Intel and ARM), macOS (universal) and Linux are on the [Releases](../../releases) page. The installers aren't code-signed yet: Windows SmartScreen may warn you the first time (choose **More info › Run anyway**), and on a Mac, right-click the app and choose **Open**, or allow it in **Privacy & Security**.

Once installed, TweedPlot looks for a newer version a minute after it starts and twice a day, when there is an internet connection. It tells you, and installs only when you choose to. Updates are signed by TweedsMarine and checked before they install. You can turn this off in Settings › Diagnostics › Software updates.

You provide your own chart data. The manual's *Getting started* and *Charts* sections explain how to download the LINZ data and load ENC cells.

## Testing and feedback

The most useful things you can tell us:

- **How it runs on macOS or Linux.** These builds have had no tester reports yet: whether it installs and starts, whether the charts draw, and whether your instruments connect. Every report helps.
- Anything that crashes, freezes or draws wrongly (with a screenshot if you can).
- How it behaves with your instruments: which gateway, which sentences, what was missing.
- Anything a fishing or racing skipper needs that is not here.

Please open an [issue](../../issues). One feature request per issue is easiest to track.

## Build from source

You need Rust, Node.js and the Tauri prerequisites for Windows. See [SETUP-WINDOWS.md](SETUP-WINDOWS.md), then:

```
cargo test
cd app
npm install
npm test
npm run tauri dev
```

Architecture, crate layout and data details are in [DEVELOPING.md](DEVELOPING.md).

## Contributing

Bug reports, ideas and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Licence

- Code: [GNU GPL v3.0 or later](LICENSE), with a [plugin exception](LICENSE-PLUGIN-EXCEPTION.md): separate plugin programs that talk to TweedPlot only through its plugin interface may be under any licence. If you distribute a modified version you must release it under the same licence, with its source.
- The shared crates `crates/enc-s57` (S-57 reader and converter) and `crates/plugin-api` (the plugin interface): MIT or Apache-2.0.
- Manual and documentation: CC BY-SA 4.0 ([LICENSE-DOCS.txt](LICENSE-DOCS.txt)).
- The screen uses the [OpenBridge](https://www.openbridge.no) web components, palettes and icons (`@oicl/openbridge-webcomponents`), licensed under the GNU AGPL v3.0, and the Noto Sans font (SIL Open Font License 1.1): see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- The TweedPlot and TweedsMarine names and logos are not licensed for modified versions: see [TRADEMARKS.md](TRADEMARKS.md).
- Third-party data and libraries (LINZ, OpenStreetMap, Natural Earth, GSHHG, NOAA, ECMWF and others): see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and [NOTICE.md](NOTICE.md).

Encrypted (S-63) charts are handled not by TweedPlot itself but by the **TweedPlot S-63 Charts** plugin, TweedsMarine's separately licensed program, installed from Chart › Encrypted charts. Unencrypted S-57 ENCs and the LINZ data need no plugin.
