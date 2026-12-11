//! Build a demo library from the JSON tools/demo-library/generate.py writes:
//!
//!     cargo run -p library --example demo_library -- demo.json "NZ fishing demo.gpkg"
//!
//! Folders, marks, routes, tracks, trips, the fishing log and barriers go in through the
//! library's own calls, so the file is just as the app would make it.

use std::collections::HashMap;

use library::tracks::{Track, TrackPoint};
use library::{Barrier, Event, Group, Library, Mark, Route, Trip};
use serde::Deserialize;

#[derive(Deserialize)]
struct Folder {
    key: String,
    name: String,
    parent: Option<String>,
    #[serde(default)]
    colour: String,
}

#[derive(Deserialize)]
struct DemoMark {
    folder: String,
    #[serde(flatten)]
    mark: Mark,
}

#[derive(Deserialize)]
struct DemoTrack {
    name: String,
    notes: String,
    source: String,
    colour: String,
    depth_ref: String,
    /// [t, lat, lon, sog, cog, depth, temp]
    points: Vec<(i64, f64, f64, Option<f64>, Option<f64>, Option<f64>, Option<f64>)>,
}

#[derive(Deserialize)]
struct Demo {
    folders: Vec<Folder>,
    marks: Vec<DemoMark>,
    routes: Vec<Route>,
    tracks: Vec<DemoTrack>,
    trips: Vec<Trip>,
    events: Vec<Event>,
    barriers: Vec<Barrier>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let (json, out) = match args.as_slice() {
        [_, j, o] => (j.clone(), o.clone()),
        _ => return Err("usage: demo_library <demo.json> <out.gpkg>".into()),
    };
    if std::path::Path::new(&out).exists() {
        return Err(format!("{out} is there already: move it away first").into());
    }
    let demo: Demo = serde_json::from_str(&std::fs::read_to_string(&json)?)?;
    let lib = Library::open_file(&out)?;

    let mut ids: HashMap<String, i64> = HashMap::new();
    ids.insert("INBOX".into(), lib.inbox_id()?);
    for f in &demo.folders {
        let parent = f.parent.as_ref().map(|p| ids[p]);
        let g = lib.save_group(Group { name: f.name.clone(), parent, colour: f.colour.clone(), shown: true, ..Default::default() })?;
        ids.insert(f.key.clone(), g.id);
    }
    let n = demo.marks.len();
    for (i, dm) in demo.marks.into_iter().enumerate() {
        let mut m = dm.mark;
        m.group_id = Some(*ids.get(&dm.folder).ok_or_else(|| format!("no folder {}", dm.folder))?);
        lib.save_mark(m)?;
        if i % 1000 == 999 {
            eprintln!("marks {} / {n}", i + 1);
        }
    }
    for r in demo.routes {
        lib.save_route(r)?;
    }
    for t in demo.tracks {
        let pts = t.points.into_iter().map(|(t, lat, lon, sog, cog, depth, temp)| TrackPoint { t: Some(t), lat, lon, sog, cog, depth, temp }).collect();
        lib.save_track(Track {
            name: t.name,
            notes: t.notes,
            source: t.source,
            colour: t.colour,
            depth_ref: t.depth_ref,
            segments: vec![pts],
            ..Default::default()
        })?;
    }
    for t in demo.trips {
        lib.save_trip(t)?;
    }
    for e in demo.events {
        lib.save_event(e)?;
    }
    for b in demo.barriers {
        lib.save_barrier(b)?;
    }
    eprintln!(
        "{}: {} marks, {} folders, {} routes, {} tracks, {} trips, {} events, {} barriers",
        out,
        lib.marks()?.len(),
        lib.groups()?.len(),
        lib.routes()?.len(),
        lib.tracks()?.len(),
        lib.trips()?.len(),
        lib.events()?.len(),
        lib.barriers()?.len()
    );
    Ok(())
}
