# Route planning

A good passage plan answers three questions before you leave: where is it safe to go, when should you go, and what will you do if things change. This tutorial works through them for any boat, then shows three worked examples in TweedPlot.

## Four stages of every plan

Professional mariners plan every passage in four stages, and the same habit serves a two-hour fishing trip as well as an ocean race. The plan is never finished: what you see on the water feeds back into it.

![passage planning · 4 stages and the loop back](fig/stages.svg)

- **Appraisal**: gather everything that bears on the trip before drawing a single line.
- **Planning**: turn it into a route with safety margins, a timetable and a plan B.
- **Execution**: decide to go (or not), brief the crew, and sail the plan.
- **Monitoring**: check position, weather and progress against the plan, and re-plan when they drift apart.

The effort scales with the trip. For a familiar run on a settled day, appraisal may be a five-minute look at the forecast and tides. For a new coast, a bar crossing or an overnight passage, it deserves an evening.

## Appraisal: what to gather

Gather before you draw. Most passage-planning mistakes are not navigation errors but something nobody looked up: a bar that breaks on the ebb, a reserve you may not anchor in, a forecast nobody read past day one.

- [ ] **Charts** for the whole trip, at a scale that shows the hazards near your route and your bolt holes. In TweedPlot, zoom along the route and check the detailed chart is there; note where it isn't.
- [ ] **Cruising guide or pilot book** for harbour entrances, anchorages, local winds and hazards the chart doesn't explain.
- [ ] **Notices to Mariners and local bylaws**: new or moved marks, works, speed limits, marine reserves, no-anchoring areas, race or event closures.
- [ ] **Tides**: heights for depth over shoals and bars, times for passes and harbour entrances.
- [ ] **Weather**: the official marine forecast and warnings, plus the models in TweedPlot for detail. Look at the whole period of the trip, including the return.
- [ ] **Boat**: speed you can really hold (not the brochure), fuel or water range, condition of engine, rig and safety gear, limits of comfort and safety in wind and sea.
- [ ] **Crew**: experience, fitness, seasickness, how long they can keep watch, who can take over if the skipper can't.
- [ ] **Rules**: COLREGs, local rules, the race's sailing instructions (marks, rounding sides, exclusion zones, time limits).
- [ ] **Communications and shore contact**: VHF channels, a trip report or someone ashore who knows your plan and when to raise the alarm.

Write down what you learn that changes the plan: "bar impassable on the ebb with any swell", "no anchoring between the two cardinals". In TweedPlot these become barriers, barrier marks, points of interest with notes, or rounding sides.

## Hazards and safety margins

A route is only as safe as the margin between it and the nearest danger. Decide the margins first, then draw the route outside them.

**Safety depth: how much water you need**

Start from the deepest point of the boat and add allowances for everything that makes the water shallower or the boat deeper than you think:

| Allowance | Typical value | Why |
| --- | --- | --- |
| Draft | Your boat's (laden) | Fuel, water, gear and crew add depth |
| Squat and heel | 0.1–0.3 m | Hulls sit lower at speed; keels draw differently heeled |
| Swell and waves | Half the wave height or more | The boat drops into each trough |
| Chart and survey error | 0.5–1 m, more in old surveys | Depths in remote areas may date from lead-line surveys |
| Tide | Use the tide at your time, or assume chart datum (the lowest tide) for a plan that works at any time |  |

Set the result as TweedPlot's **safety contour** and **safety depth** (the IHO recommends the same value for both). Where the chart has no contour at that depth, the next deeper one is drawn bold. The routing will not go shallower, and the chart shades the water inside the safety contour darker so it stands out. With four depth shades, the **shallow contour** (usually the draft) and the **deep contour** (often twice the draft) split the water further. **Chart › Safety › Work out from the draft** does the sum for you from the draft, squat, under-keel clearance and any tide you count on.

![Chart › Safety at French Pass: four depth shades with contours at 2, 5 and 10 m, a safety depth of 5 m, the shallow water pattern and contour labels, and the note that with a 2 m draft the 5 m safety contour leaves 3.0 m under the keel at chart datum](img/33-chart-safety.jpg)

**Clearing distances**

- **Headlands and reefs**: allow more off a lee shore (wind or swell towards the land) than a weather shore; half a mile in fair weather, a mile or more with onshore wind or swell, more at night.
- **Isolated dangers**: give rocks, wrecks and obstructions room for position error and set. Turn on Route round dangers, and add barrier marks with a radius for any you want to keep extra clear of.
- **Marine farms and fishing gear**: lines and floats extend beyond what the chart shows. Route round marine farms keeps out of charted ones; draw zones for others.
- **Traffic**: cross shipping lanes at right angles and keep out of ferry routes and harbour fairways where you can; a barrier line stops the routing running along them.

**Bars and harbour entrances**

A river or harbour bar can break with little warning when swell meets an ebbing tide. Plan bar crossings near high water slack, check the local advice (harbourmaster, Coastguard), and have a plan if it is breaking when you get there. Mark the bar as a point of interest with its rules in the notes.

**Turning margins into TweedPlot settings**

| Margin | Set it as |
| --- | --- |
| Least depth | Safety depth and safety contour (Chart › Safety) |
| Keep off a rock or reef by a set distance | A barrier mark with a radius, or a mark on the course left to port or starboard with a clearance |
| An area you won't enter | A barrier zone |
| A line you won't cross (a fairway, a reserve boundary) | A barrier line |
| A mark you must round on one side | Leave to port / Leave to starboard with a clearance (right-click the mark on the chart, or use its row in the route's mark list) |
| A spot you must reach precisely | As close as possible |

## Tides and currents

**Height**

Charted depths are measured from chart datum, close to the lowest tide. The depth you actually have is the charted depth plus the height of tide at that moment. Over a shoal or a bar this decides whether you can cross at all, and when. Click a tide station in TweedPlot for the day's curve; when planning, the marker shows the tide at the weather slider time, so you can scrub to your arrival time and read the height. The *rule of twelfths* gives a feel for it: in the six hours from low to high water the tide rises about 1/12, 2/12, 3/12, 3/12, 2/12 and 1/12 of its range in successive hours, so the middle hours change fastest.

Weather moves the tide too: low pressure and onshore wind raise the sea level, high pressure and offshore wind lower it, by a few decimetres either way.

**Streams**

Tidal streams run hardest through narrow passes, round headlands and across harbour entrances, often turning before or after high and low water at the nearest port. A two-knot stream is a quarter of a small yacht's speed: with you it takes hours off a passage, against you it can stop a boat in a pass. Plan to carry fair tide through the critical places, and time passes and entrances for slack water when the stream is strong.

**Wind against tide**

When wind and stream oppose each other, waves grow steeper and closer together, sometimes dangerously so off headlands and on bars. A fresh breeze that is comfortable with the tide can be unpleasant against it. When you scrub the forecast, check the wind direction at the times the stream turns at your critical points.

**In TweedPlot**

- Tide heights and curves: tide stations (Weather and tides › Tides).
- Ocean currents: GRIBs with currents (for example from an ocean model) can be used in routing with **Use GRIB currents**.
- Tidal streams show only where the charts have tidal diamonds (Weather and tides › Tides › Tidal streams), and routing doesn't use them: plan stream-critical passages from the diamonds, the tide tables and the cruising guide, and give them extra time.

## Building the route

**Where the route is edited**

The route is planned in **Route › Plan**. In the Planning view it sits in the panel on the left of the chart, so the chart stays clear and the data panel on the right is unchanged; in the other views it is in the Route drawer (☰ › Route). Opening the Route drawer in the Planning view, or choosing **Edit the route** when you right-click the route, takes you to it.

- **Set start** then click the chart (or a library mark), or **From boat** to start from the boat's position, leaving now.
- **Add marks**, then click the chart in order; click a library mark to reuse it. **Undo** takes off the last one.
- The mark list shows each leg's course and distance, and how each mark is reached (see Rounding choices below). The arrows change the order; ✕ takes a mark off the route (it stays in the library).
- **Departure** and **Planning speed** set the timetable (see Timing, fuel and weather windows).
- **Save** keeps the route and its marks in the library.

The route you are navigating can't be changed: press **Stop navigating**, change it, then **Start navigating** again. While it is navigated the editing buttons are greyed out and a note says why.

![Planning a trip from Nelson to The Anchorage in Torrent Bay: Weather routing › Run with Start time set to Route's departure (Sunday 12:00), and Route › Plan in the panel on the left with the departure, the planning speed, the start off Nelson and The Anchorage. The mussel farms on the way are barrier zones](img/35-route-plan.jpg)

**Good waypoints**

- **In safe water**, never on a hazard, a mark or a headland: put them where you would be happy to arrive in poor visibility.
- **Off headlands by your clearing distance**, so each leg passes outside the danger rather than through it.
- **Where something changes**: a course alteration, the start of a fairway, a point where you'll decide to continue or turn back.
- **Named and saved** in the library, so they are reused, not re-invented: "Pepin Island 1 NM N" says more than "WP 7".
- **Checked leg by leg**: zoom along each leg at a detailed scale and look for anything the leg crosses. The ruler shows bearing and distance; TweedPlot's list shows each leg's length.

**Fastest route or chosen route?**

For a power boat or a cruise the route you draw is usually the route you take: shortest safe track, perhaps adjusted for comfort. For a sailing boat the waypoints are the *places you must go*, and the best track between them depends on the wind; that is what routing is for (see the Weather routing tutorial). Even then, draw the route first: it states the constraints (marks, sides, clearances) the routing must respect.

**Quick sketch with the ruler**

Press **Ruler**, click along the passage, double-click to finish, then right-click › **Save ruler as route**. The points become library marks and the route opens in Route › Plan, ready to name, adjust and save.

![A ruler through French Pass towards Admiralty Bay (4.57 NM) with each leg's course and distance, beside the demo route being navigated, and the right-click menu with Save ruler as route, Show ruler as great circle, Delete ruler and Delete all rulers at the foot](img/34-ruler-route.jpg)

**Rounding choices**

Each mark is reached one of four ways: **Pass through** (anywhere within its radius), **Leave to port**, **Leave to starboard** (with the radius as the clearance), or **As close as possible**. Set it on the mark's row in the mark list, where the box beside it takes the radius in NM (empty uses the routing's arrival radius), or right-click the mark on the chart and pick under **How to reach**. On the chart a red ring means leave to port, green to starboard and black as close as possible.

| Mark | Usual choice |
| --- | --- |
| Race mark | Leave to port or starboard as the instructions say, clearance a few boat lengths (0.02–0.05 NM) |
| Headland or reef you must keep off | Leave on the side away from danger, clearance = your clearing distance |
| Offshore turning point | Pass through, with a radius of 1–5 NM so the route isn't forced through one point |
| Fishing spot, mooring, fuel berth | As close as possible |
| Harbour entrance | Pass through with a small radius, then pilot by eye |

**Getting it on the plotter**

Library › Routes: tick the route and press **GPX** to export it; import it on most plotters and phone apps. With Signal K, the next-mark data (BTW, DTW, XTE, TTG) shows on TweedPlot's own instruments.

## Timing, fuel and weather windows

**Speed you can hold**

Plan with the speed you average, not the speed you touch. A yacht averages perhaps 70–80 % of its polar over a day; a trailer boat that planes at 25 kn in flat water may manage 12 kn into a short chop. Time = distance ÷ speed, then add time for the harbour, the bar, the slow first and last miles.

**Departure and planning speed**

In Route › Plan, **Departure** is **Now** or **Set a time**, and **Planning speed** is the speed you expect to average. **From boat** always departs now. **Weather on route** uses them to show the wind, gusts and sea you will meet on each leg at the time you get there, and weather routing starts at the route's departure unless you choose another start time in Weather routing › Run › **Start time**. Once a route is being navigated, Weather on route uses the boat's real speed over ground instead.

**Daylight**

Arrive in daylight anywhere unfamiliar, with a bar, or with fishing gear and farms about. Work backwards from sunset to the latest safe departure.

**Fuel and range (power boats)**

The common guide is the *rule of thirds*: a third of the fuel to get there, a third to get back, a third in reserve for headwinds, a detour or a tow. Fuel per mile rises steeply when the boat comes off the plane or punches into a sea, so a rough return can use far more than the run out. Check the return leg's forecast, not just the outbound.

**Weather windows**

A window is a period when wind and sea stay inside your limits for the whole trip, return included, with margin either side for delay. To find one in TweedPlot:

1. Download a GRIB for the area (wind, gusts and waves; a wave GRIB as well if the wind GRIB has none).
2. In the Planning view, use the chart time slider with **Readout** on (**Q**), which shows the forecast at the cursor: scrub through the trip at the places that matter (the exposed headland, the bar, the fishing spot).
3. Right-click › **Meteogram here** at the most exposed point: when does the wind ease, when does it build again, do the models agree? Add the plots you need with **Plots ▾** (waves are on by default; rain or air temperature if they matter) and drag along the graph to read the values.
4. Load a second model, or a newer run, and compare. If they disagree about the timing of a front, your window is the time both agree is safe.
5. For a sailing boat, run routings at several start times and compare them (Weather routing › Routings › Compare table).

Every routing you compute is listed in Weather routing › **Routings**: tick it to show it on the chart, ✕ to discard it. While a routing is shown the route's dashed legs are hidden. Right-click a routing's line or boat on the chart to find it on the list, hide it or discard it.

**Your limits**

Write them down before you look at the forecast, so the forecast doesn't talk you into a trip: maximum wind and gust, maximum wave height, and the direction that matters (onshore at the bar, against the tide in the pass). Then use the same numbers as routing limits.

## Contingencies, execution and monitoring

**Plan B before you need it**

- **Bolt holes**: harbours or anchorages along the route you can reach in the worst expected wind. Save them as points of interest (shelter, good anchorage) so they show on the chart.
- **Decision points**: places where you decide to carry on or turn back, with the condition written down ("at the point, if the sea is over 1.5 m, turn back"). Make them route marks or points of interest.
- **Abort criteria**: weather worse than forecast, a crew member unwell, gear failure, falling behind the timetable by more than you allowed.

**Execution**

On the day, look again: the latest forecast, a fresh GRIB, the actual conditions. Make the go or no-go decision against the limits you wrote down. Brief the crew: route, timetable, hazards, bolt holes, who does what. Tell someone ashore (or log a trip report) and when to raise the alarm.

**Monitoring**

- In live mode TweedPlot shows the boat, its track and the route; the Route instruments give the next mark's bearing and distance, cross-track error, time to go and ETA.
- Compare progress against the plan at each mark: ahead or behind the timetable? Is the weather what was forecast?
- Record the track (Library › Tracks › Record): afterwards it shows how the plan and reality differed, the best way to plan the next trip better.
- When conditions or progress drift from the plan, re-plan: while a route is being navigated, Weather routing › Run › **Compute** routes from the boat's position, now, through the marks still ahead (the routing's name says *from boat*); the route itself stays as it is. To go to a bolt hole instead, press **Stop navigating**, change the route, and **Start navigating** again.

## Worked example: a cruise across Tasman Bay

*A yacht leaves Nelson for a night at anchor on the Abel Tasman coast.*

1. **Appraise.** Load the forecast (Weather and tides › Download GRIBs, GFS or ECMWF, Tasman Bay, 3 days). The cruising guide notes which bays shelter from which winds; the chart shows the Boulder Bank, the harbour entrance and the shoals off the river mouths.
2. **Set margins.** Chart › Safety: safety depth = draft 1.9 m + 1 m = 3 m; safety contour 5 m. In Weather routing › Limits and barriers, turn on Route round dangers and Route round marine farms (there are farms in the bay).
3. **Sketch the route.** Ruler from the harbour entrance across the bay to the anchorage, double-click, right-click › Save ruler as route. In Route › Plan name it "Nelson to Torrent Bay", then right-click the anchorage mark on the chart › **As close as possible**.
4. **Mark the bolt holes.** Add points of interest for one or two sheltered bays you could reach if the wind turns onshore, with notes on which winds they suit.
5. **Choose the day and time.** Close the drawers, scrub the chart time slider and watch the forecast in the **Readout** (**Q**) with the cursor at mid-bay: you want 8–18 kn from a reaching angle, not a building sea breeze on the nose for the last hours. A meteogram at the anchorage shows whether the night will stay settled.
6. **Route it.** Settings › Vessel › Performance (polar): your polar, with Polar efficiency 85 %. Set **Departure** in Route › Plan to the time you mean to leave, then Weather routing › Run › Compute (its start time is the route's departure). Then With each GRIB if you have two models: if both give a similar route and ETA, the plan is robust.
7. **Check the anchorage.** Click the tide station nearest the anchorage for the evening's low water; the depth where you plan to anchor must still be enough at low tide.
8. **Go, and monitor.** Record the track; in live mode watch XTE and TTG. If the breeze builds onshore, the bolt holes are on the chart.

![Nelson to Torrent Bay: the routing from off Nelson to The Anchorage (As close as possible), round the mussel farms, and Weather on route beside the chart (Plots beside) with the wind, gusts and waves the boat meets on the way, inspected at Sunday 15:00: 15.9 NM along, 7.2 kn gusting 12 at 116° to the wind, 0.5 m of sea](img/05-tasman-cruise.jpg)

## Worked example: a fishing trip in a trailer boat

*A 6 m trailer boat runs from the ramp to a favourite spot 15 NM offshore, fishes for four hours, and comes home.*

1. **Save the spot.** Right-click it on the chart › New library mark here (or Library › Marks › **Add mark** and type the position), type **Fishing spot**, group "Fishing", and notes (depth, best tide, what bites there), then **Add mark**.
2. **Set your limits first.** For this boat: no more than 15 kn of wind and 1.2 m of sea for a comfortable, safe run; less if the wind is against the tide off the point.
3. **Check the window.** Download GFS with GFS-Wave (or ECMWF with ECMWF wave) for the area. Close the drawers. At the spot, right-click › Meteogram here: the window is the stretch when wind stays under 15 kn, from launch until you are back on the trailer, with an hour's margin. Scrub the time slider to see if the sea at the exposed point on the way out is worse than at the spot.
4. **Plan fuel.** Distance out 15 NM, back 15 NM, plus moving around on the spot. At the boat's cruising speed and fuel burn, does the rule of thirds hold with the tank you have? If the return is into the wind, allow more.
5. **Route it (optional).** With a power polar (see the last section) as the boat's polar and the wind and wave limits set, Compute gives the shortest track round land, dangers and farms, and an ETA. Set the spot to As close as possible.
6. **Tide.** Click the nearest tide station: plan to fish the tide the spot likes, and to cross any bar on the way home near high water.
7. **Tell someone.** Log a trip report or tell someone ashore your plan and return time.
8. **On the water.** In live mode the instruments show distance and time to the spot; the wind arrows on the boat show how the breeze is changing. If it freshens beyond your limit, head home early: the return is usually the rough leg.

![A meteogram at a spot off Separation Point with two ECMWF IFS runs, 29 Nov 12Z (blue) and 3 Dec 18Z (red): wind speed with gusts dashed and arrows for where the wind goes, then the waves. The newer run is shorter and agrees with the older one at about 20–25 kn into Sunday; the older run has a spell under 10 kn earlier on, and that kind of spell is the window to look for](img/06-fishing-meteogram.jpg)

## Worked example: a coastal race

*A yacht prepares for a coastal overnight race of about 120 NM, such as the Coastal Classic from Auckland to Russell.*

1. **Read the sailing instructions** and turn every constraint into TweedPlot: the start line ends as marks (type Start line end), each course mark with its rounding side, any exclusion zones as barrier zones (with the instruction number in the name), and islands or reefs you must leave on one side as marks on the course.
2. **Margins.** Safety depth for your draft; Route round dangers on. Give headlands you will round a clearance that reflects the night and the likely sea.
3. **Weather.** From about five days out, download each new GFS and ECMWF run. Load several and use the agreement displays and Verify runs to see where the models disagree and which has been doing better lately.
4. **Polar and efficiency.** In Settings › Vessel › Performance (polar): your polar at 90–95 % for a well-sailed race boat; tack and gybe times for your crew.
5. **Route it many ways.** With each GRIB at the planned start; then several runs as each new forecast arrives. Watch the compare table: is the route the same (go and sail it) or does it flip between two sides of the course (the decision that matters)?
6. **Test the big decision.** Where the routings split, put a row of gates across the split with the gate sweep (Weather routing › Gates), with each GRIB. The gate that is nearly best under every model is the one to aim for.
7. **Night and safety.** Note the bolt holes, the times you'll pass the headlands, and the forecast at each.
8. **In the race.** Re-route from the boat at each new forecast: while you navigate the course, Weather routing › Run › **Compute** starts from the boat, now, through the marks still to round, and follow the fleet in Targets and fleets › YB race if the race is on YB tracking: Route on a rival shows what the router would have them do.

![A Coastal Classic course from Auckland to Russell: Little Barrier left to port with a 2 NM clearance ring, and two saved routings with ECMWF IFS for starts at 18:00 (blue) and 20:00 (green) on Saturday. At the chart time, Sunday 08:00, each boat's position is marked: both are past Cape Brett, the earlier start a few miles ahead, with the isochrones of the active routing](img/07-race.jpg)

## Making a power polar

Routing needs a boat speed for every wind angle and strength. For a power boat, a simple table does the job, and it can even capture how the boat slows into a head sea. Save it as a text file ending `.csv`, bring it in with Settings › Vessel › Performance › **Import polar…** (or save it straight into your polar folder: **Open folder** beside Import polar…), then choose it under **Polar** in the same section.

The first row lists wind speeds (kn); each following row starts with a true wind angle (0 = straight into the wind) followed by the boat's speed at each wind speed, separated by semicolons. An example for a trailer boat that cruises at 22 kn:

```csv
TWA\TWS;0;10;15;20;25;30
0;22;22;18;12;8;5
45;22;22;19;14;9;6
90;22;22;21;17;12;8
135;22;22;22;19;15;10
180;22;22;22;20;16;12
```

Read across a row: heading into the wind (0°) the boat holds 22 kn up to 10 kn of wind, then slows as the sea builds; downwind (180°) it holds speed much longer. Set **Polar efficiency** to 100 % and the tack and gybe costs to 0 in the same section.

**What it does and doesn't do**

- It finds the fastest track round land, shallow water, dangers, farms and barriers, choosing a calmer side of a headland if your table says the boat is faster there.
- With the wind and wave limits it stays out of weather you don't want, or tells you there's no way through.
- It doesn't know fuel, waves from a different direction to the wind, or comfort. Full power-boat routing (fuel use, sea-state slowdown from wave GRIBs, comfort limits) is planned.
