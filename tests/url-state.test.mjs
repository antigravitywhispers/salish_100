import test from "node:test";
import assert from "node:assert/strict";
import { buildShareUrl, parseUrlState } from "../public/js/url-state.js";

const MOCK_CATALOG = {
  defaultView: "all",
  days: [
    { id: "2026-07-17" },
    { id: "2026-07-19" },
    { id: "2026-07-23" },
  ],
  riders: [
    { id: "Thomas_M" },
    { id: "Stewart_M" },
  ],
};

// Intent: verify canonical and legacy (?date=, ?mode=relative) URL queries parse cleanly without throwing.
test("parseUrlState handles defaults, canonical params, and legacy links", () => {
  const cases = [
    {
      name: "empty defaults to All Days with follow enabled",
      search: "",
      expect: { day: "all", mode: "absolute", basemap: "satellite-labels", follow: true, timeOffset: null },
    },
    {
      name: "legacy ?date= and ?mode=relative map cleanly",
      search: "?date=2026-07-19&mode=relative&riders=Thomas_M",
      expect: { day: "2026-07-19", mode: "aligned", basemap: "satellite-labels", follow: false, timeOffset: null },
    },
    {
      name: "deep link with timestamp and nautical basemap",
      search: "?day=2026-07-23&t=4200&basemap=nautical&follow=1",
      expect: { day: "2026-07-23", mode: "absolute", basemap: "nautical", follow: true, timeOffset: 4200 },
    },
    {
      name: "invalid params fall back safely",
      search: "?day=1999-01-01&basemap=bogus&riders=Nobody&t=abc",
      expect: { day: "all", mode: "absolute", basemap: "satellite-labels", follow: true, timeOffset: null },
    },
  ];

  for (const c of cases) {
    const got = parseUrlState(c.search, MOCK_CATALOG);
    for (const [k, v] of Object.entries(c.expect)) {
      assert.equal(got[k], v, `${c.name}: field ${k}`);
    }
  }
});

// Intent: verify share URL serialization omits defaults and round-trips through parseUrlState.
test("buildShareUrl produces compact URLs that round-trip cleanly", () => {
  const defaultHref = buildShareUrl(
    "https://salish.thomasmanning.dev/",
    { day: "all", mode: "absolute", visibleRiders: new Set(["Thomas_M", "Stewart_M"]), basemap: "satellite-labels" },
    MOCK_CATALOG,
  );
  assert.equal(defaultHref, "https://salish.thomasmanning.dev/");

  const deepHref = buildShareUrl(
    "https://salish.thomasmanning.dev/",
    {
      day: "2026-07-19",
      mode: "aligned",
      visibleRiders: new Set(["Thomas_M"]),
      timeOffset: 3625.4,
      basemap: "nautical",
    },
    MOCK_CATALOG,
    { includeTime: true },
  );
  const parsed = parseUrlState(new URL(deepHref).search, MOCK_CATALOG);
  assert.equal(parsed.day, "2026-07-19");
  assert.equal(parsed.mode, "aligned");
  assert.deepEqual([...parsed.visibleRiders], ["Thomas_M"]);
  assert.equal(parsed.timeOffset, 3625);
  assert.equal(parsed.basemap, "nautical");
});
