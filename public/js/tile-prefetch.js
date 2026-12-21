/**
 * Lightweight, deduplicated Slippy Map tile prewarmer for the Salish 100 corridor.
 * Warms the browser HTTP/image cache along upcoming route segments without creating
 * extra Leaflet DOM maps or triggering duplicate network requests.
 */

export function latLonToTile(lat, lon, zoom) {
  const z = Math.max(0, Math.min(19, Math.round(zoom)));
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  return {
    z,
    x: Math.max(0, Math.min(n - 1, x)),
    y: Math.max(0, Math.min(n - 1, y)),
  };
}

export function formatTileUrl(template, { z, x, y }) {
  return template
    .replaceAll("{z}", String(z))
    .replaceAll("{x}", String(x))
    .replaceAll("{y}", String(y));
}

/**
 * Collect unique (z, x, y) tiles covering a polyline of [lat, lon] waypoints with an
 * optional tile margin ring around each waypoint.
 */
export function collectCorridorTiles(waypoints, zoom, marginTiles = 1) {
  const seen = new Set();
  const tiles = [];
  if (!waypoints || waypoints.length === 0) return tiles;

  const z = Math.max(0, Math.min(19, Math.round(zoom)));
  const maxIdx = 2 ** z - 1;

  function addAround(lat, lon) {
    const center = latLonToTile(lat, lon, z);
    for (let dx = -marginTiles; dx <= marginTiles; dx += 1) {
      for (let dy = -marginTiles; dy <= marginTiles; dy += 1) {
        const x = center.x + dx;
        const y = center.y + dy;
        if (x < 0 || x > maxIdx || y < 0 || y > maxIdx) continue;
        const key = `${z}/${x}/${y}`;
        if (!seen.has(key)) {
          seen.add(key);
          tiles.push({ z, x, y });
        }
      }
    }
  }

  for (let i = 0; i < waypoints.length; i += 1) {
    const [lat, lon] = waypoints[i];
    addAround(lat, lon);
    // Interpolate midpoint between consecutive stops so longer legs never skip middle tiles
    if (i + 1 < waypoints.length) {
      const [nLat, nLon] = waypoints[i + 1];
      addAround((lat + nLat) * 0.5, (lon + nLon) * 0.5);
    }
  }

  return tiles;
}

/**
 * Polite, concurrency-limited browser image prewarmer.
 * Deduplicates globally per session, respects Save-Data, and supports clean cancellation.
 */
export function createTilePrewarmer({
  maxConcurrent = 8,
  maxTotalUrls = 300,
  createImage = () => new Image(),
} = {}) {
  const requested = new Set();
  const queue = [];
  let inFlight = 0;
  let generation = 0;

  function isSaveDataEnabled() {
    return Boolean(globalThis.navigator?.connection?.saveData);
  }

  function pump(activeGen) {
    while (inFlight < maxConcurrent && queue.length > 0 && activeGen === generation) {
      const url = queue.shift();
      inFlight += 1;
      const img = createImage();
      const done = () => {
        inFlight = Math.max(0, inFlight - 1);
        if (activeGen === generation) pump(activeGen);
      };
      img.decoding = "async";
      img.onload = done;
      img.onerror = done;
      img.src = url;
    }
  }

  function enqueueUrls(urls) {
    if (isSaveDataEnabled() || !urls || urls.length === 0) return 0;
    let added = 0;
    for (const url of urls) {
      if (requested.size >= maxTotalUrls) break;
      if (requested.has(url)) continue;
      requested.add(url);
      queue.push(url);
      added += 1;
    }
    if (added > 0) pump(generation);
    return added;
  }

  function cancelPending() {
    generation += 1;
    queue.length = 0;
  }

  return {
    enqueueUrls,
    cancelPending,
    requestedCount: () => requested.size,
  };
}
