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
ALBUM_URLS = [
    "https://photos.app.goo.gl/b2343fnF8nRCtzWV6",
    "https://photos.app.goo.gl/SqfbQgb8KcraLHsu5",
]
OUT_META_PATH = ROOT / "data" / "photos.json"
CATEGORIES_PATH = ROOT / "data" / "photo_categories.json"
AUTHORS_PATH = ROOT / "data" / "photo_authors.json"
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


def compute_perceptual_hash(im):
    """Return a 128-bit (horizontal dHash, vertical dHash) tuple for robust duplicate detection."""
    gray_h = im.convert("L").resize((9, 8), Image.Resampling.BILINEAR)
    px_h = list(gray_h.getdata())
    h_bits = 0
    for y in range(8):
        row = y * 9
        for x in range(8):
            h_bits = (h_bits << 1) | (1 if px_h[row + x] > px_h[row + x + 1] else 0)

    gray_v = im.convert("L").resize((8, 9), Image.Resampling.BILINEAR)
    px_v = list(gray_v.getdata())
    v_bits = 0
    for y in range(8):
        for x in range(8):
            v_bits = (v_bits << 1) | (1 if px_v[y * 8 + x] > px_v[(y + 1) * 8 + x] else 0)
    return (h_bits, v_bits)


def phash_distance(h1, h2):
    return (h1[0] ^ h2[0]).bit_count() + (h1[1] ^ h2[1]).bit_count()


def extract_first_name(raw_name):
    if not raw_name or not isinstance(raw_name, str):
        return None
    cleaned = raw_name.strip()
    if not cleaned:
        return None
    token = re.split(r"[\s_-]+", cleaned)[0]
    return token if token else None


def apply_saved_categories(photos_out):
    if not CATEGORIES_PATH.is_file():
        return
    cats = json.loads(CATEGORIES_PATH.read_text(encoding="utf-8"))
    for p in photos_out:
        cat = cats.get(p["id"])
        if cat in ("participants", "gear", "camp", "other"):
            p["cat"] = cat
        elif "cat" in p and p["id"] not in cats:
            del p["cat"]


def apply_saved_authors(photos_out):
    """Apply optional photo/camera -> rider first-name mappings from data/photo_authors.json."""
    if not AUTHORS_PATH.is_file():
        return
    cfg = json.loads(AUTHORS_PATH.read_text(encoding="utf-8"))
    by_id = cfg.get("byPhotoId") or {}
    by_camera = {k.strip().lower(): v for k, v in (cfg.get("byCamera") or {}).items()}
    for p in photos_out:
        explicit = by_id.get(p["id"])
        if explicit:
            first = extract_first_name(explicit)
            if first:
                p["owner"] = first
                continue
        cam = (p.get("camera") or "").strip().lower()
        if cam and cam in by_camera:
            first = extract_first_name(by_camera[cam])
            if first:
                p["owner"] = first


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


def resolve_fleet_track_pos(day_info, epoch_sec, owner_first_name=None):
    owner_key = owner_first_name.lower() if isinstance(owner_first_name, str) and owner_first_name else None
    if owner_key:
        for tr in day_info["tracks"]:
            r_first = extract_first_name(tr["riderId"])
            if r_first and r_first.lower() == owner_key:
                res = interpolate_track_pos(tr["pts"], epoch_sec)
                if res:
                    return (round(res[0], 5), round(res[1], 5))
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

    # Also check camp/launch photos with wildly off-stop EXIF GPS (> 4.5 km from camp/launch harbor)
    for p in photos_out:
        if p.get("phase") not in ("camp", "launch") or p.get("locSource") != "exif":
            continue
        day_info = days_by_id.get(p["dayId"])
        if not day_info:
            continue
        stop = day_info["fromStop"] if p["phase"] == "launch" else day_info["toStop"]
        if not stop:
            continue
        d_stop = haversine_m(p["lat"], p["lon"], stop["lat"], stop["lon"])
        if d_stop > 4500.0:
            old_lat, old_lon = p["lat"], p["lon"]
            p["lat"], p["lon"] = round(stop["lat"], 5), round(stop["lon"], 5)
            p["locSource"] = "stop-exif-repaired"
            repaired += 1
            print(
                f"  [Camp EXIF outlier repaired] {p['file']}: "
                f"({old_lat:.5f}, {old_lon:.5f}) was {d_stop:.0f}m from {stop['shortName']} "
                f"-> snapped to ({p['lat']:.5f}, {p['lon']:.5f})"
            )
    return repaired


def parse_google_contributors(album_meta):
    """Extract contributor_id -> firstName mapping from Google Photos AF_initDataCallback data[3]."""
    contributors = {}

    def walk(node):
        if not isinstance(node, list):
            return
        # Shape observed in Google Photos shared album JSON:
        # ["AF1Qip...", "<gaiaId>", ..., ["Full Name", 1, null, "FirstName"], ...]
        if (
            len(node) >= 12
            and isinstance(node[0], str)
            and node[0].startswith("AF1Qip")
            and isinstance(node[11], list)
            and node[11]
            and isinstance(node[11][0], str)
        ):
            first = (
                node[11][3]
                if len(node[11]) > 3 and isinstance(node[11][3], str) and node[11][3].strip()
                else extract_first_name(node[11][0])
            )
            if first:
                contributors[node[0]] = first.strip()
        for child in node:
            if isinstance(child, list):
                walk(child)

    walk(album_meta)
    return contributors


def fetch_album_items(album_url):
    req = urllib.request.Request(album_url, headers={"User-Agent": USER_AGENT})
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
                contributors = parse_google_contributors(data[3]) if len(data) > 3 else {}
                items = []
                for raw_item in data[1]:
                    uploader_first = None
                    if len(raw_item) > 6 and isinstance(raw_item[6], list):
                        for cid in raw_item[6]:
                            if isinstance(cid, str) and cid in contributors:
                                uploader_first = contributors[cid]
                                break
                    items.append({
                        "raw": raw_item,
                        "googleContributor": uploader_first,
                        "albumContributorCount": len(contributors),
                    })
                return items
    raise RuntimeError(f"Could not locate photo list in shared Google Photos album HTML: {album_url}")


def extract_exif_xmp_author(raw_bytes, exif):
    """Extract photographer first name from EXIF Artist/CameraOwnerName/XPAuthor or XMP creator."""
    if exif:
        for tid in (315, 40093):  # Artist, XPAuthor
            val = exif.get(tid)
            if isinstance(val, bytes):
                val = val.decode("utf-16le", errors="ignore").rstrip("\x00")
            first = extract_first_name(str(val or ""))
            if first:
                return first
        try:
            sub = exif.get_ifd(34665)
            owner = extract_first_name(str(sub.get(42032) or ""))  # CameraOwnerName
            if owner:
                return owner
        except Exception:
            pass
    xs = raw_bytes.find(b"<x:xmpmeta")
    if xs != -1:
        xe = raw_bytes.find(b"</x:xmpmeta>", xs)
        if xe != -1:
            xmp = raw_bytes[xs : xe + 12].decode("utf-8", errors="replace")
            for pat in (r"<dc:creator[^>]*>.*?<rdf:li[^>]*>([^<]+)</rdf:li>", r"Iptc4xmpCore:Creator[^>]*>([^<]+)<"):
                m = re.search(pat, xmp, re.S)
                if m:
                    first = extract_first_name(m.group(1))
                    if first:
                        return first
    return None


def process_one(idx, entry):
    item = entry["raw"] if isinstance(entry, dict) and "raw" in entry else entry
    google_contributor = entry.get("googleContributor") if isinstance(entry, dict) else None
    album_contrib_count = entry.get("albumContributorCount", 0) if isinstance(entry, dict) else 0
    photo_key = item[0]
    base_url = item[1][0]
    album_ts = int(round(item[2] / 1000.0))
    # Download original (=d) so we can read true EXIF GPS & orientation cleanly
    req = urllib.request.Request(base_url + "=d", headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            ctype = (resp.headers.get("Content-Type") or "").lower()
            if ctype.startswith("video/"):
                return {"skipped": "video", "epoch": album_ts, "albumKey": photo_key}
            raw = resp.read()
        im = Image.open(io.BytesIO(raw))
        im.load()
    except Exception as exc:
        return {"skipped": f"unreadable ({type(exc).__name__})", "epoch": album_ts, "albumKey": photo_key}

    exif = im.getexif()
    gps_lat = None
    gps_lon = None
    camera = None
    exif_author = extract_exif_xmp_author(raw, exif)
    if exif:
        make = str(exif.get(271) or "").strip()
        model = str(exif.get(272) or "").strip()
        camera = f"{make} {model}".strip() or None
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
    phash = compute_perceptual_hash(im)

    buf = io.BytesIO()
    im.save(buf, format="WEBP", quality=WEBP_QUALITY, method=5)
    webp_bytes = buf.getvalue()
    digest = hashlib.sha256(webp_bytes).hexdigest()[:8]

    dt_pdt = datetime.fromtimestamp(album_ts, tz=PDT)
    day_id = dt_pdt.strftime("%Y-%m-%d")
    time_slug = dt_pdt.strftime("%H%M%S")
    filename = f"{day_id}_{time_slug}_{digest}.webp"

    return {
        "idx": idx,
        "id": f"p-{digest}",
        "albumKey": photo_key,
        "file": filename,
        "webpBytes": webp_bytes,
        "phash": phash,
        "bytes": len(webp_bytes),
        "width": w,
        "height": h,
        "dayId": day_id,
        "epoch": album_ts,
        "exifLat": gps_lat,
        "exifLon": gps_lon,
        "camera": camera,
        "exifAuthor": exif_author,
        "googleContributor": google_contributor,
        "albumContributorCount": album_contrib_count,
    }


def build_photo_record(r, days_by_id):
    day_info = days_by_id.get(r["dayId"])
    if not day_info:
        return None
    day_meta = day_info["meta"]
    epoch = r["epoch"]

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

    owner = r.get("owner")
    track_pos = resolve_fleet_track_pos(day_info, trigger_epoch, owner_first_name=owner)
    if r["exifLat"] is not None and r["exifLon"] is not None:
        lat, lon = r["exifLat"], r["exifLon"]
        loc_source = "exif"
    elif phase == "water" and track_pos:
        lat, lon = track_pos
        loc_source = "track"
    elif fallback_stop:
        lat, lon = round(fallback_stop["lat"], 5), round(fallback_stop["lon"], 5)
        loc_source = "stop"
    elif track_pos:
        lat, lon = track_pos
        loc_source = "track"
    else:
        return None

    rec = {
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
    }
    if r.get("camera"):
        rec["camera"] = r["camera"]
    if owner:
        rec["owner"] = owner
    return rec


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--recompute",
        action="store_true",
        help="Re-run EXIF-vs-GPX outlier sanitization and category sync on existing data/photos.json.",
    )
    parser.add_argument(
        "--merge-album",
        default=None,
        help="Incrementally download, deduplicate, and merge a new shared Google Photos album URL into existing data/photos.json.",
    )
    args = parser.parse_args()

    catalog, days_by_id = load_decoded_day_tracks()

    if args.recompute:
        payload = json.loads(OUT_META_PATH.read_text(encoding="utf-8"))
        photos_out = payload.get("photos", [])
        apply_saved_authors(photos_out)
        # Re-interpolate non-EXIF underway photos onto the matched owner's track when owner is known
        for p in photos_out:
            if p.get("phase") == "water" and p.get("locSource") == "track" and p.get("owner"):
                day_info = days_by_id.get(p["dayId"])
                if day_info:
                    pos = resolve_fleet_track_pos(day_info, p["triggerEpoch"], owner_first_name=p["owner"])
                    if pos:
                        p["lat"], p["lon"] = pos
        repaired = sanitize_underway_exif_outliers(photos_out, days_by_id)
        apply_saved_categories(photos_out)
        photos_out.sort(key=lambda p: (p["epoch"], p["id"]))
        OUT_META_PATH.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Recomputed {len(photos_out)} photos in {OUT_META_PATH.relative_to(ROOT)} ({repaired} EXIF outliers repaired).")
        return 0

    OUT_PHOTOS_DIR.mkdir(parents=True, exist_ok=True)
    photos_out = []
    existing_hashes = []  # list of (photo_dict, phash)
    source_albums = list(ALBUM_URLS)

    if args.merge_album:
        if OUT_META_PATH.is_file():
            old_payload = json.loads(OUT_META_PATH.read_text(encoding="utf-8"))
            photos_out = list(old_payload.get("photos", []))
            old_albums = old_payload.get("sourceAlbums") or ([old_payload["sourceAlbum"]] if old_payload.get("sourceAlbum") else [])
            source_albums = list(old_albums)
            if args.merge_album not in source_albums:
                source_albums.append(args.merge_album)
            for p in photos_out:
                img_path = OUT_PHOTOS_DIR / p["file"]
                if img_path.is_file():
                    with Image.open(img_path) as im:
                        existing_hashes.append((p, compute_perceptual_hash(im)))
        target_albums = [args.merge_album]
        print(f"Loaded {len(photos_out)} existing photos for perceptual deduplication.")
    else:
        for old in OUT_PHOTOS_DIR.glob("*.webp"):
            old.unlink()
        target_albums = list(ALBUM_URLS)

    all_items = []
    for url in target_albums:
        items = fetch_album_items(url)
        print(f"Fetched {len(items)} items from {url}")
        all_items.extend(items)

    print(f"Downloading & processing {len(all_items)} items into {MAX_EDGE_PX}px WebP...")
    results = []
    skipped_videos = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
        futs = [pool.submit(process_one, idx, it) for idx, it in enumerate(all_items)]
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res.get("skipped"):
                skipped_videos += 1
                continue
            results.append(res)

    results.sort(key=lambda r: (r["epoch"], r["id"]))
    distinct_cameras = {r["camera"] for r in results if r.get("camera")}
    for r in results:
        # Prefer explicit EXIF/XMP author; only trust Google Photos uploader name when the shared
        # album genuinely has multiple contributors OR all photos came from a single camera device
        # (prevents a single-uploader re-shared album from stamping one person onto everyone's phones).
        if r.get("exifAuthor"):
            r["owner"] = r["exifAuthor"]
        elif r.get("googleContributor") and (r.get("albumContributorCount", 0) >= 2 or len(distinct_cameras) <= 1):
            r["owner"] = r["googleContributor"]
    print(f"Decoded {len(results)} still photos (skipped {skipped_videos} video/unreadable items).")

    dup_count = 0
    exif_upgraded = 0
    out_of_dates = []
    near_misses = []
    added_count = 0

    for r in results:
        if r["dayId"] not in days_by_id:
            dt_str = datetime.fromtimestamp(r["epoch"], tz=PDT).strftime("%Y-%m-%d %H:%M:%S PDT")
            out_of_dates.append((r["file"], dt_str, r["exifLat"], r["exifLon"]))
            continue

        # Check exact hash or perceptual similarity against existing + already-accepted photos
        matched = None
        best_dist = 999
        for ep, eh in existing_hashes:
            if ep["id"] == r["id"]:
                matched = (ep, 0)
                best_dist = 0
                break
            d = phash_distance(eh, r["phash"])
            dt = abs(ep["epoch"] - r["epoch"])
            if d < best_dist:
                best_dist = d
            if d <= 10 or (d <= 18 and dt <= 5):
                matched = (ep, d)
                break
            if d <= 22 and dt <= 120:
                near_misses.append((r["file"], ep["file"], d, dt))

        if matched is not None:
            ep, d = matched
            dup_count += 1
            # Upgrade existing track-interpolated photo if the duplicate carries valid EXIF GPS!
            if ep.get("locSource") != "exif" and r["exifLat"] is not None and r["exifLon"] is not None:
                ep["lat"] = r["exifLat"]
                ep["lon"] = r["exifLon"]
                ep["locSource"] = "exif"
                exif_upgraded += 1
            continue

        rec = build_photo_record(r, days_by_id)
        if not rec:
            continue
        (OUT_PHOTOS_DIR / r["file"]).write_bytes(r["webpBytes"])
        photos_out.append(rec)
        existing_hashes.append((rec, r["phash"]))
        added_count += 1

    photos_out.sort(key=lambda p: (p["epoch"], p["id"]))
    apply_saved_authors(photos_out)
    repaired = sanitize_underway_exif_outliers(photos_out, days_by_id)
    apply_saved_categories(photos_out)

    print(f"\nMerge summary: +{added_count} new unique photos | {dup_count} duplicates skipped ({exif_upgraded} upgraded with EXIF GPS) | {repaired} GPS outliers repaired")
    if out_of_dates:
        print(f"Skipped {len(out_of_dates)} outside-voyage-dates photos:")
        for fn, ts, la, lo in out_of_dates:
            print(f"  {fn} ({ts}) exif=({la}, {lo})")
    if near_misses:
        print(f"Near-miss pairs kept as distinct ({len(near_misses)}):")
        for f1, f2, d, dt in near_misses[:20]:
            print(f"  {f1} vs {f2}: phash_dist={d}/128, dt={dt}s")

    total_kb = sum(p["bytes"] for p in photos_out) / 1024.0
    print(f"\nTotal library: {len(photos_out)} WebP photos ({total_kb/1024:.2f} MB total, avg {total_kb/max(1,len(photos_out)):.1f} KB/photo)")
    for day in catalog["days"]:
        d_photos = [p for p in photos_out if p["dayId"] == day["id"]]
        water = sum(1 for p in d_photos if p["phase"] == "water")
        launch = sum(1 for p in d_photos if p["phase"] == "launch")
        camp = sum(1 for p in d_photos if p["phase"] == "camp")
        print(f"  Day {day['dayNumber']} ({day['id']}): {len(d_photos):2d} photos (water={water}, launch={launch}, camp={camp})")

    OUT_META_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": 1,
        "sourceAlbums": source_albums,
        "photos": photos_out,
    }
    OUT_META_PATH.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"\nWrote {OUT_META_PATH.relative_to(ROOT)}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
