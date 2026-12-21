import test from "node:test";
import assert from "node:assert/strict";
import { computeLabelOffsets } from "../public/js/label-layout.js";

function boxesOverlap(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function makeRect(item, offset) {
  const w = item.width || 76;
  const h = item.height || 20;
  const cx = item.x + offset.dx;
  const cy = item.y - 22 + offset.dy;
  return { left: cx - w / 2, right: cx + w / 2, top: cy - h / 2, bottom: cy + h / 2 };
}

// Intent: verify 2 to 4 coincident riders at a launch beach receive strictly non-overlapping label positions.
test("computeLabelOffsets separates coincident and near-coincident rider labels", () => {
  const scenarios = [
    {
      name: "2 riders at exact launch point",
      items: [
        { id: "Thomas_M", x: 200, y: 200, width: 70, height: 20 },
        { id: "Stewart_M", x: 201, y: 200, width: 72, height: 20 },
      ],
    },
    {
      name: "4 riders clustered tightly at camp",
      items: [
        { id: "Rider_A", x: 300, y: 300, width: 74, height: 20 },
        { id: "Rider_B", x: 302, y: 301, width: 74, height: 20 },
        { id: "Rider_C", x: 298, y: 302, width: 74, height: 20 },
        { id: "Rider_D", x: 301, y: 299, width: 74, height: 20 },
      ],
    },
    {
      name: "2 riders far apart keep zero offset",
      items: [
        { id: "Thomas_M", x: 100, y: 100, width: 70, height: 20 },
        { id: "Stewart_M", x: 400, y: 300, width: 70, height: 20 },
      ],
      expectZeroOffset: true,
    },
  ];

  for (const s of scenarios) {
    const offsets = computeLabelOffsets(s.items);
    const rects = s.items.map((item) => makeRect(item, offsets.get(item.id)));
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        assert.equal(boxesOverlap(rects[i], rects[j]), false, `${s.name}: boxes ${i} & ${j} overlap`);
      }
    }
    if (s.expectZeroOffset) {
      for (const item of s.items) {
        assert.deepEqual(offsets.get(item.id), { dx: 0, dy: 0 });
      }
    }
  }
});
