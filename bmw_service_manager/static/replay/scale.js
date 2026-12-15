// The map's scale bar, worked out from the map's zoom and latitude. MapLibre's ScaleControl
// measures the screen instead, and over 3D terrain that reads the GPU's pixels back on every move:
// a stall each frame while the camera follows the car.

/** Metres per CSS pixel at `lat` on a web map at `zoom` (512-pixel world tiles, as MapLibre's). */
export function metresPerPixel(lat, zoom) {
  return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
}

/** A round length (m) of at most `metres`: 1, 2, 3 or 5 times a power of ten. */
export function roundLength(metres) {
  if (!(metres > 0)) return 0;
  const p = 10 ** Math.floor(Math.log10(metres)), d = metres / p;
  return p * (d >= 5 ? 5 : d >= 3 ? 3 : d >= 2 ? 2 : 1);
}

/** The bar at `lat` and `zoom`: a round length up to `most` pixels long, {px, text} ("50 m", "2 km"). */
export function scaleFor(lat, zoom, most = 100) {
  const mpp = metresPerPixel(lat, zoom), m = roundLength(mpp * most);
  return { px: Math.round(m / mpp), text: m >= 1000 ? `${m / 1000} km` : `${m} m` };
}

/**
 * The map's scale, worked out from its zoom and latitude: what MapLibre's ScaleControl shows at the
 * map's middle, with no reading back from the GPU (which its control does over terrain on every
 * move). Up to 100 pixels long, in m or km.
 */
export class ScaleBar {
  onAdd(map) {
    this.map = map;
    this.el = document.createElement("div");
    this.el.className = "maplibregl-ctrl maplibregl-ctrl-scale";
    this.update = () => {
      const { px, text } = scaleFor(map.getCenter().lat, map.getZoom());
      if (text === this.text && px === this.px) return;
      this.text = text; this.px = px;
      this.el.style.width = `${px}px`;
      this.el.textContent = text;
    };
    map.on("move", this.update);
    this.update();
    return this.el;
  }

  onRemove() {
    this.map.off("move", this.update);
    this.el.remove();
  }
}
