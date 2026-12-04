# Quick start

TweedPlot plans and sails passages: charts, weather, routing, AIS, alarms and fishing tools in one program. This guide shows where things are and takes you through the first steps. For the full manual, press **F1**, or open ☰ › {icon:manual} **Manual**.

## The screen

The chart has the middle of the screen. Nothing is drawn over it: everything else sits round it.

![The Navigation view on passage through French Pass: the top bar, the toolbar down the left, the chart with the route being navigated, and the data panel on the right](img/12-navigation.jpg)

**The top bar**, from the left:

- **☰** opens the menu: the views, the drawers ({icon:weather} Weather and tides, {icon:course} Route, {icon:routing} Weather routing, {icon:fleet} Targets and fleets, {icon:library} Library, {icon:chart} Chart, {icon:inst} Data panel and instruments, {icon:alarms} Alarms, {icon:search} Search), then {icon:manual} Manual, {icon:settings} Settings and About TweedPlot. A drawer opens beside the chart; **Esc** closes it. The **?** in a drawer's title bar opens the manual at that drawer.
- **The views**: {icon:view-nav} Navigation, {icon:view-plan} Planning, {icon:view-env} Environment and {icon:view-inst} Instruments. Hover one for its name; the one in use is underlined.
- **Chart detail**: **Base**, **Standard** or **All**, as on an ECDIS. **Std** appears beside it when you are not on Standard, and puts it back in one press.
- **The alerts**: the bell, with the number of alarms and warnings in force. Click it for the list, where **ACK** stops the sound.
- **The colours**: the palette button opens the bright, day, dusk and night colours, and the brightness.
- **Event** (an event mark at the boat) and the anchor button, if you turn it on in Settings › Display › **Anchor button beside MOB and Event**.
- **MOB**, on its own beside the clock. MOB, Event and the anchor are in the top bar in every view.
- **The clock**: the time in UTC. Local time is in the data panel.

**The toolbar** runs down the left edge of the chart. Each button has a short label under its icon:

- **Status**: {icon:north} **North** (north up), the live data light, {icon:live} **LIVE** or **PAUSED**, {icon:follow} **FOLLOW** or **FREE**. The live data light reads **DATA** when data is arriving, **QUIET** when the link is up but nothing has come for ten seconds, and **NO LINK** when there is no connection: click it for the connection settings.
- **Tools**: {icon:ruler} **Ruler**, {icon:ebl} **EBL** (bearing line and range ring), {icon:voyage} **Record** (records the voyage), **Readout** (the weather at the cursor), {icon:targets} **Targets** (the AIS target list), **Clear** (the track behind the boat), {icon:screenshot} **Capture** (a screenshot, saved to TweedPlot-Screenshots on the Desktop unless you choose another folder). In the Fishing use there are also **Shoot** and **Haul** (gear going in and coming up), {icon:rec} **Sndg rec** (record your own soundings) and {icon:soundings} **Sndgs** (your soundings as a seabed).
- **Display**: **View** (switch views, or show a view without the chart), **Left** (show or hide the left panel, in Planning and Environment) and {icon:side} **Right** (show or hide the data panel: **O**).

Hover any button for what it does. When the window is too short for all of them, scroll the toolbar.

**The data panel**, on the right:

- **The status line**: LIVE, PAUSED or REPLAY, north up or turned, how the chart moves, and the scale. **✎** changes what the panel shows; **⟩** hides it to one line under the chart (**O**).
- **Own ship**: heading, course and speed over the ground, speed through the water, depth, position and time. A reading that has stopped arriving says **STALE**.
- **Sections that suit the view**: highway, route, sea, wind, own soundings, targets and so on. Click a section's name to open or close it.

**The left panel**, in Planning and Environment only: the controls for that work. In Planning, the route plan and the chart time; in Environment, **Explore** (chart time, the loaded GRIBs, weather layers and filters) and **Get data** (downloads). **⟨** hides it; **Left** on the toolbar brings it back.

**On the chart**: right-click for most things (move the boat, start a route, new mark, drop anchor, go to, meteogram, ruler…), and click a light, buoy, AIS target or area for its details.

**The views.** **Navigation** (F2) is for under way, **Planning** (F3) for routes and weather, **Environment** (F6) for weather, ocean and seabed, and **Instruments** (F4) for large readings without the chart. TweedPlot starts in Navigation. ☰ › **Live data** shows the NMEA sentences as they arrive.

## First start

1. **Welcome**: choose what the boat is mostly for: **Cruising**, **Fishing** or **Racing**. This sets up the toolbar, the data panel and the Instruments view. You can change it later in Settings › Display › **Use**.
2. ☰ › {icon:settings} **Settings › Vessel**: the boat's name, **MMSI** (so your own AIS isn't shown as a target), **draft**, **length**, **air draft**, **transducer depth**, and where the GPS antenna is (metres from the bow). Each is saved as you change it.
3. **Settings › Connections**: where the live data comes from: a **Signal K** server, or **NMEA 0183** straight from a COM port, TCP or UDP. The live data light in the toolbar reads **DATA** once a position arrives.
4. ☰ › {icon:chart} **Chart › Safety**: the **safety depth** (draft plus a margin) and the **safety contour** (drawn bold).
5. **Settings › Display › Screen calibration**: measure the bar on the screen with a ruler, so that symbols and text are drawn at their true size.

## Charts

Everything for the chart is in ☰ › {icon:chart} **Chart**.

- **Chart › Layers** (it opens there): what's on the chart, in one list. Tick or untick a layer. **⚙** opens its settings; **Get…** means its data isn't on this computer yet.
- **Chart › Get data**: every download and import.
  - **NZ charts (LINZ)**: download the GeoPackage zips from the LINZ Data Service (free account) and put them, still zipped, in the charts folder. Settings › Diagnostics › **Where to install data files** opens it.
  - **World coastline**: **Download** (about 150 MB, once).
  - **High-resolution depths** (LINZ, 1 m, where surveyed): zoom in to the area, then **Get for chart view**.
  - **NIWA bathymetry** (250 m, the whole NZ region): download the zip from NIWA, then **Import…**.
  - **Official ENCs** (S-57) go in the `enc` folder; encrypted S-63 charts need the plugin: Chart › **Encrypted charts (S-63)**.
- **Base / Standard / All** in the top bar: how much the chart shows. **Standard** is the one to come back to.

TweedPlot never goes on the internet without asking: every download starts from a button, and charts and publications open from this computer.

## Soundings

Your own depth soundings build up into a seabed, as on Olex or TimeZero.

- **Sndg rec** on the toolbar (Fishing use), or **D** in any use. It shows switched on and counts while it records. Click again to stop. To have the button in every use, tick Settings › Display › **Record soundings button in every use**.
- **Chart › Get data › Own soundings**: **Add my tracks** (the depths logged along your tracks), **Import PBG / XYZ…** (TimeZero files), colours, depth range, contours.
- **Show them**: Chart › Layers › **Own soundings**, or **Sndgs** on the toolbar (Fishing use).
- They're reduced to chart datum with the LINZ tides, and stay on this computer.

## Weather (GRIB files)

1. Choose {icon:view-env} **Environment** in the top bar, then **Get data** › **Download GRIBs**: choose the **model**, the **area** (draw it, use the chart view, or take the area round the route), the forecast length and the time step, then **Download**. Away from the internet, **Saildocs email request** writes the request email for you.
2. Load the file. You can load several to compare them.
3. **Explore**: the **Chart time** slider and its buttons step through the forecast (also **[** and **]**).
4. **Weather layers and filters**: the shading (wind, gusts, rain, waves, sea temperature…) and overlays such as barbs, isobars and arrows. **Hide weather** hides the layers without unloading the files.
5. Right-click the chart › **Meteogram here** for the forecast at one place. **Readout** on the toolbar shows the values at the cursor.
6. In **Planning**, **Weather on route** shows the forecast along the route or routing. Press on the graphs and drag: the chart time and the boat's place on the route follow.

**Tides and weather stations** are layers too (Chart › Layers › Tides and observations). Download the LINZ tide tables in ☰ › Weather and tides › Tides once a year.

## Marks and routes

- **A mark**: right-click the chart › **New library mark here**, or Library › Marks › **+ Add mark**. Marks are kept in the ☰ › {icon:library} **Library**, with routes, tracks, trips, the catch log, saved routings and barriers.
- **Find one**: the **Find** box in each Library tab. **Filters** narrows the list (group, type, dates, trip…); filters in use always show, with **✕** to clear them.
- **A route**: ☰ › {icon:course} **Route › Plan**: **Set start**, then **Add marks** and click the chart (or choose library marks). Choose how each mark is passed, name the route and **Save**.
- **Sail it**: **Route › Navigate** shows where it will start, *Start at …*: the next mark from where the boat is, so a route left part way picks up again where you are now. **◀ ▶** choose another mark. Then **Start navigating**; while navigating, **◀ ▶** change the next mark. The data panel shows the bearing, distance and cross-track error to it. A route being navigated can't be changed: stop navigating, change it, then start again. TweedPlot never starts navigating by itself: at start-up it asks whether to carry on.
- **Go to here** (right-click): one point to steer to instead of the route. The data panel, highway, laylines and alarms work to it until **Cancel go to**.

## Weather routing

1. Choose the boat's **polar** in Settings › Vessel › Performance (Weather routing shows which one it uses).
2. Load a GRIB and make a route (start and marks).
3. ☰ › {icon:routing} **Weather routing › Run › Compute**. The fastest track is drawn on the chart with its isochrones; **Save** keeps it.

## AIS and alarms

- ☰ › {icon:fleet} **Targets and fleets › AIS**: AIS from your receiver arrives through Signal K or NMEA; **online AIS** (aisstream.io or Open Waters, both free) fills in the ships round you. **T**, or **Targets** on the toolbar, opens the target list.
- ☰ › {icon:alarms} **Alarms**: shallow water, the look-ahead zone (safety contour, land and dangers ahead), off track, arrival at the next mark, air draft, AIS collision risk, closed fishing areas. An alarm shows in the top bar and sounds until you acknowledge it (**ACK** in the alert list). One that has been acknowledged stays listed while its cause lasts.
- **MOB** in the top bar marks the position at once, and the data panel steers you back to it.
- ☰ › {icon:search} **Search** (or **X**) lays out a search pattern (expanding square, sector, parallel sweep, creeping line, trackline, or across a lost gear line) and steers it, moved on with the drift. After a MOB, **Search from MOB** in the data panel starts one from the MOB position.

## Anchoring

1. Right-click › **Drop anchor here** (or **K**, or the anchor button in the top bar if you've turned it on). The anchor goes at the bow, with its swing circle.
2. During the pull test, **drag the anchor** to where it lies: the readout says how far it is from the bow. Or type "30 m at 012°T from the bow" on its card.
3. On the card: the **swing radius** (or the scope and **Radius = scope**), the bottom, how it held, notes. The **anchor alarm** sounds if the bow leaves the circle; choose its sound in Alarms › Sound.
4. **Weigh anchor** (on the card, right-click, or the anchor button pressed twice) ends the watch. The anchor stays in Library › Marks › **Anchorages** for next time: click it › **Anchor here again**.

## Useful keys

| Key | Does |
| --- | --- |
| F1 | Manual |
| ? | Every key |
| F2  F3  F4  F6 | Navigation, Planning, Instruments, Environment view |
| W  R  G  L  C  I  A  X  S | Open a drawer: Weather and tides, Route, Weather routing, Library, Chart, Data panel and instruments, Alarms, Search, Settings |
| O | Show or hide the data panel |
| B  /  F | Centre on the boat / follow it |
| Space | Live or paused |
| M  /  V | Ruler / EBL and VRM |
| Q | Readout (the weather at the cursor) |
| T | Target list |
| N | Colours: day, dusk, night |
| U | North up |
| E | Event mark at the boat |
| D | Record soundings on or off |
| K | Drop anchor (twice when anchored: weigh it) |
| Ctrl+M | Man overboard |
| Shift+A | Acknowledge the alarms (stop the sound) |

TweedPlot is an aid to navigation. It doesn't replace official charts, a proper lookout or good seamanship.
