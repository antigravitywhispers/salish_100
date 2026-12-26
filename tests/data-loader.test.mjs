import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDataLoader } from "../public/js/data-loader.js";
import { computeLegProgress, findTrackState } from "../public/js/timeline-engine.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = path.join(ROOT, "public", "data");

function makeLocalFetch(counter) {
  return async (url, init = undefined) => {
    counter.calls.push(url);
    if (counter.inits) counter.inits.push(init ?? null);
    const rel = url.replace(/^\.\/data\//, "");
    const target = path.join(DATA_DIR, rel);
    if (!fs.existsSync(target)) {
      return { ok: false, status: 404, statusText: "Not Found" };
    }
    const text = fs.readFileSync(target, "utf8");
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => JSON.parse(text),
    };
  };
}

// Intent: verify lazy data-loader caches and deduplicates requests across repeated day loads.
test("createDataLoader deduplicates concurrent requests and caches decoded days", async () => {
  const counter = { calls: [], inits: [] };
  const loader = createDataLoader({ fetchFn: makeLocalFetch(counter), baseUrl: "./data/" });

  const [c1, c2] = await Promise.all([loader.loadCatalog(), loader.loadCatalog()]);
  assert.equal(c1, c2);
  assert.equal(counter.calls.length, 1);
  assert.deepEqual(
    counter.inits[0],
    { cache: "no-cache" },
    "unhashed catalog.json must force conditional revalidation (cache: no-cache)",
  );

  const [d1a, d1b] = await Promise.all([
    loader.loadDay(c1, "2026-07-17"),
    loader.loadDay(c1, "2026-07-17"),
  ]);
  assert.equal(d1a, d1b);
  assert.equal(counter.calls.length, 2, "concurrent loadDay must share one fetch");
  assert.equal(counter.inits[1], null, "content-hashed immutable day bundle should use default browser caching");

  await loader.loadDay(c1, "2026-07-17");
  assert.equal(counter.calls.length, 2, "cached day must trigger zero additional fetches");
});

// Intent: verify every compiled Salish 100 day bundle decodes cleanly and progresses monotonically toward its destination harbor.
test("compiled public/data bundles decode cleanly across all 7 days with valid invariants", async () => {
  const counter = { calls: [] };
  const loader = createDataLoader({ fetchFn: makeLocalFetch(counter), baseUrl: "./data/" });
  const catalog = await loader.loadCatalog();
  const overview = await loader.loadOverview(catalog);
  const stopsById = new Map(catalog.stops.map((s) => [s.id, s]));

  assert.equal(catalog.days.length, 7);
  assert.equal(overview.daysById.size, 7);

  for (const day of catalog.days) {
    const bundle = await loader.loadDay(catalog, day.id);
    const fromStop = stopsById.get(day.fromStop);
    const toStop = stopsById.get(day.toStop);
    assert.ok(bundle.tracksByRider.size >= 2, `${day.id} has riders`);

    for (const [riderId, decoded] of bundle.tracksByRider.entries()) {
      const startState = findTrackState(decoded, decoded.startEpoch);
      const endState = findTrackState(decoded, decoded.endEpoch);
      const pStart = computeLegProgress(startState.lat, startState.lon, fromStop, toStop);
      const pEnd = computeLegProgress(endState.lat, endState.lon, fromStop, toStop);
      assert.ok(
        pEnd > pStart + 0.5,
        `${day.id} ${riderId}: expected net positive progress (${pStart.toFixed(2)} -> ${pEnd.toFixed(2)})`,
      );
      assert.ok(decoded.totalDistanceNm > 8 && decoded.totalDistanceNm < 30, `${day.id} ${riderId}: plausible distance`);
    }
  }
});
