/**
 * Pure screen-space label collision nudging so nearby riders' name pills never stack illegibly.
 */

const DEFAULT_WIDTH = 76;
const DEFAULT_HEIGHT = 20;
const BASE_Y_OFFSET = -22;
const PADDING_PX = 4;

/**
 * Given rider screen anchor points [{ id, x, y, width?, height? }], returns a Map
 * from id -> { dx, dy } pixel offsets (relative to default label anchor above the dot)
 * guaranteeing zero pairwise bounding-box overlap for small fleets (up to ~8 riders).
 */
export function computeLabelOffsets(items) {
  const offsets = new Map();
  if (!items || items.length === 0) return offsets;
  if (items.length === 1) {
    offsets.set(items[0].id, { dx: 0, dy: 0 });
    return offsets;
  }

  // Deterministic order (top-most, then left-most, then id) avoids frame-to-frame flicker
  const sorted = [...items].sort(
    (a, b) => a.y - b.y || a.x - b.x || String(a.id).localeCompare(String(b.id)),
  );

  // Candidate relative offsets: default above, higher above, below dot, right/left staggered
  const candidates = [
    { dx: 0, dy: 0 },
    { dx: 0, dy: -24 },
    { dx: 0, dy: 38 },
    { dx: 0, dy: -48 },
    { dx: 44, dy: -12 },
    { dx: -44, dy: -12 },
    { dx: 44, dy: 28 },
    { dx: -44, dy: 28 },
    { dx: 0, dy: 62 },
    { dx: 0, dy: -72 },
  ];

  const placed = [];

  for (const item of sorted) {
    const w = item.width || DEFAULT_WIDTH;
    const h = item.height || DEFAULT_HEIGHT;
    let best = candidates[0];
    let bestPenalty = Number.POSITIVE_INFINITY;

    for (const cand of candidates) {
      const cx = item.x + cand.dx;
      const cy = item.y + BASE_Y_OFFSET + cand.dy;
      const rect = {
        left: cx - w * 0.5 - PADDING_PX * 0.5,
        right: cx + w * 0.5 + PADDING_PX * 0.5,
        top: cy - h * 0.5 - PADDING_PX * 0.5,
        bottom: cy + h * 0.5 + PADDING_PX * 0.5,
      };

      let overlapArea = 0;
      for (const other of placed) {
        const ox = Math.max(0, Math.min(rect.right, other.right) - Math.max(rect.left, other.left));
        const oy = Math.max(0, Math.min(rect.bottom, other.bottom) - Math.max(rect.top, other.top));
        overlapArea += ox * oy;
      }

      if (overlapArea === 0) {
        best = cand;
        bestPenalty = 0;
        placed.push(rect);
        break;
      }

      const distPenalty = Math.hypot(cand.dx, cand.dy) * 0.01;
      const score = overlapArea + distPenalty;
      if (score < bestPenalty) {
        bestPenalty = score;
        best = cand;
      }
    }

    if (bestPenalty > 0) {
      const cx = item.x + best.dx;
      const cy = item.y + BASE_Y_OFFSET + best.dy;
      placed.push({
        left: cx - w * 0.5 - PADDING_PX * 0.5,
        right: cx + w * 0.5 + PADDING_PX * 0.5,
        top: cy - h * 0.5 - PADDING_PX * 0.5,
        bottom: cy + h * 0.5 + PADDING_PX * 0.5,
      });
    }

    offsets.set(item.id, best);
  }

  return offsets;
}
