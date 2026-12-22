#!/usr/bin/env python3
"""
Import Salish 100 trip photos from a public Google Photos shared album, extract EXIF capture
timestamps & GPS coordinates, cross-validate GPS against compiled GPX tracks, interpolate
coordinates for photos lacking EXIF GPS, and export compact WebP assets into public/photos/.

Writes normalized photo metadata to data/photos.json so build_tracks.py can compile a
content-hashed public/data/photos.<hash>.json manifest for zero-rot Cloudflare Pages hosting.
"""

import argparse
import concurrent.futures
import hashlib
import io
import json
import math
import re
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[1]
ALBUM_URL = "https://photos.app.goo.gl/b2343fnF8nRCtzWV6"
OUT_META_PATH = ROOT / "data" / "photos.json"
OUT_PHOTOS_DIR = ROOT / "public" / "photos"
CATALOG_PATH = ROOT / "public" / "data" / "catalog.json"

MAX_EDGE_PX = 1080
WEBP_QUALITY = 76
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0"
PDT = timezone(timedelta(hours=-7))
EARTH_RADIUS_M = 6_371_000.0


def haversine_m(lat1, lon1, lat2, lon2):
    r = math.pi / 180.0
    dlat = (lat2 - lat1) * r
    dlon = (lon2 - lon1) * r
    a = math.sin(dlat / 2) ** 2 + math.cos(lat1 * r) * math.cos(lat2 * r) * math.sin(dlon / 2) ** 2
    return EARTH_RADIUS_M * 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def gps_dms_to_deg(vals, ref):
    d = float(vals[0]) + float(vals[1]) / 60.0 + float(vals[2]) / 3600.0
    if ref in ("S", "W"):
        d = -d
    return d


def load_decoded_day_tracks():
    """Load compiled day tracks so photos without EXIF GPS can be positioned accurately along the tracks."""
    catalog = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    stops_by_id = {s["id"]: s for s in catalog["stops"]}
    days_by_id = {}
    for day in catalog["days"]:
        raw = json.loads((ROOT / "public" / "data" / day["file"]).read_text(encoding="utf-8"))
        tracks = []
        for tr in raw["tracks"]:
            scale = float(tr["scale"])
            t = int(tr["t0"])
            lat_q = 0
            lon_q = 0
            pts = []
            for dlat, dlon, dt in zip(tr["lat"], tr["lon"], tr["dt"]):
                lat_q += dlat
                lon_q += dlon
                t += dt
                pts.append((t, lat_q / scale, lon_q / scale))
            tracks.append({"riderId": tr["riderId"], "pts": pts})
        days_by_id[day["id"]] = {
            "meta": day,
            "fromStop": stops_by_id.get(day["fromStop"]),
            "toStop": stops_by_id.get(day["toStop"]),
            "tracks": tracks,
        }
    return catalog, days_by_id


def interpolate_track_pos(pts, target_epoch):
    if not pts:
        return None
    if target_epoch <= pts[0][0]:
        return (pts[0][1], pts[0][2], abs(target_epoch - pts[0][0]))
    if target_epoch >= pts[-1][0]:
        return (pts[-1][1], pts[-1][2], abs(target_epoch - pts[-1][0]))
    lo, hi = 0, len(pts) - 1
    while lo + 1 < hi:
        mid = (lo + hi) >> 1
        if pts[mid][0] <= target_epoch:
            lo = mid
        else:
            hi = mid
    t0, lat0, lon0 = pts[lo]
    t1, lat1, lon1 = pts[hi]
    dt = max(1, t1 - t0)
    frac = (target_epoch - t0) / dt
    return (lat0 + (lat1 - lat0) * frac, lon0 + (lon1 - lon0) * frac, 0)


def resolve_fleet_track_pos(day_info, epoch_sec):
    coords = []
    for tr in day_info["tracks"]:
        res = interpolate_track_pos(tr["pts"], epoch_sec)
        if res:
            coords.append(res)
    if not coords:
        return None
    # Prefer riders actively tracking at this epoch (delta == 0)
    active = [c for c in coords if c[2] == 0]
    pool = active if active else coords
    lat = sum(c[0] for c in pool) / len(pool)
    lon = sum(c[1] for c in pool) / len(pool)
    return (round(lat, 5), round(lon, 5))


MAX_EXIF_TRACK_DIST_M = 1800.0
MAX_EXIF_ROUTE_DIST_M = 1200.0
EXIF_NEIGHBOR_WINDOW_S = 300


def min_rider_dist_at_epoch(day_info, lat, lon, epoch_sec):
    best_dist = float("inf")
    best_rider = None
    for tr in day_info["tracks"]:
        res = interpolate_track_pos(tr["pts"], epoch_sec)
        if not res:
            continue
        d = haversine_m(lat, lon, res[0], res[1])
        if d < best_dist:
            best_dist = d
            best_rider = tr
    return best_dist, best_rider


def min_route_dist(day_info, lat, lon):
    best = float("inf")
    for tr in day_info["tracks"]:
        for _, plat, plon in tr["pts"]:
            d = haversine_m(lat, lon, plat, plon)
            if d < best:
                best = d
    return best


def sanitize_underway_exif_outliers(photos_out, days_by_id):
    """
    Reject coarse cell-tower / cold-start phone EXIF GPS fixes that sit > 1.8 km from all
    riders at capture time AND > 1.2 km from the entire day's route. Replace with the exact
    rider track position anchored by a locked EXIF neighbor within ±5 min (if present), or
    otherwise the fleet track interpolation at the capture timestamp.
    """
    trusted_exif = []
    outliers = []
    for p in photos_out:
        if p.get("phase") != "water" or p.get("locSource") != "exif":
            continue
        day_info = days_by_id.get(p["dayId"])
        if not day_info:
            continue
        d_time, _ = min_rider_dist_at_epoch(day_info, p["lat"], p["lon"], p["triggerEpoch"])
        d_route = min_route_dist(day_info, p["lat"], p["lon"])
        if d_time <= MAX_EXIF_TRACK_DIST_M or d_route <= MAX_EXIF_ROUTE_DIST_M:
            trusted_exif.append(p)
        else:
            outliers.append((p, d_time, d_route))

    repaired = 0
    for p, d_time, d_route in outliers:
        day_info = days_by_id[p["dayId"]]
        old_lat, old_lon = p["lat"], p["lon"]

        # Look for a nearby trusted EXIF shot within ±5 min on the same day to identify the photographer's rider
        nearest_neighbor = None
        nearest_dt = EXIF_NEIGHBOR_WINDOW_S + 1
        for nb in trusted_exif:
            if nb["dayId"] != p["dayId"]:
                continue
            dt = abs(nb["epoch"] - p["epoch"])
            if dt <= EXIF_NEIGHBOR_WINDOW_S and dt < nearest_dt:
                nearest_dt = dt
                nearest_neighbor = nb

        new_pos = None
        if nearest_neighbor is not None:
            _, nb_rider = min_rider_dist_at_epoch(
                day_info, nearest_neighbor["lat"], nearest_neighbor["lon"], nearest_neighbor["triggerEpoch"]
            )
            if nb_rider is not None:
                res = interpolate_track_pos(nb_rider["pts"], p["triggerEpoch"])
                if res:
                    new_pos = (round(res[0], 5), round(res[1], 5))
            if new_pos is None:
                new_pos = (nearest_neighbor["lat"], nearest_neighbor["lon"])

        if new_pos is None:
            new_pos = resolve_fleet_track_pos(day_info, p["triggerEpoch"])

        if new_pos is not None:
            p["lat"], p["lon"] = new_pos
            p["locSource"] = "track-exif-repaired"
            repaired += 1
            print(
                f"  [EXIF outlier repaired] {p['file']}: "
                f"({old_lat:.5f}, {old_lon:.5f}) was {d_time:.0f}m from tracks / {d_route:.0f}m from route "
                f"-> snapped to ({p['lat']:.5f}, {p['lon']:.5f})"
            )
    return repaired


def fetch_album_items():
    req = urllib.request.Request(ALBUM_URL, headers={"User-Agent": USER_AGENT})
    html = urllib.request.urlopen(req, timeout=25).read().decode("utf-8", errors="replace")
    blocks = re.findall(
        r"AF_initDataCallback\(\{key:\s*'([^']+)',\s*hash:\s*'[^']+',\s*data:(\[.*?\])\s*,\s*sideChannel:",
        html,
        re.S,
    )
    for _, body in blocks:
        if "lh3.googleusercontent.com/pw/" in body:
            data = json.loads(body)
            if len(data) > 1 and isinstance(data[1], list):
                return data[1]
    raise RuntimeError("Could not locate photo list in shared Google Photos album HTML.")


def process_one(idx, item):
    photo_key = item[0]
    base_url = item[1][0]
    album_ts = int(round(item[2] / 1000.0))
    # Download original (=d) so we can read true EXIF GPS & orientation cleanly
    req = urllib.request.Request(base_url + "=d", headers={"User-Agent": USER_AGENT})
    raw = urllib.request.urlopen(req, timeout=30).read()
    im = Image.open(io.BytesIO(raw))

    exif = im.getexif()
    gps_lat = None
    gps_lon = None
    camera = None
    if exif:
        camera = str(exif.get(272) or "").strip() or None
        try:
            gps = exif.get_ifd(34853)
            if gps and 2 in gps and 1 in gps and 4 in gps and 3 in gps:
                lat = gps_dms_to_deg(gps[2], gps[1])
                lon = gps_dms_to_deg(gps[4], gps[3])
                # Sanity-check Puget Sound bounding box
                if 46.8 <= lat <= 48.5 and -123.5 <= lon <= -122.0:
                    gps_lat = round(lat, 5)
                    gps_lon = round(lon, 5)
        except Exception:
            pass

    # Apply EXIF orientation so portrait photos are upright, then strip EXIF and resize cleanly
    im = ImageOps.exif_transpose(im).convert("RGB")
    im.thumbnail((MAX_EDGE_PX, MAX_EDGE_PX), Image.Resampling.LANCZOS)
    w, h = im.size

    buf = io.BytesIO()
    im.save(buf, format="WEBP", quality=WEBP_QUALITY, method=5)
    webp_bytes = buf.getvalue()
    digest = hashlib.sha256(webp_bytes).hexdigest()[:8]

    dt_pdt = datetime.fromtimestamp(album_ts, tz=PDT)
    day_id = dt_pdt.strftime("%Y-%m-%d")
    time_slug = dt_pdt.strftime("%H%M%S")
    filename = f"{day_id}_{time_slug}_{digest}.webp"
    (OUT_PHOTOS_DIR / filename).write_bytes(webp_bytes)

    return {
        "idx": idx,
        "id": f"p-{digest}",
        "albumKey": photo_key,
        "file": filename,
        "bytes": len(webp_bytes),
        "width": w,
        "height": h,
        "dayId": day_id,
        "epoch": album_ts,
        "exifLat": gps_lat,
        "exifLon": gps_lon,
        "camera": camera,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--recompute",
        action="store_true",
        help="Re-run EXIF-vs-GPX outlier sanitization against existing data/photos.json without re-downloading images.",
    )
    args = parser.parse_args()

    catalog, days_by_id = load_decoded_day_tracks()

    if args.recompute:
        payload = json.loads(OUT_META_PATH.read_text(encoding="utf-8"))
        photos_out = payload.get("photos", [])
        repaired = sanitize_underway_exif_outliers(photos_out, days_by_id)
        OUT_META_PATH.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Recomputed {len(photos_out)} photos in {OUT_META_PATH.relative_to(ROOT)} ({repaired} EXIF outliers repaired).")
        return 0

    items = fetch_album_items()
    print(f"Found {len(items)} photos in shared album. Downloading & converting to {MAX_EDGE_PX}px WebP...")

    OUT_PHOTOS_DIR.mkdir(parents=True, exist_ok=True)
    for old in OUT_PHOTOS_DIR.glob("*.webp"):
        old.unlink()

    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(process_one, idx, it) for idx, it in enumerate(items)]
        for fut in concurrent.futures.as_completed(futs):
            results.append(fut.result())

    results.sort(key=lambda r: (r["epoch"], r["id"]))

    exif_gps_count = 0
    track_interp_count = 0
    cross_val_diffs_m = []
    photos_out = []

    for r in results:
        day_info = days_by_id.get(r["dayId"])
        if not day_info:
            continue
        day_meta = day_info["meta"]
        epoch = r["epoch"]

        # Classify moment timing relative to active day track span
        if epoch < day_meta["startEpoch"]:
            phase = "launch"
            trigger_epoch = day_meta["startEpoch"]
            fallback_stop = day_info["fromStop"]
        elif epoch > day_meta["endEpoch"]:
            phase = "camp"
            trigger_epoch = day_meta["endEpoch"]
            fallback_stop = day_info["toStop"]
        else:
            phase = "water"
            trigger_epoch = epoch
            fallback_stop = None

        track_pos = resolve_fleet_track_pos(day_info, trigger_epoch)
        if r["exifLat"] is not None and r["exifLon"] is not None:
            lat, lon = r["exifLat"], r["exifLon"]
            loc_source = "exif"
            exif_gps_count += 1
            if phase == "water" and track_pos:
                cross_val_diffs_m.append(haversine_m(lat, lon, track_pos[0], track_pos[1]))
        elif phase == "water" and track_pos:
            lat, lon = track_pos
            loc_source = "track"
            track_interp_count += 1
        elif fallback_stop:
            lat, lon = round(fallback_stop["lat"], 5), round(fallback_stop["lon"], 5)
            loc_source = "stop"
            track_interp_count += 1
        elif track_pos:
            lat, lon = track_pos
            loc_source = "track"
            track_interp_count += 1
        else:
            continue

        photos_out.append({
            "id": r["id"],
            "file": r["file"],
            "dayId": r["dayId"],
            "dayNumber": day_meta["dayNumber"],
            "epoch": epoch,
            "triggerEpoch": trigger_epoch,
            "phase": phase,
            "lat": lat,
            "lon": lon,
            "locSource": loc_source,
            "width": r["width"],
            "height": r["height"],
            "bytes": r["bytes"],
        })

    repaired = sanitize_underway_exif_outliers(photos_out, days_by_id)
    if repaired:
        print(f"Repaired {repaired} coarse/stale cell-tower EXIF GPS outliers using GPX tracks.")

    total_kb = sum(p["bytes"] for p in photos_out) / 1024.0
    print(f"\nImported {len(photos_out)} WebP photos ({total_kb/1024:.2f} MB total, avg {total_kb/max(1,len(photos_out)):.1f} KB/photo)")
    print(f"Geotagging: {exif_gps_count} from EXIF GPS, {track_interp_count} interpolated from GPX/stops")
    if cross_val_diffs_m:
        cross_val_diffs_m.sort()
        med = cross_val_diffs_m[len(cross_val_diffs_m) // 2]
        p90 = cross_val_diffs_m[int(len(cross_val_diffs_m) * 0.9)]
        print(f"On-water EXIF GPS vs. GPX track cross-validation ({len(cross_val_diffs_m)} photos): median={med:.0f}m, p90={p90:.0f}m, max={max(cross_val_diffs_m):.0f}m")

    # Report per-day breakdown
    for day in catalog["days"]:
        d_photos = [p for p in photos_out if p["dayId"] == day["id"]]
        water = sum(1 for p in d_photos if p["phase"] == "water")
        launch = sum(1 for p in d_photos if p["phase"] == "launch")
        camp = sum(1 for p in d_photos if p["phase"] == "camp")
        print(f"  Day {day['dayNumber']} ({day['id']}): {len(d_photos):2d} photos (water={water}, launch={launch}, camp={camp})")

    OUT_META_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": 1,
        "sourceAlbum": ALBUM_URL,
        "photos": photos_out,
    }
    OUT_META_PATH.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"\nWrote {OUT_META_PATH.relative_to(ROOT)}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
