// The chart's symbols, sounding figures, labels and patterns are drawn on small canvases made
// on the spot and read back with getImageData for the map. A canvas is drawn on the graphics
// card unless it says it will be read, and each read back then waited for the card: 15–25 ms an
// image, five seconds for the 300 mark labels of a library, all on the page's one thread.
// A 2D canvas not on the page when its context is first asked for (one made to draw an image)
// now asks to be kept in memory instead, unless it says otherwise; reading it back is then quick.
// Canvases on the page (instruments, plots) are left as they are.

export function installFastImageCanvases(proto = globalThis.HTMLCanvasElement?.prototype) {
  if (!proto || proto.__tpFast) return;
  const original = proto.getContext;
  proto.getContext = function (type, options) {
    if (type === "2d" && !this.isConnected && !(options && "willReadFrequently" in options)) {
      options = { ...(options || {}), willReadFrequently: true };
    }
    return original.call(this, type, options);
  };
  proto.__tpFast = true;
}
