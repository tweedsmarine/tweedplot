#!/usr/bin/env python3
"""TweedPlot demo library: NZ fishing grounds worked from Nelson.

Writes demo.json (folders, marks, routes, tracks, trips, fishing log events, barriers), which
`cargo run -p library --example demo_library -- demo.json "NZ fishing demo.gpkg"` turns into a
library. Positions are kept off the land with global-land-mask (GEBCO, about 1 km); depths and
temperatures are made up to suit each ground, not measured. Demo data: not for navigation.

    pip install global-land-mask
    python generate.py [out.json]
"""
import json, math, random, sys, time, calendar, zlib
from global_land_mask import globe

random.seed(20261211)
NOW = calendar.timegm((2026, 12, 11, 0, 0, 0))
NM = 1 / 60.0  # degrees of latitude in a nautical mile


def ts(y, m, d, h=0, mi=0):
    """NZ local (UTC+13 in summer, +12 in winter) to Unix seconds: near enough for a demo."""
    off = 13 if m in (1, 2, 3, 10, 11, 12) else 12
    return calendar.timegm((y, m, d, h, mi, 0)) - off * 3600


def move(lat, lon, brg, nm):
    a = math.radians(brg)
    return lat + math.cos(a) * nm * NM, lon + math.sin(a) * nm * NM / math.cos(math.radians(lat))


def dist(a, b):
    dy = (b[0] - a[0]) * 60
    dx = (b[1] - a[1]) * 60 * math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot(dx, dy)


def bearing(a, b):
    dy = b[0] - a[0]
    dx = (b[1] - a[1]) * math.cos(math.radians((a[0] + b[0]) / 2))
    return (math.degrees(math.atan2(dx, dy)) + 360) % 360


def inside(p, poly):
    """Point (lat, lon) in polygon [(lat, lon)…]."""
    y, x = p
    n, c = len(poly), False
    for i in range(n):
        y1, x1 = poly[i]
        y2, x2 = poly[(i + 1) % n]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
            c = not c
    return c


def ddm(s):
    """'41 11.05' -> 41.184…"""
    d, m = s.split()
    return int(d) + float(m) / 60


# ---------- closed areas and barriers -------------------------------------------------------
BARRIERS = []


def barrier(name, kind, pts, active, notes):
    BARRIERS.append({"name": name, "kind": kind, "points": [[lon, lat] for lat, lon in pts], "active": active, "notes": notes})


HOROIRANGI = [(-ddm("41 11.05"), ddm("173 21.801")), (-ddm("41 10.297"), ddm("173 20.929")), (-ddm("41 8.493"), ddm("173 23.498")),
              (-ddm("41 9.179"), ddm("173 24.294")), (-ddm("41 9.335"), ddm("173 24.211"))]
TONGA = [(-ddm("40 51.06"), ddm("173 2.714")), (-ddm("40 50.579"), ddm("173 4.268")), (-ddm("40 54.902"), ddm("173 5.058")), (-ddm("40 54.896"), ddm("173 3.571"))]
HIKURANGI = [(-ddm("42 27.509"), ddm("173 33.405")), (-ddm("42 28.082"), ddm("173 33.960")), (-ddm("42 29.721"), ddm("173 43.631")),
             (-ddm("42 36.049"), ddm("173 45.819")), (-42.56, 173.50)]
LONG_ISLAND = [(-41.020, 174.262), (-41.018, 174.290), (-41.045, 174.300), (-41.048, 174.270)]
WESTHAVEN = [(-40.515, 172.530), (-40.515, 172.575), (-40.560, 172.585), (-40.560, 172.535)]
CPZ = [(-ddm("41 18.4072"), ddm("174 14.2894")), (-ddm("41 16.7072"), ddm("174 32.9797")), (-ddm("41 20.3973"), ddm("174 35.1097")), (-41.360, 174.270)]
NO_FISHING = [HOROIRANGI, TONGA, HIKURANGI, LONG_ISLAND, WESTHAVEN, CPZ]

barrier("Horoirangi Marine Reserve", "zone", HOROIRANGI, False,
        "No-take marine reserve north of Nelson (DOC boundary points A–E; the shore side is approximate). Transit allowed; no fishing or taking anything.")
barrier("Tonga Island Marine Reserve", "zone", TONGA, False,
        "No-take marine reserve, Abel Tasman coast, 1 NM off from Awaroa Head to Bark Bay (DOC points A–D; shore side approximate).")
barrier("Hikurangi Marine Reserve (Kaikōura)", "zone", HIKURANGI, False,
        "No-take marine reserve over the head of the Kaikōura Canyon (DOC points A–D; the southern shore point is approximate).")
barrier("Long Island – Kokomohua Marine Reserve", "zone", LONG_ISLAND, False, "No-take marine reserve, Queen Charlotte Sound. Boundary approximate (demo).")
barrier("Westhaven (Te Tai Tapu) Marine Reserve", "zone", WESTHAVEN, False, "No-take marine reserve at Whanganui Inlet. Boundary approximate (demo).")
barrier("Cook Strait Cable Protection Zone", "zone", CPZ, False,
        "No fishing or anchoring of any kind, any vessel: HVDC and fibre cables Fighting Bay – Oteranga Bay. Patrolled 24/7. "
        "Three corners from Transpower's CPZ map, the fourth approximate: check the chart. Transit allowed.")
barrier("Tasman Bay scallop closure", "zone", [(-41.20, 173.12), (-41.05, 173.05), (-40.90, 173.07), (-40.84, 173.22), (-41.00, 173.45), (-41.16, 173.33)], False,
        "Scallop fishery closed (SCA 7) since 2017. Applies to scallops only; trawling and other fishing go on. Outline approximate (demo).")
barrier("Golden Bay scallop closure", "zone", [(-40.79, 172.93), (-40.72, 172.78), (-40.62, 172.75), (-40.54, 172.82), (-40.53, 173.00), (-40.72, 173.02)], False,
        "Scallop fishery closed (SCA 7) since 2017. Applies to scallops only. Outline approximate (demo).")
def coast_band(anchors, width_nm):
    """A band along the coast: from each inland anchor (lat, lon, offshore bearing) out to the
    water's edge (global-land-mask), then width_nm further; returns the zone's points."""
    inner, outer = [], []
    for lat, lon, brg in anchors:
        p = (lat, lon)
        for _ in range(400):
            if not globe.is_land(*p):
                break
            p = move(p[0], p[1], brg, 0.1)
        inner.append(p)
        outer.append(move(p[0], p[1], brg, width_nm))
    return inner + outer[::-1]


barrier("Māui dolphin set-net ban (Taranaki, demo outline)", "zone",
        coast_band([(-39.05, 174.15, 330), (-39.15, 173.95, 300), (-39.28, 173.85, 270), (-39.42, 173.90, 225), (-39.58, 174.20, 210),
                    (-39.72, 174.50, 205), (-39.85, 174.85, 200)], 7), False,
        "Set nets banned out to 7 NM to protect Māui and Hector's dolphins (part of the real area). Outline approximate (demo).")
barrier("Farewell Spit – keep off the shoals", "zone", [(-40.47, 172.96), (-40.45, 173.12), (-40.52, 173.20), (-40.56, 173.08), (-40.55, 172.96)], True,
        "The spit runs out further than it looks, with breaking shoals off the end. Routings keep outside this.")
barrier("Boulder Bank", "line", [(-41.256, 173.272), (-41.228, 173.300), (-41.200, 173.330), (-41.175, 173.355)], True,
        "The natural bank enclosing Nelson Haven: in and out by The Cut only.")
barrier("French Pass – not with the tide against", "line", [(-40.921, 173.832), (-40.930, 173.842)], False,
        "Strong tidal streams (to 7 kn) through the pass. Switch on to keep routings outside D'Urville Island.")


def ok(lat, lon):
    return not globe.is_land(lat, lon) and not any(inside((lat, lon), z) for z in NO_FISHING)


# ---------- folders ---------------------------------------------------------------------------
FOLDERS = []  # {key, name, parent}


def folder(key, name, parent=None, colour=""):
    FOLDERS.append({"key": key, "name": name, "parent": parent, "colour": colour})
    return key


folder("grounds", "Fishing grounds")
folder("hangs", "Hangs & wrecks")
folder("nav", "Navigation")
folder("nav-wp", "Route waypoints", "nav")
folder("nav-port", "Ports, fuel & anchorages", "nav")
folder("nav-res", "Reserve & zone corners", "nav")

# ---------- grounds ---------------------------------------------------------------------------
# name, region, centre, radius NM, depth (shallow, deep), offshore bearing, months it's fished,
# symbols [(kind, colour, weight, namer)], count, hotspots
GOLD, GREEN, BLUE, ORANGE, RED, PURPLE = "#d4a017", "#16a085", "#1f6fb2", "#d35400", "#c0392b", "#8e44ad"
SEASON_ALL = list(range(1, 13))


def nm_depth(d):
    return f"{d:.0f} m"


GROUNDS = [
    dict(key="tb-trawl", region="Tasman Bay", name="Trawl (flatfish, gurnard)", c=(-41.02, 173.12), r=9, depth=(18, 45), off=20, months=SEASON_ALL, n=1500, hot=14,
         syms=[("sym-trawl", BLUE, 4, "Tow"), ("sym-fish-1", GREEN, 3, "Flats"), ("sym-fish-2", GREEN, 2, "Gurnard"), ("sym-skate", PURPLE, 1, "Rig"), ("sym-fish-3", GOLD, 1, "Good tow")]),
    dict(key="gb-snapper", region="Golden Bay", name="Snapper (longline)", c=(-40.68, 172.86), r=7, depth=(12, 32), off=10, months=[10, 11, 12, 1, 2, 3, 4], n=1100, hot=12,
         syms=[("sym-fish-2", GREEN, 4, "Snap"), ("sym-fish-3", GOLD, 2, "Snap ★★★"), ("sym-longline", BLUE, 2, "Set"), ("sym-reef", ORANGE, 1, "Foul patch")]),
    dict(key="sep-kingi", region="Golden Bay", name="Separation Point (kingfish, snapper)", c=(-40.765, 173.03), r=2.5, depth=(15, 45), off=40, months=[11, 12, 1, 2, 3], n=250, hot=5,
         syms=[("sym-fish", GREEN, 3, "Kingi"), ("sym-bait", ORANGE, 2, "Bait"), ("sym-rock", RED, 1, "Rock")]),
    dict(key="farewell", region="Golden Bay", name="Off Farewell Spit (tarakihi, gurnard)", c=(-40.40, 172.95), r=9, depth=(40, 95), off=0, months=SEASON_ALL, n=650, hot=9,
         syms=[("sym-trawl", BLUE, 3, "Tow"), ("sym-fish-2", GREEN, 3, "Tarakihi"), ("sym-fish-1", GREEN, 2, "Gurnard")]),
    dict(key="durville", region="Marlborough", name="D'Urville Island (blue cod)", c=(-40.80, 173.78), r=6, depth=(15, 70), off=270, months=SEASON_ALL, n=700, hot=14,
         syms=[("sym-rock", RED, 3, "Cod rock"), ("sym-reef", ORANGE, 2, "Reef"), ("sym-fish-2", GREEN, 3, "Blue cod"), ("sym-weed", GREEN, 1, "Kelp edge")]),
    dict(key="durville-cray", region="Marlborough", name="D'Urville Island (rock lobster pots)", c=(-40.86, 173.95), r=4, depth=(8, 40), off=90, months=[4, 5, 6, 7, 8, 9, 10, 11], n=350, hot=8,
         syms=[("sym-pot", ORANGE, 4, "Pots"), ("sym-crayfish", RED, 2, "Cray"), ("sym-float", ORANGE, 1, "Float")]),
    dict(key="stephens", region="Marlborough", name="Stephens Island & The Trio (blue cod, hāpuku)", c=(-40.66, 174.03), r=6, depth=(30, 150), off=20, months=SEASON_ALL, n=650, hot=12,
         syms=[("sym-pinnacle", RED, 3, "Pin"), ("sym-fish-3", GOLD, 2, "Hāpuku"), ("sym-fish-2", GREEN, 2, "Blue cod"), ("sym-ledge", ORANGE, 2, "Drop-off")]),
    dict(key="brothers", region="Cook Strait", name="The Brothers (hāpuku, bass)", c=(-41.10, 174.45), r=4, depth=(80, 260), off=90, months=SEASON_ALL, n=400, hot=8,
         syms=[("sym-pinnacle", RED, 3, "Bass pin"), ("sym-hook", BLUE, 2, "Drop"), ("sym-fish-3", GOLD, 2, "Hāpuku")]),
    dict(key="cs-hoki", region="Cook Strait", name="Cook Strait (hoki)", c=(-41.55, 174.66), r=8, depth=(250, 650), off=160, months=[6, 7, 8, 9], n=800, hot=10,
         syms=[("sym-hoki", BLUE, 4, "Hoki"), ("sym-trawl", BLUE, 3, "Tow"), ("sym-snag", RED, 1, "Hang")]),
    dict(key="campbell", region="Marlborough", name="Cape Campbell (tarakihi, ling)", c=(-41.78, 174.45), r=8, depth=(70, 260), off=110, months=SEASON_ALL, n=500, hot=8,
         syms=[("sym-ling", PURPLE, 3, "Ling"), ("sym-longline", BLUE, 2, "Set"), ("sym-fish-2", GREEN, 2, "Tarakihi")]),
    dict(key="kaikoura", region="Kaikōura", name="Kaikōura (hāpuku, ling, rock lobster)", c=(-42.26, 173.94), r=6, depth=(40, 400), off=120, months=SEASON_ALL, n=400, hot=8,
         syms=[("sym-ledge", ORANGE, 2, "Canyon edge"), ("sym-fish-3", GOLD, 2, "Hāpuku"), ("sym-ling", PURPLE, 2, "Ling"), ("sym-pot", ORANGE, 1, "Pots")]),
    dict(key="westport-hoki", region="West Coast", name="Off Westport (hoki)", c=(-41.72, 171.08), r=10, depth=(280, 650), off=270, months=[7, 8, 9], n=550, hot=8,
         syms=[("sym-hoki", BLUE, 4, "Hoki"), ("sym-trawl", BLUE, 2, "Tow"), ("sym-snag", RED, 1, "Hang")]),
    dict(key="hokitika", region="West Coast", name="Hokitika Canyon (hoki)", c=(-42.74, 170.62), r=11, depth=(300, 750), off=290, months=[6, 7, 8, 9], n=1200, hot=14,
         syms=[("sym-hoki", BLUE, 5, "Hoki"), ("sym-trawl", BLUE, 3, "Tow"), ("sym-snag", RED, 1, "Hang"), ("sym-fish-3", GOLD, 1, "Big mark")]),
    dict(key="bluefin", region="West Coast", name="Bluefin tuna (surface longline)", c=(-42.55, 170.15), r=14, depth=(500, 1200), off=290, months=[5, 6, 7], n=220, hot=6,
         syms=[("sym-tuna", BLUE, 3, "Bluefin"), ("sym-break", ORANGE, 2, "Temp break"), ("sym-float-flag", ORANGE, 1, "Radio buoy")]),
    dict(key="albacore", region="West Coast", name="Albacore (troll)", c=(-41.35, 170.55), r=22, depth=(800, 2500), off=270, months=[1, 2, 3, 4], n=380, hot=10,
         syms=[("sym-albacore", BLUE, 3, "Albies"), ("sym-break", ORANGE, 2, "Temp break"), ("sym-birds", PURPLE, 2, "Birds"), ("sym-bait", ORANGE, 1, "Bait ball")]),
    dict(key="challenger", region="Deepwater", name="Challenger Plateau (orange roughy)", c=(-39.85, 169.55), r=18, depth=(800, 1150), off=270, months=[6, 7, 8], n=500, hot=9,
         syms=[("sym-pinnacle", RED, 3, "Hill"), ("sym-trawl", BLUE, 3, "Tow"), ("sym-fish-3", ORANGE, 2, "Roughy"), ("sym-snag", RED, 1, "Hang")]),
    dict(key="chatham", region="Deepwater", name="Chatham Rise (hoki, orange roughy)", c=(-43.40, 177.40), r=25, depth=(380, 1000), off=180, months=[1, 2, 3, 4, 5, 10, 11, 12], n=450, hot=9,
         syms=[("sym-hoki", BLUE, 3, "Hoki"), ("sym-pinnacle", RED, 2, "Hill"), ("sym-trawl", BLUE, 2, "Tow")]),
    dict(key="taranaki", region="Taranaki Bight", name="Jack mackerel (midwater trawl)", c=(-39.72, 173.35), r=14, depth=(80, 160), off=250, months=[3, 4, 5, 6, 7, 8], n=350, hot=7,
         syms=[("sym-school", BLUE, 4, "Jacks"), ("sym-trawl", BLUE, 2, "Tow"), ("sym-bait", ORANGE, 1, "Sign")]),
]
REGIONS = {}
for g in GROUNDS:
    if g["region"] not in REGIONS:
        REGIONS[g["region"]] = folder("reg-" + g["region"], g["region"], "grounds")
    folder(g["key"], g["name"], REGIONS[g["region"]])


def depth_at(g, lat, lon):
    """Shallow at the ground's inshore side, deep at its offshore side, with a little roughness."""
    c, r = g["c"], g["r"]
    dy = (lat - c[0]) * 60
    dx = (lon - c[1]) * 60 * math.cos(math.radians(c[0]))
    a = math.radians(g["off"])
    t = (dx * math.sin(a) + dy * math.cos(a)) / r  # -1 … 1 along the offshore bearing
    t = max(0.0, min(1.0, (t + 1) / 2))
    lo, hi = g["depth"]
    d = lo + (hi - lo) * t
    return max(3.0, d * (1 + random.gauss(0, 0.05)))


def sst(lat, month):
    """Sea temperature, °C: warmer north and in late summer."""
    base = 15.5 - (abs(lat) - 40.5) * 0.9
    season = 2.8 * math.cos((month - 2.5) / 12 * 2 * math.pi)
    return round(base + season + random.gauss(0, 0.4), 1)


def random_time(months, y0=2014, y1=2026):
    while True:
        y = random.randint(y0, y1)
        m = random.choice(months)
        t = ts(y, m, random.randint(1, 28), random.randint(4, 19), random.randint(0, 59))
        if t < NOW - 6 * 86400:
            return t, m


MARKS = []
name_n = {}


def add_mark(folder_key, lat, lon, kind, colour, name, created=0, depth=None, temp=None, notes="", sog=None, mid=None):
    m = {"folder": folder_key, "name": name, "lat": round(lat, 6), "lon": round(lon, 6), "kind": kind, "colour": colour,
         "notes": notes, "created": int(created), "group": ""}
    if mid:
        m["id"] = mid
    if depth is not None:
        m["depth"] = round(depth, 1)
    if temp is not None:
        m["temp"] = temp
    if sog is not None:
        m["sog"] = sog
    MARKS.append(m)
    return m


NOTES = {
    "Tow": ["Clean bottom, tow NE–SW", "Good tow on the flood", "Shoot here, tow to the 40 m line", "Mud, soft — easy on the doors"],
    "Hoki": ["Marks thick on the sounder at dusk", "Fish up off the bottom 30 m", "Good night tow", "3 t in 2 h"],
    "Hang": ["Lost doors 2019", "Hard hang — keep clear", "Old anchor and chain", "Ripped belly here"],
    "Snap": ["Best on the change of tide", "Berley works here", "Big fish Nov"],
    "Cod rock": ["Drift onto it on the ebb", "Small cod only now", "Good keepers"],
    "Pin": ["Pin comes up to 60 m", "Current runs hard here", "Bass on the up-tide side"],
    "Hāpuku": ["2 × 20 kg", "Drop on the shoulder", "Fish here only on slack water"],
    "Hill": ["Top 820 m, flanks 1 050 m", "Tow down the north flank", "Fish on the hill top at night"],
}


def ground_marks(g):
    random.seed(zlib.crc32(g["key"].encode()))
    c, r = g["c"], g["r"]
    hots = []
    while len(hots) < g["hot"]:
        lat, lon = move(c[0], c[1], random.uniform(0, 360), r * math.sqrt(random.random()))
        if ok(lat, lon):
            hots.append((lat, lon, random.uniform(0.15, 0.6) * max(1.0, r / 8)))
    syms = g["syms"]
    weights = [s[2] for s in syms]
    made = 0
    tries = 0
    target = int(g["n"] * 0.86)
    while made < target and tries < target * 30:
        tries += 1
        h = random.choice(hots)
        kind, colour, _, word = random.choices(syms, weights)[0]
        if kind == "sym-trawl":
            # tows: a start and an end, along the depth contour
            brg = (g["off"] + 90 + random.choice((0, 180)) + random.gauss(0, 12)) % 360
            a = move(h[0], h[1], random.uniform(0, 360), abs(random.gauss(0, h[2])))
            length = random.uniform(2.5, 9) if g["depth"][1] > 200 else random.uniform(1.5, 4)
            b = move(a[0], a[1], brg, length)
            if not (ok(*a) and ok(*b) and ok(*move(a[0], a[1], brg, length / 2))):
                continue
            t, mo = random_time(g["months"])
            k = name_n.setdefault(g["key"], 0) + 1
            name_n[g["key"]] = k
            note = random.choice(NOTES["Tow"]) if random.random() < 0.3 else ""
            add_mark(g["key"], *a, kind, colour, f"{word} {k} start", t, depth_at(g, *a), sst(a[0], mo), note)
            add_mark(g["key"], *b, "sym-tri-up", colour, f"{word} {k} end", t + int(length / 3.5 * 3600), depth_at(g, *b), sst(b[0], mo))
            made += 2
            continue
        lat, lon = move(h[0], h[1], random.uniform(0, 360), abs(random.gauss(0, h[2])))
        if not ok(lat, lon):
            continue
        t, mo = random_time(g["months"])
        d = depth_at(g, lat, lon)
        style = random.random()
        if style < 0.35:
            name = f"{word} {d:.0f} m"
        elif style < 0.6:
            k = name_n.setdefault(g["key"] + word, 0) + 1
            name_n[g["key"] + word] = k
            name = f"{word} {k}"
        elif style < 0.8:
            name = f"{word} {time.strftime('%b %y', time.gmtime(t))}"
        else:
            k = name_n.setdefault("num", 0) + 1
            name_n["num"] = k
            name = f"{k:04d}"
        note = random.choice(NOTES[word]) if word in NOTES and random.random() < 0.25 else ""
        add_mark(g["key"], lat, lon, kind, colour, name, t, d, sst(lat, mo), note)
        made += 1


for g in GROUNDS:
    ground_marks(g)
random.seed(7)

# hangs and wrecks across the trawl grounds
HANG_NOTES = ["Lost doors", "Lost net 2017", "Old wreck — keep 2 cables off", "Hang, unknown", "Rock outcrop", "Cable? reported by another boat", "Anchor and chain", "Tore the belly out"]
for g in GROUNDS:
    if not any(s[0] == "sym-trawl" for s in g["syms"]):
        continue
    for _ in range(int(g["n"] / 30)):
        lat, lon = move(g["c"][0], g["c"][1], random.uniform(0, 360), g["r"] * math.sqrt(random.random()))
        if not ok(lat, lon):
            continue
        kind = random.choice(["sym-snag", "sym-snag", "sym-wreck", "sym-lost-gear"])
        t, _ = random_time(SEASON_ALL, 2008, 2026)
        add_mark("hangs", lat, lon, kind, RED, f"{'Wreck' if kind == 'sym-wreck' else 'Hang'} {g['region']} {random.randint(1, 99)}", t,
                 depth_at(g, lat, lon), None, random.choice(HANG_NOTES))

# ports, fuel and anchorages
PORTS = [
    ("Port Nelson (fuel, ice)", -41.262, 173.276, "fuel"), ("Nelson Haven – The Cut", -41.2575, 173.272, "info"),
    ("Mapua wharf", -41.255, 173.098, "mooring"), ("Port Motueka", -41.124, 173.018, "mooring"), ("Port Tarakohe (fuel)", -40.822, 172.896, "fuel"),
    ("Totaranui", -40.820, 173.010, "anchorage"), ("Anchorage Bay (Torrent Bay)", -40.940, 173.060, "anchorage"),
    ("Port Hardy (D'Urville)", -40.770, 173.900, "shelter"), ("Greville Harbour", -40.850, 173.800, "shelter"), ("Admiralty Bay", -40.950, 173.920, "anchorage"),
    ("French Pass wharf", -40.925, 173.838, "mooring"), ("Ship Cove", -41.095, 174.235, "anchorage"), ("Picton (fuel)", -41.285, 174.006, "fuel"),
    ("Wellington – Seaview (fuel)", -41.243, 174.905, "fuel"), ("Westport (fuel, ice, bar)", -41.736, 171.598, "fuel"),
    ("Greymouth (bar)", -42.445, 171.195, "info"), ("Kaikōura wharf", -42.418, 173.698, "mooring"),
]
for name, lat, lon, kind in PORTS:
    add_mark("nav-port", lat, lon, kind, "", name, NOW - 400 * 86400, notes="Demo position: check the chart.")

# reserve and zone corners, as a skipper marks them
for nm, zone in [("Horoirangi MR", HOROIRANGI), ("Tonga Is MR", TONGA), ("Hikurangi MR", HIKURANGI), ("CPZ", CPZ)]:
    for i, (lat, lon) in enumerate(zone):
        add_mark("nav-res", lat, lon, "sym-x", RED, f"{nm} {chr(65 + i)}", NOW - 800 * 86400, notes="Boundary corner (no fishing inside)")

# ---------- routes from Nelson ----------------------------------------------------------------
WP = {
    "NF": ("Nelson fairway", -41.235, 173.245), "TB1": ("Tasman Bay middle", -41.05, 173.15), "TBN": ("Tasman Bay north", -40.95, 173.08),
    "SEP": ("Separation Point off", -40.765, 173.03), "GB": ("Golden Bay grounds", -40.68, 172.85), "FS": ("Farewell Spit off", -40.40, 173.05),
    "CF": ("Cape Farewell off", -40.42, 172.62), "WC1": ("Kahurangi Point off", -40.78, 172.10), "WC2": ("Karamea off", -41.25, 171.85),
    "WC3": ("Cape Foulwind off", -41.75, 171.30), "WC4": ("Greymouth off", -42.40, 171.0), "HOK": ("Hokitika Canyon", -42.75, 170.65),
    "DU1": ("Croisilles off", -40.98, 173.55), "DUN": ("D'Urville Island north", -40.66, 173.88), "STE": ("Stephens Island off", -40.64, 174.03),
    "CJ": ("Cape Jackson off", -40.97, 174.36), "BRO": ("The Brothers", -41.09, 174.47), "CS": ("Cook Strait hoki grounds", -41.55, 174.65),
    "CC": ("Cape Campbell off", -41.73, 174.42), "KAI": ("Kaikōura grounds", -42.25, 173.95), "TAR": ("Taranaki Bight grounds", -39.70, 173.40),
    "CHAL": ("Challenger Plateau", -39.80, 169.60), "PAL": ("Cape Palliser off", -41.70, 175.30), "CR1": ("Chatham Rise approach", -42.50, 176.50),
    "CHAT": ("Chatham Rise grounds", -43.40, 177.40), "ALB": ("Albacore grounds", -41.35, 170.60), "BFT": ("Bluefin grounds", -42.55, 170.20),
    "WP2": ("Westport grounds", -41.72, 171.08),
}
WP_ID = {k: f"m-demo-wp-{k.lower()}" for k in WP}
for k, (name, lat, lon) in WP.items():
    add_mark("nav-wp", lat, lon, "waypoint", "", name, NOW - 900 * 86400, mid=WP_ID[k])

ROUTES = {
    "tb": ("Nelson – Tasman Bay trawl grounds", ["NF", "TB1", "TBN"], "Inshore trawl: flatfish, gurnard, tarakihi. 15 NM, under 2 h."),
    "gb": ("Nelson – Golden Bay (snapper)", ["NF", "TB1", "SEP", "GB"], "Round Separation Point into Golden Bay."),
    "ste": ("Nelson – Stephens Island (blue cod, hāpuku)", ["NF", "DU1", "DUN", "STE"], "Outside D'Urville Island, not through French Pass."),
    "cs": ("Nelson – Cook Strait (hoki)", ["NF", "DU1", "DUN", "STE", "CJ", "BRO", "CS"], "Hoki spawning season late June to mid September. Crosses the Cable Protection Zone: no fishing or anchoring in it."),
    "kai": ("Nelson – Kaikōura (hāpuku, ling)", ["NF", "DU1", "DUN", "STE", "CJ", "BRO", "CC", "KAI"], "Keep clear of the Hikurangi Marine Reserve over the canyon head."),
    "hok": ("Nelson – Hokitika Canyon (hoki)", ["NF", "TB1", "SEP", "FS", "CF", "WC1", "WC2", "WC3", "WC4", "HOK"], "Round Farewell Spit well off the shoals, then down the coast."),
    "wpt": ("Nelson – Westport grounds (hoki)", ["NF", "TB1", "SEP", "FS", "CF", "WC1", "WC2", "WP2"], ""),
    "chal": ("Nelson – Challenger Plateau (orange roughy)", ["NF", "TB1", "SEP", "FS", "CHAL"], "About 260 NM: a day and a half."),
    "tar": ("Nelson – Taranaki Bight (jack mackerel)", ["NF", "TB1", "SEP", "FS", "TAR"], ""),
    "chat": ("Nelson – Chatham Rise", ["NF", "DU1", "DUN", "STE", "CJ", "BRO", "CS", "PAL", "CR1", "CHAT"], "Through Cook Strait and out past Cape Palliser."),
    "alb": ("Nelson – West Coast albacore", ["NF", "TB1", "SEP", "FS", "CF", "ALB"], "Summer troll: look for the temperature breaks."),
    "bft": ("Nelson – Bluefin grounds", ["NF", "TB1", "SEP", "FS", "CF", "WC1", "WC2", "WC3", "WC4", "BFT"], "Winter surface longline."),
    "hok-home": ("Hokitika Canyon – Nelson", ["HOK", "WC4", "WC3", "WC2", "WC1", "CF", "FS", "SEP", "TB1", "NF"], "Home with the catch."),
    "cs-home": ("Cook Strait – Nelson", ["CS", "BRO", "CJ", "STE", "DUN", "DU1", "NF"], ""),
}


def leg_clear(a, b):
    n = max(2, int(dist(a, b) / 0.2))
    return all(not globe.is_land(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n) for i in range(n + 1))


for key, (name, wps, notes) in ROUTES.items():
    for x, y in zip(wps, wps[1:]):
        if not leg_clear(WP[x][1:], WP[y][1:]):
            raise SystemExit(f"route {key}: leg {x}–{y} crosses land")
ROUTE_OUT = [{"id": f"r-demo-{k}", "name": n, "notes": nt, "start_mark": WP_ID[w[0]], "marks": [{"mark": WP_ID[x], "rounding": "", "radius_nm": 0.0} for x in w[1:]]}
             for k, (n, w, nt) in ROUTES.items()]

# ---------- trips, tracks and the fishing log --------------------------------------------------
TRIPS, TRACKS, EVENTS = [], [], []
GBY = {g["key"]: g for g in GROUNDS}
CREW = ["R. Tane", "M. Wilson", "S. Patel", "J. McKay", "A. Ngata", "T. Brown", "L. Kerr", "H. Ruru"]
ev_n = [0]


def eid():
    ev_n[0] += 1
    return f"e-demo-{ev_n[0]:05d}"


def ev(kind, name, t, p, g, notes="", pair="", data=None, sog=None, cog=None):
    e = {"id": eid(), "kind": kind, "name": name, "at": int(t), "lat": round(p[0], 6), "lon": round(p[1], 6),
         "depth": round(depth_at(g, *p), 1) if g else None, "temp": sst(p[0], time.gmtime(t).tm_mon), "sog": sog, "cog": cog,
         "notes": notes, "pair": pair, "data": data or {}}
    EVENTS.append(e)
    return e


class Rec:
    """A track being made: a fix a minute."""

    def __init__(self, t0):
        self.t = t0
        self.pts = []
        self.at = None

    def fix(self, p, sog, cog, g=None):
        d = round(depth_at(g, *p), 1) if g and dist(p, g["c"]) < g["r"] * 1.3 else None
        self.pts.append([int(self.t), round(p[0], 6), round(p[1], 6), round(sog, 1), round(cog, 0), d, sst(p[0], time.gmtime(self.t).tm_mon)])

    def run(self, a, b, kn, g=None, wander=0.012):
        """From a to b at kn, a fix a minute, a little off the line (never on land)."""
        dd = dist(a, b)
        if dd < 0.01:
            return b
        mins = max(1, int(dd / kn * 60))
        brg = bearing(a, b)
        side = 0.0
        for i in range(1, mins + 1):
            f = i / mins
            side = side * 0.97 + random.gauss(0, wander)
            p = (a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f)
            q = move(p[0], p[1], brg + 90, side)
            if globe.is_land(*q):
                q, side = p, 0.0
            self.t += 60
            self.fix(q, kn + random.gauss(0, 0.3), (brg + random.gauss(0, 3)) % 360, g)
        self.at = b
        return b

    def steam(self, wps, kn=9.5, g=None):
        pts = [WP[w][1:] for w in wps]
        for a, b in zip(pts, pts[1:]):
            self.run(a, b, kn, g)

    def wait(self, p, mins, g=None):
        for _ in range(mins // 5):
            self.t += 300
            p = move(p[0], p[1], random.uniform(0, 360), 0.05)
            if not ok(*p):
                p = self.at or p
            self.fix(p, random.uniform(0.2, 1.2), random.uniform(0, 360), g)
        self.at = p
        return p


def via_of(a, b, g):
    """None when a–b is clear water; else a point to go by (the ground's centre, or another), or False."""
    if leg_clear(a, b):
        return None
    for v in [g["c"]] + [spot_raw(g) for _ in range(30)]:
        if leg_clear(a, v) and leg_clear(v, b):
            return v
    return False


def goto(rec, b, kn, g):
    a = rec.at or b
    v = via_of(a, b, g)
    if v:
        rec.run(a, v, kn, g)
        a = v
    return rec.run(a, b, kn, g)


def spot_raw(g):
    for _ in range(500):
        p = move(g["c"][0], g["c"][1], random.uniform(0, 360), g["r"] * 0.8 * math.sqrt(random.random()))
        if ok(*p):
            return p
    return g["c"]


def spot(g, rec=None):
    """A fishing spot on the ground that the boat can get to from where it is."""
    for _ in range(60):
        p = spot_raw(g)
        if rec is None or rec.at is None or via_of(rec.at, p, g) is not False:
            return p
    return g["c"]


def _unused(g):
    for _ in range(500):
        p = move(g["c"][0], g["c"][1], random.uniform(0, 360), g["r"] * 0.8 * math.sqrt(random.random()))
        if ok(*p):
            return p
    return g["c"]


def tow(rec, g, hours, kn, what_fn, gear="net"):
    """Shoot, tow along the contour, haul, catch."""
    for _ in range(40):
        a = spot(g, rec)
        brg = (g["off"] + 90 + random.choice((0, 180)) + random.gauss(0, 10)) % 360
        b = move(a[0], a[1], brg, hours * kn)
        if leg_clear(a, b) and all(ok(*move(a[0], a[1], brg, hours * kn * f)) for f in (0.25, 0.5, 0.75, 1.0)):
            break
    goto(rec, a, 9.0, g)
    shot = ev("net-shot" if gear == "net" else "line-set", "Net shot" if gear == "net" else "Line shot", rec.t, a, g, sog=kn, cog=round(brg))
    rec.run(a, b, kn, g, wander=0.004)
    haul = ev("net-haul" if gear == "net" else "line-haul", "Net haul started" if gear == "net" else "Line haul started", rec.t, b, g, pair=shot["id"], sog=1.0)
    rec.wait(b, 30 if gear == "net" else 90, g)
    whats = what_fn()
    for w in whats:
        ev("catch", "Catch", rec.t, b, g, notes=w, data={"haul": haul["id"], "n": 1, "what": w})
    ev("haul-end", "Haul finished", rec.t, b, g, data={"gear": gear, "catches": len(whats), "haul": haul["id"], "shot": shot["id"]})
    return shot, b


def pots(rec, g, n):
    for _ in range(n):
        a = spot(g, rec)
        goto(rec, a, 7, g)
        s = ev("pot-set", "Pots shot", rec.t, a, g, notes=f"{random.randint(8, 20)} pots")
        rec.wait(a, 20, g)
        yield s, a


def kg(lo, hi):
    return f"{random.randint(lo, hi)} kg"


FISHERIES = {
    "tb": ("Inshore trawl", "tb", "tb-trawl", 1, lambda: [f"Flatfish {kg(40, 220)}", f"Gurnard {kg(30, 180)}"] + ([f"Tarakihi {kg(10, 60)}"] if random.random() < 0.4 else []), 3.2, 2.5),
    "gb": ("Snapper longline", "gb", "gb-snapper", 1, lambda: [f"Snapper {random.randint(20, 140)} fish", f"Gurnard {kg(5, 40)}"], 6.0, 0.5),
    "cs": ("Hoki (deepwater trawl)", "cs", "cs-hoki", 3, lambda: [f"Hoki {random.uniform(1.2, 9.5):.1f} t"] + ([f"Hake {kg(80, 400)}"] if random.random() < 0.4 else []) + ([f"Ling {kg(50, 300)}"] if random.random() < 0.5 else []), 3.6, 3.0),
    "hok": ("Hoki (deepwater trawl)", "hok", "hokitika", 6, lambda: [f"Hoki {random.uniform(3, 18):.1f} t"] + ([f"Hake {kg(100, 900)}"] if random.random() < 0.5 else []), 3.8, 3.5),
    "chal": ("Orange roughy", "chal", "challenger", 7, lambda: [f"Orange roughy {random.uniform(0.5, 12):.1f} t"] + ([f"Oreo {kg(100, 800)}"] if random.random() < 0.4 else []), 3.0, 1.2),
    "tar": ("Jack mackerel (midwater)", "tar", "taranaki", 4, lambda: [f"Jack mackerel {random.uniform(5, 40):.0f} t"] + ([f"Barracouta {kg(200, 2000)}"] if random.random() < 0.4 else []), 4.0, 2.5),
    "kai": ("Bottom longline (hāpuku, ling)", "kai", "kaikoura", 3, lambda: [f"Hāpuku {random.randint(3, 25)} fish", f"Ling {kg(60, 400)}"] + ([f"Bluenose {kg(20, 150)}"] if random.random() < 0.4 else []), 6.0, 0.7),
    "ste": ("Bottom longline (hāpuku, ling)", "ste", "stephens", 2, lambda: [f"Hāpuku {random.randint(2, 14)} fish", f"Blue cod {kg(20, 120)}"], 6.0, 0.6),
    "cray": ("Rock lobster (pots)", "ste", "durville-cray", 2, None, 0, 0),
    "chat": ("Hoki (deepwater trawl)", "chat", "chatham", 8, lambda: [f"Hoki {random.uniform(1, 8):.1f} t", f"Ling {kg(100, 600)}"], 3.6, 3.0),
}
PLACE = {"tb": "Tasman Bay", "gb": "Golden Bay", "cs": "Cook Strait", "hok": "Hokitika Canyon", "chal": "Challenger Plateau", "tar": "Taranaki Bight",
         "kai": "Kaikōura", "ste": "Stephens Island", "cray": "D'Urville Island", "chat": "Chatham Rise"}
SCHEDULE = [  # (fishery, year, month, day)
    ("tb", 2024, 3, 4), ("gb", 2024, 1, 15), ("tar", 2024, 4, 20), ("cs", 2024, 7, 9), ("hok", 2024, 7, 27), ("hok", 2024, 8, 18),
    ("chal", 2024, 6, 10), ("cray", 2024, 5, 6), ("kai", 2024, 10, 2), ("tb", 2024, 11, 12), ("gb", 2024, 12, 3), ("chat", 2024, 11, 20),
    ("tb", 2025, 2, 10), ("gb", 2025, 2, 24), ("ste", 2025, 3, 18), ("tar", 2025, 5, 7), ("cray", 2025, 6, 2), ("chal", 2025, 6, 22),
    ("cs", 2025, 7, 14), ("hok", 2025, 8, 4), ("cs", 2025, 8, 25), ("kai", 2025, 10, 13), ("tb", 2025, 11, 3), ("gb", 2025, 12, 8),
    ("tb", 2026, 1, 19), ("ste", 2026, 2, 16), ("tar", 2026, 4, 13), ("cs", 2026, 7, 6), ("hok", 2026, 7, 28), ("chat", 2026, 10, 19),
    ("tb", 2026, 11, 23), ("gb", 2026, 12, 7),
]
for n, (fk, y, mo, d) in enumerate(SCHEDULE, 1):
    random.seed(1000 + n)
    title, rk, gk, days, what, tow_kn, tow_h = FISHERIES[fk]
    g = GBY[gk]
    start = ts(y, mo, d, 4, random.randint(0, 50))
    rec = Rec(start)
    out = ROUTES[rk][1]
    rec.at = WP[out[0]][1:]
    rec.fix(rec.at, 0, 0)
    rec.steam(out, 9.5 if days > 1 else 8.5)
    end_day = start + days * 86400 - 6 * 3600
    marks_here = []
    if fk == "cray":
        sets = []
        for s, a in pots(rec, g, 6):
            sets.append((s, a))
        rec.wait(rec.at, 600, g)
        for s, a in sets:
            goto(rec, a, 7, g)
            h = ev("pot-haul", "Pots haul started", rec.t, a, g, pair=s["id"])
            rec.wait(a, 25, g)
            w = f"Rock lobster {kg(15, 90)}"
            ev("catch", "Catch", rec.t, a, g, notes=w, data={"haul": h["id"], "n": 1, "what": w})
            ev("haul-end", "Haul finished", rec.t, a, g, data={"gear": "pot", "catches": 1, "haul": h["id"], "shot": s["id"]})
            if random.random() < 0.4:
                marks_here.append((a, "sym-crayfish", RED, "Good pot"))
    else:
        gear = "line" if tow_kn >= 6 else "net"
        while rec.t < end_day:
            shot, b = tow(rec, g, tow_h, tow_kn, what, gear)
            if random.random() < 0.3:
                marks_here.append((b, g["syms"][0][0], g["syms"][0][1], "Good shot"))
            if gear == "line":
                rec.wait(rec.at, 60, g)
            if days > 1 and time.gmtime(rec.t + 13 * 3600).tm_hour >= 22:
                rec.wait(rec.at, 240, g)  # a few hours' steaming slowly / dodging overnight
    # quick marks dropped during the trip (they belong to it by time)
    fk_folder = gk
    for p, kind, colour, word in marks_here[:20]:
        add_mark(fk_folder, *p, kind, colour, f"{word} {time.strftime('%d %b %y', time.gmtime(rec.t))}", rec.t - random.randint(600, 7200), depth_at(g, *p),
                 sst(p[0], mo), "Dropped at the cursor during the trip")
    home = list(reversed(ROUTES[rk][1]))
    goto(rec, WP[home[0]][1:], 9.5, g)  # back to the ground's waypoint, then home by the route
    rec.steam(home, 9.5)
    end = rec.t + 1800
    TRACKS.append({"name": f"{title} – {time.strftime('%d %b %Y', time.gmtime(start + 13 * 3600))}", "notes": f"{g['name']}. Demo track.",
                   "source": "log", "colour": "", "points": rec.pts, "depth_ref": "surface"})
    TRIPS.append({"name": f"{PLACE[fk]} {time.strftime('%b %Y', time.gmtime(start + 13 * 3600))}", "number": f"T{y % 100}-{n:02d}",
                  "fishery": title, "crew": ", ".join(random.sample(CREW, 3 if days > 2 else 2)),
                  "notes": "Demo trip." + (" Rough on the way home." if random.random() < 0.3 else ""), "started": start - 1800, "ended": end})

# a few marks in the Inbox, dropped in the last days
for i in range(6):
    g = GBY["tb-trawl"]
    p = spot(g)
    t = NOW - random.randint(1, 3) * 86400 - random.randint(0, 40000)
    add_mark("INBOX", *p, ["sym-tri-up-f", "sym-fish-2", "sym-snag", "sym-birds"][i % 4], "", f"Dropped {time.strftime('%d %b %H:%M', time.gmtime(t + 13 * 3600))}",
             t, depth_at(g, *p), sst(p[0], 12), f"Dropped at the cursor {time.strftime('%d %b %Y %H:%M', time.gmtime(t + 13 * 3600))}")

out = {"name": "NZ fishing demo", "folders": FOLDERS, "marks": MARKS, "routes": ROUTE_OUT, "tracks": TRACKS, "trips": TRIPS, "events": EVENTS, "barriers": BARRIERS}
path = sys.argv[1] if len(sys.argv) > 1 else "demo.json"
with open(path, "w") as f:
    json.dump(out, f)
print(f"{len(MARKS)} marks, {len(FOLDERS)} folders, {len(ROUTE_OUT)} routes, {len(TRACKS)} tracks ({sum(len(t['points']) for t in TRACKS)} fixes), "
      f"{len(TRIPS)} trips, {len(EVENTS)} events, {len(BARRIERS)} barriers -> {path}")
