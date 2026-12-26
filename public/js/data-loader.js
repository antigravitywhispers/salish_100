/**
 * Lazy-loading data client for catalog.json, overview.<hash>.json, and per-day track bundles.
 * Deduplicates in-flight fetches and caches decoded bundles in memory for instant SPA day switches.
 */

import { decodeDeltaTrack } from "./track-codec.js";
import { buildPhotoTimeline } from "./photo-engine.js";
import { decodeTideBundle } from "./tide-engine.js";
import { decodeWindBundle } from "./wind-engine.js";

export function createDataLoader({ fetchFn = globalThis.fetch.bind(globalThis), baseUrl = "./data/" } = {}) {
  let catalogCache = null;
  let catalogPromise = null;
  let overviewCache = null;
  let overviewPromise = null;
  let windCache = null;
  let windPromise = null;
  let tidesCache = null;
  let tidesPromise = null;
  let photosCache = null;
  let photosPromise = null;
  const dayCache = new Map();
  const dayPromises = new Map();

  function resolveDataUrl(relativePath) {
    if (baseUrl instanceof URL) {
      return new URL(relativePath, baseUrl).href;
    }
    const cleanBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    return `${cleanBase}${relativePath}`;
  }

  async function fetchJson(relativePath, fetchOptions = undefined) {
    const url = resolveDataUrl(relativePath);
    const response = fetchOptions ? await fetchFn(url, fetchOptions) : await fetchFn(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch ${relativePath} (${response.status} ${response.statusText})`);
    }
    return response.json();
  }

  async function loadCatalog() {
    if (catalogCache) return catalogCache;
    if (!catalogPromise) {
      // Force conditional ETag revalidation on the unhashed root manifest so returning browsers
      // never serve a stale catalog pointing to superseded content-hashed bundles.
      catalogPromise = fetchJson("catalog.json", { cache: "no-cache" })
        .then((data) => {
          catalogCache = data;
          return data;
        })
        .catch((err) => {
          catalogPromise = null;
          throw err;
        });
    }
    return catalogPromise;
  }

  async function loadOverview(catalog) {
    if (overviewCache) return overviewCache;
    if (!overviewPromise) {
      overviewPromise = fetchJson(catalog.overviewFile)
        .then((raw) => {
          const daysById = new Map();
          for (const day of raw.days) {
            const tracksByRider = new Map();
            for (const track of day.tracks) {
              tracksByRider.set(track.riderId, decodeDeltaTrack(track));
            }
            daysById.set(day.id, {
              ...day,
              tracksByRider,
            });
          }
          overviewCache = {
            toleranceMeters: raw.toleranceMeters,
            totalTimelineSeconds: raw.totalTimelineSeconds,
            daysById,
          };
          return overviewCache;
        })
        .catch((err) => {
          overviewPromise = null;
          throw err;
        });
    }
    return overviewPromise;
  }

  async function loadDay(catalog, dayId) {
    if (dayCache.has(dayId)) return dayCache.get(dayId);
    const dayMeta = catalog.days.find((d) => d.id === dayId);
    if (!dayMeta) {
      throw new Error(`Unknown day id: ${dayId}`);
    }
    if (!dayPromises.has(dayId)) {
      const promise = fetchJson(dayMeta.file)
        .then((raw) => {
          const tracksByRider = new Map();
          for (const track of raw.tracks) {
            tracksByRider.set(track.riderId, decodeDeltaTrack(track));
          }
          const decodedBundle = {
            ...raw,
            tracksByRider,
          };
          dayCache.set(dayId, decodedBundle);
          dayPromises.delete(dayId);
          return decodedBundle;
        })
        .catch((err) => {
          dayPromises.delete(dayId);
          throw err;
        });
      dayPromises.set(dayId, promise);
    }
    return dayPromises.get(dayId);
  }

  function getCachedDay(dayId) {
    return dayCache.get(dayId) ?? null;
  }

  /**
   * Progressively prefetch remaining days in background starting from priorityDayId.
   * Stops cleanly if AbortSignal is triggered (e.g., user switches away to single-day view).
   */
  async function prefetchAllDays(catalog, priorityDayId, { signal, onDayLoaded } = {}) {
    const orderedIds = catalog.days.map((d) => d.id);
    const startIdx = Math.max(0, orderedIds.indexOf(priorityDayId));
    const queue = [
      ...orderedIds.slice(startIdx),
      ...orderedIds.slice(0, startIdx),
    ];

    for (const dayId of queue) {
      if (signal?.aborted) return;
      if (dayCache.has(dayId)) continue;
      try {
        const bundle = await loadDay(catalog, dayId);
        if (signal?.aborted) return;
        onDayLoaded?.(dayId, bundle);
      } catch {
        // Non-fatal in background prefetch; overview polyline stays visible
      }
    }
  }

  async function loadWind(catalog) {
    if (!catalog?.windFile) return null;
    if (windCache) return windCache;
    if (!windPromise) {
      windPromise = fetchJson(catalog.windFile)
        .then((raw) => {
          windCache = decodeWindBundle(raw);
          return windCache;
        })
        .catch(() => {
          windPromise = null;
          return null;
        });
    }
    return windPromise;
  }

  function getCachedWind() {
    return windCache;
  }

  async function loadTides(catalog) {
    if (!catalog?.tidesFile) return null;
    if (tidesCache) return tidesCache;
    if (!tidesPromise) {
      tidesPromise = fetchJson(catalog.tidesFile)
        .then((raw) => {
          tidesCache = decodeTideBundle(raw);
          return tidesCache;
        })
        .catch(() => {
          tidesPromise = null;
          return null;
        });
    }
    return tidesPromise;
  }

  function getCachedTides() {
    return tidesCache;
  }

  async function loadPhotos(catalog) {
    if (!catalog?.photosFile) return null;
    if (photosCache) return photosCache;
    if (!photosPromise) {
      photosPromise = fetchJson(catalog.photosFile)
        .then((raw) => {
          photosCache = buildPhotoTimeline(raw, catalog.days || []);
          return photosCache;
        })
        .catch(() => {
          photosPromise = null;
          return null;
        });
    }
    return photosPromise;
  }

  function getCachedPhotos() {
    return photosCache;
  }

  return {
    loadCatalog,
    loadOverview,
    loadWind,
    getCachedWind,
    loadTides,
    getCachedTides,
    loadPhotos,
    getCachedPhotos,
    loadDay,
    getCachedDay,
    prefetchAllDays,
  };
}
