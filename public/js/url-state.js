/**
 * Pure URL query-string state parsing and serialization for shareable deep links.
 * Supports canonical `?day=all|YYYY-MM-DD` and backward-compatible legacy `?date=...`.
 */

export const VALID_BASEMAPS = ["satellite-labels", "satellite", "nautical"];
export const VALID_MODES = ["absolute", "aligned"];

export function parseUrlState(search, catalog) {
  const params = new URLSearchParams(search);
  const dayIds = new Set(catalog.days.map((d) => d.id));
  const riderIds = new Set(catalog.riders.map((r) => r.id));
  const defaultDay = catalog.defaultView === "all" ? "all" : catalog.days[0].id;

  const rawDay = params.get("day") ?? params.get("date");
  let day = defaultDay;
  if (rawDay === "all") {
    day = "all";
  } else if (rawDay && dayIds.has(rawDay)) {
    day = rawDay;
  }

  const rawMode = params.get("mode");
  let mode = "absolute";
  if (day !== "all") {
    if (rawMode === "aligned" || rawMode === "relative") mode = "aligned";
    else if (rawMode === "absolute") mode = "absolute";
  }

  let visibleRiders = new Set(riderIds);
  const rawRiders = params.get("riders") ?? params.get("participants");
  if (rawRiders !== null) {
    const requested = rawRiders
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const matched = requested.filter((id) => riderIds.has(id));
    if (matched.length > 0) {
      visibleRiders = new Set(matched);
    }
  }

  const rawTime = params.get("t");
  const parsedTime = rawTime !== null && rawTime.trim() !== "" ? Number(rawTime) : null;
  const timeOffset = Number.isFinite(parsedTime) ? parsedTime : null;

  const rawBasemap = params.get("basemap");
  const basemap = VALID_BASEMAPS.includes(rawBasemap) ? rawBasemap : "satellite-labels";

  const rawFollow = params.get("follow");
  const follow =
    rawFollow === "1" ? true : rawFollow === "0" ? false : day === "all";

  return {
    day,
    mode,
    visibleRiders,
    timeOffset,
    basemap,
    follow,
  };
}

export function buildShareUrl(baseHref, state, catalog, { includeTime = false } = {}) {
  const url = new URL(baseHref);
  url.search = "";
  const params = url.searchParams;
  const defaultDay = catalog.defaultView === "all" ? "all" : catalog.days[0].id;

  if (state.day && state.day !== defaultDay) {
    params.set("day", state.day);
  }
  if (state.day !== "all" && state.mode && state.mode !== "absolute") {
    params.set("mode", state.mode);
  }
  if (state.visibleRiders && state.visibleRiders.size < catalog.riders.length) {
    const ordered = catalog.riders
      .map((r) => r.id)
      .filter((id) => state.visibleRiders.has(id));
    if (ordered.length > 0) {
      params.set("riders", ordered.join(","));
    }
  }
  if (includeTime && Number.isFinite(state.timeOffset)) {
    params.set("t", String(Math.round(state.timeOffset)));
  }
  if (state.basemap && state.basemap !== "satellite-labels") {
    params.set("basemap", state.basemap);
  }
  return url.href;
}
