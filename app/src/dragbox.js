// Drag a box on the chart to choose an area: resolves to [west, south, east, north], or null
// when Esc is pressed (or another box is started). The chart doesn't pan while it waits.

let cancelOpen = null;

export function dragBox(map, { onStart } = {}) {
  cancelOpen?.();
  return new Promise((resolve) => {
    const canvas = map.getCanvasContainer();
    let start = null, box = null;
    map.dragPan.disable();
    map.getCanvas().style.cursor = "crosshair";
    const finish = (v) => {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      window.removeEventListener("keydown", key, true);
      map.dragPan.enable();
      map.getCanvas().style.cursor = "";
      box?.remove();
      cancelOpen = null;
      resolve(v);
    };
    const xy = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const down = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      start = xy(e);
      box = document.createElement("div");
      box.className = "sel-box";
      canvas.append(box);
      canvas.setPointerCapture?.(e.pointerId);
      onStart?.();
    };
    const move = (e) => {
      if (!start) return;
      const [x, y] = xy(e);
      Object.assign(box.style, { left: `${Math.min(x, start[0])}px`, top: `${Math.min(y, start[1])}px`, width: `${Math.abs(x - start[0])}px`, height: `${Math.abs(y - start[1])}px` });
    };
    const up = (e) => {
      if (!start) return;
      const end = xy(e);
      if (Math.abs(end[0] - start[0]) < 4 || Math.abs(end[1] - start[1]) < 4) { box?.remove(); box = null; start = null; return; } // a click: try again
      const a = map.unproject(start), b = map.unproject(end);
      finish([Math.min(a.lng, b.lng), Math.min(a.lat, b.lat), Math.max(a.lng, b.lng), Math.max(a.lat, b.lat)]);
    };
    const key = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(null); } };
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    window.addEventListener("keydown", key, true);
    cancelOpen = () => finish(null);
  });
}
