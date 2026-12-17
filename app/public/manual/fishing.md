# Fishing tools

How to use TweedPlot's sea and weather tools to decide where to fish. The **Reference** tab describes each control; this tab is about what the pictures mean and how to put them together. Everything here also helps anyone cruising who wants to know where the warm water, the current and the rough patches are.

> **What these tools are, and are not.** They show the *sea around you* at the scale of kilometres, from satellites and an ocean model. They do not find fish. Fish, bait and birds are found by combining this picture with local knowledge, the sounder and your own eyes. Treat everything as a guide to *where to look first*.

## The short version

1. In **Weather and tides › Download GRIBs** fetch, for your area: **MUR sea temperature**, **Chlorophyll-a**, and **HYCOM** with **Surface currents**, **Sea surface height** and **Temperature and salinity at a depth** ticked. Add a wind GRIB (ECMWF or GFS) for the day's weather. These sea temperature, chlorophyll and below-the-surface sources come with a TweedsMarine data subscription (Settings › Account; there's a free 3-day trial); HYCOM's sea surface temperature is free.
2. Switch to the **Environment** view (**F6**, or its icon in the top bar). The panel on the left shows the **Weather layers and filters**.
3. In the panel choose the **Fishing** preset (sea temperature shaded, current arrows, contours and temperature breaks on). Drag the filter's three pointers to bracket the water you want, with the target in the middle.
4. Click through the other layers (chlorophyll, sea surface height, temperature at depth) and look for places where several of them agree.
5. Mark the candidate spots, go, and let the **Sounder history** and the **Sea at cursor** readings tell you what the water is actually doing.

## Getting the data

| You want to see | Download this | How old it is | Notes |
| --- | --- | --- | --- |
| Surface temperature, fine detail | **MUR sea temperature** | A day or two old, 1 km | The best picture of fronts and eddies. Fill gaps in cloud by itself |
| Surface temperature, today | **Himawari-9 sea temperature** (not available at present; use **ACSPO** meanwhile) | A few hours old, 2 km, hourly | Only where the sky is clear. Fetch 12–24 hours to fill cloud gaps. Reads the skin of the sea, so afternoon sun in calm weather warms it a degree or more |
| Plankton, green water | **Chlorophyll-a** | About three days old, 9 km | Daily, gap-filled. Slow to change |
| Plankton, fine detail | **Copernicus ocean colour 300 m** with **Chlorophyll-a** | About two days old, 300 m | Newest clear reading over the days you ask for; blank under cloud. Coastal water only: about 200 km (110 NM) out from the coast |
| Clear and dirty water, plumes | **Copernicus ocean colour 300 m** with **Water clarity** and **True colour** | About two days old, 300 m | The same satellites, the same days: one picture from each spot's newest clear pass. Coastal water only, as above |
| Front lines from the currents, through cloud | **Copernicus ocean model** with **Front lines** (subscription) | Model: today and up to ten days ahead, daily, about 4 km | Worked out from the currents of the days before (5 days, or 3 or 10: see below), with the three days before the analysis too, so you can see which lines have held. Turn on **Front lines (from the currents)** in the overlays to draw them over the sea temperature |
| Eddies, outlined and tracked | **Copernicus ocean model** with **Eddy outlines and tracks** (subscription) | Model: the last ten days, today and up to ten days ahead, daily | Turn on **Eddies (outlines and tracks)** in the overlays |
| Unusually warm or cold water, heatwaves | **Marine heatwaves and sea temperature anomaly** (free) | A day or two old, 5 km | Against the long-term average for the day of the year |
| Temperature on the bottom (trawl) | **Copernicus ocean model** with **Seabed temperature** | Model: now to ten days ahead, 9 km, daily | The water temperature at the sea floor |
| Food for baitfish | **Copernicus biology model** with **Zooplankton** | Model: now to ten days ahead, 28 km, daily | One step up the food chain from the chlorophyll |
| Temperature and salinity below the surface | **HYCOM** with **Temperature and salinity at a depth**, and the **Depth** you want (10–500 m) | Model: now to eight days ahead, 9 km | One depth at a time: download again for another depth |
| Currents | **HYCOM** with **Surface currents**, or **ECMWF IFS 0.1°** with **Surface currents** | Model, with a forecast | Non-tidal. Add the tidal stream from the chart's tidal diamonds (Reference › Tides) |
| Eddies and big currents | **HYCOM** with **Sea surface height** | Model, with a forecast | The tide is not in it |
| Wind and waves | **ECMWF IFS 0.1°** or **GFS**, with waves | Forecast | For safety, comfort and drift |

HYCOM's server is slow, especially for many time steps: a day's data can take a minute or two. Ask for a short forecast, every 3 or 6 hours, to keep it quick. Nothing is downloaded until you press Download, and the size estimate is shown first.

**Several sources of the same thing are fine.** Load MUR and Himawari together and **Weather layers and filters** offers both, with a drop-down to pick which file feeds each layer.

## The weather layers and filters

The **Environment** view (**F6**) shows the weather, with the **Weather layers and filters** in the panel on the left; the weather and ocean overlays are off in the Navigation view. **Hide weather** and **Show weather** switch all weather layers off and on without unloading the files. In the panel:

- The **time slider** moves everything together. Today's analyses are shown for a few days after their date, so your slider's "now" works for all of them.
- The **colour bar with its three pointers** is your *filter*. For whatever layer is shaded, drag the outer pointers to the lowest and highest values you want and nothing outside them is coloured. Drag the middle pointer to your **target**: it gets its own bold contour. Set a **band** (the two upper pointers) round the temperatures you are after: the warm colours, pale yellow to deep red, run across the band, and water outside it is grey, so the water you want stands out. The colours change in steps at the contour interval, so each half or quarter degree is one flat zone with its temperature written along its edge (**Colours** under the source line offers smooth shading, a thermal palette for wide ranges, or the older rainbow). The track refits around the selected range when you release a pointer; push an outer pointer to an edge to make room to widen it. **Fit** restores the full grid range at chart time; it then follows the range as chart time changes. Manually set limits stay fixed. Click a pointer's number to type a value. Each layer keeps its own filter.
- **Readout** in the toolbar (**Q**) lists the values in the loaded files at the cursor, in a small panel over the chart: sea temperature, temperature at depth, salinity, chlorophyll, sea surface height, current speed and set, with the wind, waves and pressure. You choose the rows, and they stay put, so it does not jump about as you move.
- **Showing** picks **Weather**, **Ocean** or **Seabed**, and the chips under it the layer that is shaded; **Overlays** adds wind barbs, wave direction, current arrows, isobars, temperature breaks and contours.
- **Presets** keep a set of choices: *Fishing* (sea temperature, current arrows, contours, temperature breaks), *Passage* and *Anchorage*. **Save…** keeps your own.

## Reading each layer

### Sea temperature and temperature breaks

Many fish and the bait they eat gather where water masses meet. A **temperature break** is a line where the temperature changes quickly over a short distance: warm blue water against cooler green water, a warm eddy against its surroundings, an upwelling against the water around it. Breaks that are sharp, long and persistent from day to day are worth more than short faint ones.

- Turn on **Contours**. Contour lines bunched together are a break; lines far apart are a gentle slope. TweedPlot chooses a spacing that suits the range you filter to.
- Keep **Depth contours** on: the 200 m line (about the shelf break) is drawn heaviest. A break that lies along the shelf edge or over a canyon is worth a look.
- Turn on **Temperature breaks** in Overlays to draw the breaks as cyan lines on a dark edge, wider where the change is sharper. TweedPlot finds the line where the temperature changes fastest across the break and follows it, so you see one line along each front rather than a smudge. **Sensitivity** under it: *Normal* marks changes of 0.2 °C in 10 km that reach 0.4 °C in 10 km somewhere along the line; *Strong breaks only* doubles both; *Sensitive* halves them (more lines, some of them noise). This works on a sea temperature file, MUR, ACSPO or Himawari.
- **Relief** (under Colours) shades the water as if its temperature were ground lit from the north-west, so eddies and breaks show within each colour band. 50 % to begin with; 0 turns it off.
- Other sea layers have colours of their own: greens for chlorophyll (a colour change on the chart is a *colour break*, often where bait gathers), blue and red about zero for sea surface height (warm-core eddies stand high, in red), blues deepening for the mixed layer and thermocline depth. **Colours** offers each layer's own palette or the rainbow, and each layer remembers its choice.
- **Spread colours over the water in view** places the colours so each covers about the same share of the water you are looking at. When most of the water is within a fraction of a degree, this brings out the detail; the colours then shift as you move the chart, so go by the labels on the lines for the actual temperature.
- Narrow the filter around the temperature you are looking for (a few degrees wide, with the target in the middle) so the colours spread out and the break stands out. A wide filter makes everything look similar.
- A break that *moves* is as interesting as one that sits still. Step the slider through the days: breaks pushed against a coast or against an eddy often hold fish longer.
- Compare MUR and Himawari. If they agree, trust the pattern. If Himawari is warmer in the afternoon on a calm day, that is the sun on the skin, not the water.
- **Which product to trust where you fish:** Weather and tides › Advanced display and verification › **Sea temp v boat…** scores every sea temperature product (MUR, ACSPO, Geo-Polar, HYCOM, Copernicus) against the water temperature your boat logged along its tracks. See Reference › Sea temp v boat.

### Cold water at depth

Warm surface water usually lies on colder water, with a layer between where the temperature falls quickly: the **thermocline**. Where it is shallow, cold water is close to the surface; where it is deep, warm water goes a long way down.

- Download **Temperature and salinity at a depth** at the depth that matters to you (say 50 m for the thermocline's top, 100 m to see how deep the warm water goes) and choose **Sea temperature at depth** in Show.
- Compare the shallow and deeper pictures. Cold deep water directly under a cool patch on the surface is **upwelling**: the cold water, with its nutrients, is rising here.
- Patches where the deep water is warm under warm surface water often mark a **warm eddy** (see Sea surface height).
- The **Temp at depth** and **Salinity at depth** readings, under the cursor, show the depth the file was downloaded for.

The model sees broad features. It will not find a sharp thermocline a few metres thick, which is why the on-board water temperature reading and the sounder matter.

### Chlorophyll

Chlorophyll is the green of the plankton, the base of the food chain. It is shown on a log scale, so each step along the bar is a multiple (0.05 to 5 mg/m³ covers most of it).

- Higher values in blue water, away from rivers, often mean plankton blooms, upwelling or the edge of an eddy. Near river mouths and shallow estuaries high values are often sediment and runoff, so look at the salinity as well.
- For detail, use **Copernicus ocean colour 300 m** with three to five days: each spot shows its newest clear reading, and the cursor read-out says which day it was seen ("seen yesterday", "seen 11 Dec, 3 d ago"). Older readings are where the water has been, not where it is.
- The 300 m maps only reach about 200 km (110 NM) out from the coast: Copernicus makes them for coastal water only (outside European seas). Further offshore use **Copernicus chlorophyll** (4 km, gap-free) or **Chlorophyll-a** (VIIRS, 9 km).
- Inside 50 m the reading is hidden (grey) to begin with: the seabed and river water make it read high there. **Hide inside 50 m** in Overlays turns this off.
- The value is about three days old, and plankton change slowly, so it shows *where the productive water has been*. Fish and bait often sit at the edge of it, where it meets clearer water.
- The most interesting places are where **a colour break in chlorophyll lines up with a temperature break**. That is a water-mass boundary.

### Water clarity and true colour

Tick **Water clarity** and **True colour** in **Copernicus ocean colour 300 m** (with or without the chlorophyll) and the same satellites' reflectance comes down with it.

- **Clarity** is the depth daylight reaches before it fades to about a third (1/Kd490, from NASA's KD2 method), in metres: under a metre in a muddy plume, 5–15 m in green coastal water, 30–60 m in clear blue ocean. Brown is murky, deep blue is clear. The **clean-water line**, where green or brown water meets blue, is where game fish often work: bait holds on the dirty side, predators patrol the edge. Like the chlorophyll it is hidden inside 50 m to begin with.
- **True colour** is the sea's own colour, as the satellite saw it with the sky and the glare taken out: deep blue offshore, teal to green where plankton bloom, pale khaki in silt and river water. No numbers, no filter: read it as you would a photo. **Brightness** under it lightens or darkens the picture to suit the scene. It shows plumes, blooms and current edges that no single number does, and in the shallows the seabed (sand banks show pale).
- Both come from one pass in each spot (the newest clear one), and the cursor read-out gives the clarity and the day it was seen.

### Front lines from the currents

Tick **Front lines** in the **Copernicus ocean model** (subscription). TweedPlot follows the surface water back through the model's currents (five days unless you choose otherwise) from every point of a grid twice as fine as the model's. Where water that is side by side now came from far apart, the currents have been drawing it together along a line: a front. Plankton, bait and the fish feeding on them collect along these lines, the same lines that show as colour and temperature breaks on a clear day. Because they come from the currents, they show under cloud too, and as a forecast for the days ahead.

- Turn on **Front lines (from the currents)** in the overlays: dark purple lines on a white edge, drawn over whatever is shaded (sea temperature, chlorophyll), in three widths that match the read-out: thin and a little faint where the line is **weak**, medium where it is **moderate**, thick where it is **strong**. One line can change width along its length. A key under the overlays shows the three. **Sensitivity** sets how strong a line must be to be drawn at all (one setting with the temperature breaks).
- Or shade **Front lines (currents)** itself: pale where the water is barely drawn together, dark red on the lines. The number is how fast neighbouring water was pulled together, per day: about 0.1 a weak line, 0.3 and more a strong one.
- Where a front line lies along a temperature break or a chlorophyll edge, it is a real front. A line on its own under cloud is where to look first when the sky clears.
- **Water followed back** (in Get data, under the parameters, once **Front lines** is ticked): **5 days** suits most water. Choose **3 days** in fast water such as the East Auckland Current or along the shelf break, where a longer run smears the lines; choose **10 days** for slow open ocean, where a short run misses the weaker lines. The numbers are lower with a longer run, so compare lines, not values, between files made with different settings.
- Front lines and temperature breaks are left out where the charts show land: the model's currents only know the coast to about 9 km, so their lines would otherwise run into harbours and over narrow land.
- The read-out gives the strength in words as well as the number: **weak** (from 0.08 a day), **moderate** (from 0.15) or **strong** (0.3 and more). These are a first guide; the sizes of the numbers depend on the setting above and on the model's currents.
- **Lines that held.** Under **Sensitivity**, **Mark lines held for** (2 to 7 days, 4 at first, or Off) marks the front lines (magenta, keeping their width for strength) and temperature breaks (black) that have been in the same place, give or take about 6 km, on each day up to the chart time. Only front lines of moderate strength and up (and temperature breaks at Normal and up) count, whatever the Sensitivity, so a busy sea doesn't turn magenta. A line that holds gives the food chain time to build up along it, so these are the first places to look. The file must have the earlier days: front lines from the Copernicus ocean model come with the three days before the analysis; for temperature breaks, download several days of a satellite sea temperature (MUR, ACSPO). If the earlier days aren't in the file, the overlays say so.
- Lines wrap round eddies and stretch out into filaments between them. Near the edges of the area they thin out (the water came from outside it), so download a little wider than you need.
- It is worked out from a model's currents (about 9 km), so it shows the eddies and filaments the model has. Small features under 10–20 km, and the tidal streams, are not in it.

### Warmer or colder than normal, and marine heatwaves

Tick **Marine heatwaves and sea temperature anomaly** in Get data (free). NOAA Coral Reef Watch compares each day's sea temperature with the long-term average for that day of the year.

- **Sea temperature anomaly** is the difference, in °C: blue where the sea is colder than usual, red where it is warmer, white where it is about normal.
- **Marine heatwave** shades only the water in a heatwave, one colour per category: **moderate** (yellow), **strong** (orange), **severe** (red), **extreme** (dark red), **beyond extreme** (near black). A heatwave here means the water has been well above its usual warmest for at least five days (Hobday et al.).
- Read them as a guide to this season, not as a place to fish: in a warm year fish that usually stop further north can turn up further south, and cold-water species move deeper or away. The temperature itself (MUR, ACSPO) is still what you fish to.

### Seabed temperature

Tick **Seabed temperature** in the **Copernicus ocean model**. It is the model's water temperature at the sea floor, a daily mean: what fish living on the bottom feel, which the sea temperature at the surface doesn't tell you. On the shelf in summer the bottom water can be several degrees colder than the surface. It is a model, so treat it as a guide to where the colder and warmer bottom water lies, not to the tenth of a degree.

### Sea surface height and eddies

Sea surface height (SSH) is how high the sea surface stands above its long-term average, in metres, with the tide left out. It is blue where the sea is low and red where it is high.

- A **red, rounded patch** is a high in the sea surface: a **warm-core eddy**. In the Southern Hemisphere it turns anticlockwise. It pushes warm water deeper, and its edge is a good place to look.
- A **blue, rounded patch** is a low: a **cold-core eddy**, which pulls cold, nutrient-rich water up. Its rim and the water around it are often more productive.
- **Currents run along the contours of the surface height.** In the Southern Hemisphere the higher water is on the *left* of the flow looking downstream; in the Northern Hemisphere it is on the right. A steep change in SSH between blue and red is a strong current.
- Eddies drift slowly, so a pattern in SSH can be trusted for days ahead. Overlay SSH with sea temperature (switch between them in **Weather layers and filters**, or use the cursor readout) to see whether the eddy has a warm or cold core.
- Values are small. A change of 0.3 m across an eddy is strong. The model's resolution is about 9 km, so it cannot show small eddies.

**Eddy outlines and tracks.** Tick **Eddy outlines and tracks** in the **Copernicus ocean model** (subscription) and turn on **Eddies (outlines and tracks)** in the overlays. TweedPlot finds each eddy in the day's sea surface height (a closed hill or hollow once the large-scale slope is taken out, at least 2 cm high and about 25 km across) and draws its outline: **red for a warm core**, **blue for a cold core**. Each eddy keeps its number from day to day, so a dashed line shows the path its centre has taken over the last ten days, and the label at its centre says how long it has been seen ("Warm core, 6 days"; "6+ days" if it was already there on the first day of the file). Step the chart time on to see where the model expects it to go. An eddy that has held together for weeks is a dependable feature to plan a trip round; a new one may not last.

### Currents

Turn on **Current direction** for blue arrows that point the way the water flows, longer where it flows faster, or **Current flow (animated)** for particles drifting with it, and shade **Current** for the speed.

- A current running across the temperature break holds bait to the edge; a current running along it moves the whole edge. The arrows and contours show which.
- The set and rate at the cursor appear in **At the cursor** as, for example, *0.8 kn toward 135°*.
- **Wind against current** makes steep, short seas. The panel warns when the wind is 15 knots or more and within 45° of the current's set against a current of 1 knot or more.
- The currents are the ocean's, not the tide's. Close inshore, add the tidal streams from the chart (Reference › Tides) and the tide times.
- Fish for drift: a current of 1 knot moves a drifting boat 24 NM in a day. The arrows tell you where to start the drift and where you will end up.

### Salinity

Fresher water is lighter and floats on saltier. Its edge is a **salinity front**.

- River plumes show as low salinity along the coast, often with high chlorophyll and a clear colour change. Fish hold on the edge.
- Open-ocean water in the region is salty and nearly uniform. A fall of 0.3 to 0.5 PSU is a significant change.
- At depth, differences in salinity show where different water masses lie on top of one another.

### Wind and waves

- Choose **Wind speed** and the **wind barbs** for the day's weather. **Wave height** and the **wave direction** arrows show the sea state, and the period shows how steep it will be. A short period with a big height is steep and uncomfortable.
- Use the slider to check the *whole day*, including the trip home, not just the morning.
- The **gusts** layer and the **Anchorage** preset show the exposed and sheltered places.

## A day on the water

**The evening before**

1. Download fresh data: MUR and chlorophyll are daily, HYCOM and wind and waves come with a forecast. The **Loaded GRIBs** line under Chart time shows the run, and turns amber when the run is old or has no data at the chart time.
2. Choose the **Fishing** preset. Slide through tomorrow's hours. Is the break moving? Will the current change?
3. Note two or three candidate areas where the sea temperature break, a chlorophyll edge or an eddy rim line up. Put each in a route as a mark (right-click the chart › **Add mark to route here**) and name it for the reason.
4. Check the wind and waves for the whole day.
5. Plan a **route** through your candidates, with the way home. The Route planning tab has a worked fishing-trip example.

**On the way**

1. Add the **Sea at cursor** panel (Instruments) so the temperature, salinity and current at the cursor are always in view.
2. Add the **Sounder history** panel to watch the bottom, ledges and any change as you cross a break.
3. When the boat reports its water temperature, it is logged along your track. In **Library › Tracks** set **Colour by** to **Sea temperature** to see where you crossed a break, and compare with the chart's picture.

**At the spot**

- Compare the satellite temperature (MUR) with the boat's water temperature. The difference, usually a degree or less, is your *calibration* for the day; it lets you read the rest of the chart in the boat's own numbers.
- Work the edge: run along the break, not across it, and cross it to find the best side.
- Press **Event** to put a mark at the boat's position, stamped with the time, when something works. At the end of the season your marks are your own fishing atlas.

**Afterwards**

- Save the trip in the library. Your own soundings (Chart › Get data › Own soundings) build a seabed picture of your fishing grounds, coloured by depth, that you can show or hide with **Sndgs** on the toolbar (or Chart › Layers › Own soundings).
- Come back and compare the chart's picture with where the fish were. This is how you learn what each layer means for *your* fishery.

## Worked examples

### 1. Finding a temperature break to troll along

Load MUR and a wind GRIB. In the Environment view, choose the **Fishing** preset. The shading is sea temperature; contours are on. Find a place where the contours bunch up: say 17 °C on one side and 19 °C on the other. Narrow the filter to 16–20 °C with the target at 18, so the break appears as a sharp colour change, and turn on **Temperature breaks**. Slide the time forward a day or two to see if it holds. A break that is long, sharp and stays in place across the current is a good first choice. Add a mark at each end of it.

### 2. Following an eddy

Download HYCOM with **Sea surface height**, **Surface currents** and **Temperature and salinity at a depth** (100 m). Choose **Sea surface height**: a rounded red patch is a warm eddy. Turn on **Current direction** to see the flow round it. Change to **Sea temperature at depth** at 100 m: if the deep water under the eddy is warmer than its surroundings, it has a warm core. Switch to MUR for the edge detail at the surface and look for a break where the eddy meets the cooler water. The rim, where the current is strongest, is where to start.

### 3. Cold water coming up

Along a coast with an offshore wind, look at MUR: a patch or a band of cooler water close to the shore, often with higher chlorophyll, suggests upwelling. Confirm with **Sea temperature at depth** at 50 m: is it cool water directly under the surface patch? Then see the chlorophyll over the next days: the green follows the cold water a few days later. Both the cold water and the green water's edges are worth a look.

## How far to trust it

- **Age**: MUR is a day or two old, chlorophyll about three days, HYCOM's analysis is the latest day and the rest is forecast. Himawari is the freshest. The panel's top line says how old each run is.
- **Cloud**: satellites see only through clear sky. MUR fills gaps with a smoothed estimate, so a sharp feature under cloud for days is partly a guess. Himawari leaves gaps; fetch several hours so earlier clear pixels fill in.
- **Skin and depth**: satellites measure the top millimetre. Wind and sun change it. The boat's own water temperature sensor is the truth where you are.
- **Resolution**: HYCOM and chlorophyll resolve features of about 9 km, MUR about 1 km. A feature smaller than the grid will not be there. Do not read the numbers more precisely than they are made.
- **Models are models**: HYCOM is a forecast. It is good at the big picture and the days ahead, and can be wrong about where an eddy's edge lies by tens of kilometres.
- **Safety first**: look at the wind, the waves and the weather for the whole trip. A good break that is 40 NM offshore into a rising southerly is not a good plan. Not for navigation: keep a lookout and use official charts.
