# NZ fishing demo library

A made-up TweedPlot library for demonstrations and screenshots: a Nelson boat's marks, routes,
tracks, trips, fishing log and barriers around New Zealand fishing grounds.

**Demo data, not for navigation.** Grounds and fisheries are real in kind and roughly in place,
but every mark, depth, temperature, catch and track is invented. Marine reserve corners for
Horoirangi, Tonga Island and Hikurangi come from DOC's published points and three corners of the
Cook Strait Cable Protection Zone from Transpower's map; the rest of those outlines, and the
other zones, are approximate.

## What's in it

- About 9,800 marks in folders: Fishing grounds › region › ground (Tasman Bay trawl, Golden Bay
  snapper, Separation Point, off Farewell Spit, D'Urville Island blue cod and rock lobster,
  Stephens Island, The Brothers, Cook Strait hoki, Cape Campbell, Kaikōura, Westport and
  Hokitika Canyon hoki, West Coast bluefin and albacore, Challenger Plateau orange roughy,
  Chatham Rise, Taranaki Bight jack mackerel); Hangs & wrecks; Navigation (route waypoints,
  ports, reserve corners); six recent quick marks in the Inbox.
  Marks use the fishing symbols (hoki, trawl tow start and end, pinnacle, rock, pot, tuna…),
  carry depth and sea temperature, and are dated over 2008–2026 in each fishery's season.
- 14 routes from Nelson to the grounds (and two home), round Farewell Spit and outside
  D'Urville Island.
- 32 trips (2024–2026) with a track each (about 140,000 fixes: steaming the route, towing or
  setting on the ground, home again) and a fishing log of shots, hauls and catches.
- 12 barriers: the marine reserves, the Cook Strait Cable Protection Zone, the scallop closures
  and a Māui dolphin set-net area (all switched off: transit is allowed), plus Farewell Spit's
  shoals and the Boulder Bank (switched on for routings).

## Making it again

```
pip install global-land-mask
python tools/demo-library/generate.py tools/demo-library/demo.json
cargo run -p library --example demo_library --release -- tools/demo-library/demo.json "tools/demo-library/NZ fishing demo.gpkg"
```

`generate.py` keeps everything off the land with global-land-mask (GEBCO, about 1 km) and checks
every route leg; it is seeded, so it makes the same library each time.
