import test from "node:test";
import assert from "node:assert/strict";
import {
  collectCorridorTiles,
  createTilePrewarmer,
  formatTileUrl,
  latLonToTile,
} from "../public/js/tile-prefetch.js";

// Intent: verify Puget Sound Web Mercator tile coordinates and Esri ({z}/{y}/{x}) vs OSM ({z}/{x}/{y}) URL formatting.
test("latLonToTile and formatTileUrl compute accurate Puget Sound tile URLs", () => {
  const tile = latLonToTile(47.54037, -122.48139, 10); // Blake Island
  assert.equal(tile.z, 10);
  assert.equal(tile.x, 163);
  assert.equal(tile.y, 357);

  assert.equal(
    formatTileUrl("https://example.com/{z}/{y}/{x}", tile),
    "https://example.com/10/357/163",
  );
  assert.equal(
    formatTileUrl("https://example.com/{z}/{x}/{y}.png", tile),
    "https://example.com/10/163/357.png",
  );
});

// Intent: verify corridor tile collection deduplicates and stays compact across the full 100-mile Salish route.
test("collectCorridorTiles covers Olympia to Port Townsend with a compact unique tile set", () => {
  const stops = [
    [47.05896, -122.89719],
    [47.14243, -122.8283],
    [47.20958, -122.7543],
    [47.33424, -122.5887],
    [47.54037, -122.48139],
    [47.7939, -122.49862],
    [47.92491, -122.68129],
    [48.10516, -122.77984],
  ];
  const z10 = collectCorridorTiles(stops, 10, 1);
  const z11 = collectCorridorTiles(stops, 11, 1);
  assert.ok(z10.length >= 12 && z10.length <= 36, `z10 corridor count=${z10.length}`);
  assert.ok(z11.length >= 24 && z11.length <= 90, `z11 corridor count=${z11.length}`);
  const keys = new Set(z11.map((t) => `${t.z}/${t.x}/${t.y}`));
  assert.equal(keys.size, z11.length, "corridor tiles must be unique");
});

// Intent: verify tile prewarmer respects concurrency limits, deduplicates URLs, and stops on cancelPending.
test("createTilePrewarmer enforces concurrency and deduplicates URLs", () => {
  const started = [];
  const pendingImgs = [];
  const prewarmer = createTilePrewarmer({
    maxConcurrent: 2,
    maxTotalUrls: 10,
    createImage: () => {
      const img = {
        onload: null,
        onerror: null,
        set src(url) {
          started.push(url);
          pendingImgs.push(this);
        },
      };
      return img;
    },
  });

  const added = prewarmer.enqueueUrls(["a", "b", "a", "c", "d"]);
  assert.equal(added, 4, "duplicate 'a' must be ignored");
  assert.deepEqual(started, ["a", "b"], "must not exceed maxConcurrent=2");

  pendingImgs.shift().onload();
  assert.deepEqual(started, ["a", "b", "c"]);

  prewarmer.cancelPending();
  pendingImgs.shift().onload();
  assert.deepEqual(started, ["a", "b", "c"], "cancelled queue must not start 'd'");
});
