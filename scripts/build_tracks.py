#!/usr/bin/env python3
"""Precompile raw GPX tracks into compact, quantized, content-hashed JSON bundles for Cloudflare Pages."""

import argparse
import hashlib
import json
import math
import re
import sys
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TRIP_PATH = ROOT / "trip.json"
BY_DATE_DIR = ROOT / "by-date"
WIND_SOURCE_PATH = ROOT / "data" / "wind-observations.json"
TIDES_SOURCE_PATH = ROOT / "data" / "tide-currents.json"
PHOTOS_SOURCE_PATH = ROOT / "data" / "photos.json"
OUT_DATA_DIR = ROOT / "public" / "data"
OUT_DAYS_DIR = OUT_DATA_DIR / "days"

DATE_FOLDER_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")
COORD_SCALE = 100_000  # 1e-5 degrees (~1.1 m at 47.5N)
EARTH_RADIUS_METERS = 6_371_000.0
METERS_PER_NM = 1852.0
MPS_TO_KNOTS = 1.9438444924406

# GPS spike clamping thresholds (aligned with original app.js behavior)
GPS_SPIKE_MAX_SPEED_MPS = 30.0
GPS_SPIKE_RETURN_DIST_M = 100.0
GPS_SPIKE_MIN_EXCURSION_M = 500.0
GPS_SPIKE_LOOKAHEAD = 60

# Moving/launch/incomplete heuristics
MOVING_MIN_KNOTS = 0.5
MOVING_MAX_GAP_SECONDS = 120.0
LAUNCH_DEPARTURE_METERS = 150.0
INCOMPLETE_DEST_THRESHOLD_KM = 1.5
SPEED_WINDOW_SECONDS = 10.0


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def parse_iso_timestamp(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None or dt.utcoffset() is None:
        return None
    return dt.timestamp()


def distance_meters(lat1, lon1, lat2, lon2):
    r = math.pi / 180.0
    dlat = (lat2 - lat1) * r
    dlon = (lon2 - lon1) * r
    a = (
        math.sin(dlat / 2.0) ** 2
        + math.cos(lat1 * r) * math.cos(lat2 * r) * math.sin(dlon / 2.0) ** 2
    )
    return EARTH_RADIUS_METERS * 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def parse_gpx(path):
    """Parse GPX track points including optional heart-rate extension values (30-230 bpm)."""
    root = ET.parse(path).getroot()
    if local_name(root.tag) != "gpx":
        raise ValueError(f"{path.name}: root element is not <gpx>")

    points = []
    for el in root.iter():
        if local_name(el.tag) != "trkpt":
            continue
        lat = float(el.attrib["lat"])
        lon = float(el.attrib["lon"])
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            raise ValueError(f"{path.name}: invalid coordinate ({lat}, {lon})")
        time_el = next((c for c in el if local_name(c.tag) == "time"), None)
        ts = parse_iso_timestamp(time_el.text) if time_el is not None else None
        if time_el is not None and ts is None:
            raise ValueError(f"{path.name}: invalid timestamp {time_el.text!r}")
        hr_val = None
        for sub in el.iter():
            if local_name(sub.tag) == "hr" and sub.text:
                raw_hr = sub.text.strip()
                if raw_hr.isdigit():
                    parsed_hr = int(raw_hr)
                    if 30 <= parsed_hr <= 230:
                        hr_val = parsed_hr
                        break
        points.append([lat, lon, ts, hr_val])

    if len(points) < 2:
        raise ValueError(f"{path.name}: fewer than 2 track points")

    timed_count = sum(1 for p in points if p[2] is not None)
    if timed_count not in (0, len(points)):
        raise ValueError(f"{path.name}: mixed timed and untimed track points")

    has_timestamps = timed_count == len(points)
    if has_timestamps:
        for i in range(1, len(points)):
            if points[i][2] < points[i - 1][2]:
                raise ValueError(f"{path.name}: non-chronological timestamp at point {i + 1}")
        if points[-1][2] <= points[0][2]:
            raise ValueError(f"{path.name}: timestamps must span positive duration")

    return points, has_timestamps


def estimate_untimed_points(points, start_epoch, duration_seconds):
    cumulative = [0.0]
    for i in range(1, len(points)):
        cumulative.append(
            cumulative[-1] + distance_meters(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1])
        )
    total = cumulative[-1]
    n = len(points) - 1
    for i, pt in enumerate(points):
        frac = (cumulative[i] / total) if total > 0 else (i / n)
        pt[2] = start_epoch + duration_seconds * frac


def clamp_gps_spikes(points):
    """Hold position at prior anchor when an impossible speed excursion returns within 100 m."""
    holds = 0
    i = 1
    n = len(points)
    while i < n - 1:
        prev = points[i - 1]
        curr = points[i]
        dt = curr[2] - prev[2]
        if dt > 0 and distance_meters(prev[0], prev[1], curr[0], curr[1]) / dt > GPS_SPIKE_MAX_SPEED_MPS:
            start_idx = i - 1
            max_dev = 0.0
            end_idx = -1
            look_end = min(n - 1, i + GPS_SPIKE_LOOKAHEAD)
            for cand in range(i, look_end + 1):
                dev = distance_meters(points[start_idx][0], points[start_idx][1], points[cand][0], points[cand][1])
                if dev > max_dev:
                    max_dev = dev
                if cand > i and max_dev >= GPS_SPIKE_MIN_EXCURSION_M and dev <= GPS_SPIKE_RETURN_DIST_M:
                    end_idx = cand
                    break
            if end_idx >= 0:
                anchor_lat, anchor_lon = points[start_idx][0], points[start_idx][1]
                for c in range(start_idx + 1, end_idx):
                    points[c][0] = anchor_lat
                    points[c][1] = anchor_lon
                holds += 1
                i = end_idx + 1
                continue
        i += 1
    return holds


def simplify_time_sync_rdp(points, tolerance_meters):
    """Iterative time-synchronized Ramer-Douglas-Peucker simplification preserving spatiotemporal accuracy."""
    n = len(points)
    if tolerance_meters <= 0.0 or n <= 2:
        return list(points)

    # Local equirectangular projection around track midpoint for fast exact-meter error checks
    mid_lat = sum(p[0] for p in points) / n
    meters_per_lat = 111_132.0
    meters_per_lon = 111_320.0 * math.cos(math.radians(mid_lat))

    xs = [p[1] * meters_per_lon for p in points]
    ys = [p[0] * meters_per_lat for p in points]
    ts = [p[2] for p in points]

    tol_sq = tolerance_meters * tolerance_meters
    keep = bytearray(n)
    keep[0] = 1
    keep[n - 1] = 1

    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a <= 1:
            continue
        xa, ya, ta = xs[a], ys[a], ts[a]
        xb, yb, tb = xs[b], ys[b], ts[b]
        dt_span = tb - ta
        dx = xb - xa
        dy = yb - ya

        max_err_sq = -1.0
        split_idx = -1
        for k in range(a + 1, b):
            if dt_span > 0.0:
                frac = (ts[k] - ta) / dt_span
            else:
                frac = (k - a) / (b - a)
            ex = xs[k] - (xa + frac * dx)
            ey = ys[k] - (ya + frac * dy)
            err_sq = ex * ex + ey * ey
            if err_sq > max_err_sq:
                max_err_sq = err_sq
                split_idx = k

        if max_err_sq > tol_sq and split_idx != -1:
            keep[split_idx] = 1
            stack.append((a, split_idx))
            stack.append((split_idx, b))

    return [points[i] for i in range(n) if keep[i]]


def encode_delta_track(points):
    """Quantize coordinates (1e-5 deg) and integer timestamps into delta-encoded integer arrays."""
    t0 = int(round(points[0][2]))
    lat_q = [int(round(p[0] * COORD_SCALE)) for p in points]
    lon_q = [int(round(p[1] * COORD_SCALE)) for p in points]
    ts_i = [int(round(p[2])) for p in points]

    # Ensure non-decreasing integer timestamps after rounding
    for i in range(1, len(ts_i)):
        if ts_i[i] < ts_i[i - 1]:
            ts_i[i] = ts_i[i - 1]

    dlat = [lat_q[0]] + [lat_q[i] - lat_q[i - 1] for i in range(1, len(lat_q))]
    dlon = [lon_q[0]] + [lon_q[i] - lon_q[i - 1] for i in range(1, len(lon_q))]
    dt = [0] + [ts_i[i] - ts_i[i - 1] for i in range(1, len(ts_i))]

    payload = {
        "scale": COORD_SCALE,
        "t0": t0,
        "lat": dlat,
        "lon": dlon,
        "dt": dt,
    }
    hrs = [(p[3] if len(p) > 3 and p[3] is not None else 0) for p in points]
    if any(h > 0 for h in hrs):
        payload["hr"] = hrs
    return payload


def compute_track_stats(points, dest_stop):
    """Compute accurate nautical voyage statistics from cleaned full-resolution points."""
    total_m = 0.0
    moving_s = 0.0
    cum_m = [0.0]
    for i in range(1, len(points)):
        seg_m = distance_meters(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1])
        seg_dt = points[i][2] - points[i - 1][2]
        total_m += seg_m
        cum_m.append(total_m)
        if 0.0 < seg_dt <= MOVING_MAX_GAP_SECONDS:
            if (seg_m / seg_dt) * MPS_TO_KNOTS >= MOVING_MIN_KNOTS:
                moving_s += seg_dt

    # Robust 10-second rolling window max speed to reject single-point GPS spikes
    max_speed_kt = 0.0
    j = 0
    for i in range(1, len(points)):
        while j < i - 1 and (points[i][2] - points[j + 1][2]) >= SPEED_WINDOW_SECONDS:
            j += 1
        win_dt = points[i][2] - points[j][2]
        if SPEED_WINDOW_SECONDS * 0.8 <= win_dt <= MOVING_MAX_GAP_SECONDS:
            win_m = distance_meters(points[j][0], points[j][1], points[i][0], points[i][1])
            spd_kt = (win_m / win_dt) * MPS_TO_KNOTS
            if spd_kt <= 45.0 and spd_kt > max_speed_kt:
                max_speed_kt = spd_kt

    start_epoch = int(round(points[0][2]))
    end_epoch = int(round(points[-1][2]))
    duration_s = max(1, end_epoch - start_epoch)

    # Detect launch departure timestamp (first point > 150 m from start)
    launch_epoch = start_epoch
    s_lat, s_lon = points[0][0], points[0][1]
    for pt in points:
        if distance_meters(s_lat, s_lon, pt[0], pt[1]) >= LAUNCH_DEPARTURE_METERS:
            launch_epoch = int(round(pt[2]))
            break

    dist_nm = total_m / METERS_PER_NM
    dist_km = total_m / 1000.0
    avg_kt = (total_m / duration_s) * MPS_TO_KNOTS
    moving_avg_kt = ((total_m / moving_s) * MPS_TO_KNOTS) if moving_s > 0 else avg_kt

    dest_dist_km = None
    incomplete_note = None
    if dest_stop is not None:
        dest_dist_km = distance_meters(points[-1][0], points[-1][1], dest_stop["lat"], dest_stop["lon"]) / 1000.0
        if dest_dist_km > INCOMPLETE_DEST_THRESHOLD_KM:
            incomplete_note = f"Track ended {dest_dist_km:.1f} km before {dest_stop['shortName']}"

    lats = [p[0] for p in points]
    lons = [p[1] for p in points]
    bounds = [
        [round(min(lats), 5), round(min(lons), 5)],
        [round(max(lats), 5), round(max(lons), 5)],
    ]
    valid_hrs = [p[3] for p in points if len(p) > 3 and p[3] is not None and p[3] > 0]
    has_hr = len(valid_hrs) > 0

    return {
        "rawPoints": len(points),
        "startEpoch": start_epoch,
        "endEpoch": end_epoch,
        "launchEpoch": launch_epoch,
        "durationSeconds": duration_s,
        "movingSeconds": int(round(moving_s)),
        "distanceNm": round(dist_nm, 2),
        "distanceKm": round(dist_km, 2),
        "avgSpeedKt": round(avg_kt, 1),
        "movingAvgSpeedKt": round(moving_avg_kt, 1),
        "maxSpeedKt": round(max_speed_kt, 1),
        "hasHr": has_hr,
        **({"avgHr": int(round(sum(valid_hrs) / len(valid_hrs))), "maxHr": max(valid_hrs)} if has_hr else {}),
        "startCoord": [round(points[0][0], 5), round(points[0][1], 5)],
        "endCoord": [round(points[-1][0], 5), round(points[-1][1], 5)],
        "destDistanceKm": round(dest_dist_km, 2) if dest_dist_km is not None else None,
        "incompleteNote": incomplete_note,
        "bounds": bounds,
    }


def merge_bounds(bounds_list):
    return [
        [min(b[0][0] for b in bounds_list), min(b[0][1] for b in bounds_list)],
        [max(b[1][0] for b in bounds_list), max(b[1][1] for b in bounds_list)],
    ]


def canonical_json(obj):
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def short_hash(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:8]


def encode_wind_payload(source_path):
    """Compile data/wind-observations.json into a compact delta-encoded static JSON bundle."""
    if not source_path.is_file():
        return None, None
    raw = json.loads(source_path.read_text(encoding="utf-8"))
    stations_encoded = []
    for st in raw.get("stations", []):
        obs = st.get("observations", [])
        if not obs:
            continue
        t0 = int(obs[0]["t"])
        dt = []
        speeds = []
        gusts = []
        dirs = []
        prev_t = t0
        for row in obs:
            cur_t = int(row["t"])
            dt.append(cur_t - prev_t)
            prev_t = cur_t
            speeds.append(int(round(float(row["s"]) * 10)))
            gusts.append(int(round(float(row.get("g", 0.0)) * 10)))
            dirs.append(int(row["d"]))
        stations_encoded.append({
            "id": st["id"],
            "name": st["name"],
            "shortName": st.get("shortName", st["name"]),
            "source": st.get("source", ""),
            "kind": st.get("kind", "marine"),
            "lat": round(float(st["lat"]), 4),
            "lon": round(float(st["lon"]), 4),
            "t0": t0,
            "dt": dt,
            "s10": speeds,
            "g10": gusts,
            "d": dirs,
        })
    wind_payload = {
        "schemaVersion": 1,
        "units": raw.get("units", {"speed": "knots", "direction": "degrees_from_true_north"}),
        "stations": stations_encoded,
    }
    wind_text = canonical_json(wind_payload)
    wind_hash = short_hash(wind_text)
    return f"wind.{wind_hash}.json", wind_text


def encode_tides_payload(source_path):
    """Compile data/tide-currents.json into a compact signed-velocity static JSON bundle."""
    if not source_path.is_file():
        return None, None
    raw = json.loads(source_path.read_text(encoding="utf-8"))
    stations_encoded = []
    for st in raw.get("stations", []):
        vels = st.get("velocitiesKt", [])
        if not vels:
            continue
        stations_encoded.append({
            "id": st["id"],
            "name": st["name"],
            "shortName": st.get("shortName", st["name"]),
            "source": st.get("source", "NOAA CO-OPS"),
            "lat": round(float(st["lat"]), 4),
            "lon": round(float(st["lon"]), 4),
            "depthFt": st.get("depthFt"),
            "floodDir": int(st["floodDir"]) % 360,
            "ebbDir": int(st["ebbDir"]) % 360,
            "t0": int(st["t0"]),
            "stepSec": int(st["stepSec"]),
            "v10": [int(round(float(v) * 10)) for v in vels],
        })
    tides_payload = {
        "schemaVersion": 1,
        "units": raw.get("units", {"speed": "knots", "sign": "positive=flood, negative=ebb"}),
        "stations": stations_encoded,
    }
    tides_text = canonical_json(tides_payload)
    tides_hash = short_hash(tides_text)
    return f"tides.{tides_hash}.json", tides_text


def encode_photos_payload(source_path):
    """Compile data/photos.json into a compact content-hashed public/data/photos.<hash>.json manifest."""
    if not source_path.is_file():
        return None, None
    raw = json.loads(source_path.read_text(encoding="utf-8"))
    photos_encoded = []
    for p in raw.get("photos", []):
        entry = {
            "id": p["id"],
            "file": p["file"],
            "dayId": p["dayId"],
            "dayNumber": int(p["dayNumber"]),
            "epoch": int(p["epoch"]),
            "triggerEpoch": int(p["triggerEpoch"]),
            "phase": p["phase"],
            "lat": round(float(p["lat"]), 5),
            "lon": round(float(p["lon"]), 5),
            "width": int(p["width"]),
            "height": int(p["height"]),
        }
        if p.get("cat"):
            entry["cat"] = p["cat"]
        if p.get("owner"):
            entry["owner"] = p["owner"]
        photos_encoded.append(entry)
    photos_payload = {
        "schemaVersion": 1,
        "photos": photos_encoded,
    }
    photos_text = canonical_json(photos_payload)
    photos_hash = short_hash(photos_text)
    return f"photos.{photos_hash}.json", photos_text


def build_payloads(detail_tolerance=3.0, overview_tolerance=80.0):
    trip = json.loads(TRIP_PATH.read_text(encoding="utf-8"))
    stops_by_id = {s["id"]: s for s in trip["stops"]}
    days_meta_by_id = {d["id"]: d for d in trip["days"]}
    palette = trip.get("riderPalette", ["#38d9ff", "#ff6b35", "#ffd166", "#c77dff"])
    rider_overrides = trip.get("riders", {})

    # Discover dated folders in chronological order
    date_dirs = sorted(
        p for p in BY_DATE_DIR.iterdir()
        if p.is_dir() and DATE_FOLDER_PATTERN.fullmatch(p.name) and (p / "tracks.json").is_file()
    )
    if not date_dirs:
        raise RuntimeError("No dated folders with tracks.json found under by-date/.")

    riders_registry = {}
    used_colors = {cfg["color"].lower() for cfg in rider_overrides.values() if "color" in cfg}
    palette_idx = 0

    def get_rider_profile(rider_id, name, gear):
        nonlocal palette_idx
        if rider_id not in riders_registry:
            override = rider_overrides.get(rider_id, {})
            color = override.get("color")
            if not color:
                while palette_idx < len(palette) and palette[palette_idx].lower() in used_colors:
                    palette_idx += 1
                color = palette[palette_idx % len(palette)]
                used_colors.add(color.lower())
                palette_idx += 1
            riders_registry[rider_id] = {
                "id": rider_id,
                "name": override.get("name", name),
                "color": color.lower(),
                "gear": gear,
                "hasHr": False,
                "totalDistanceNm": 0.0,
                "totalDurationSeconds": 0,
                "daysCompleted": 0,
            }
        elif gear and not riders_registry[rider_id]["gear"]:
            riders_registry[rider_id]["gear"] = gear
        return riders_registry[rider_id]

    day_bundles = {}
    overview_days = []
    catalog_days = []
    all_bounds = []
    timeline_cursor = 0

    for idx, event_dir in enumerate(date_dirs, start=1):
        day_id = event_dir.name
        manifest = json.loads((event_dir / "tracks.json").read_text(encoding="utf-8"))
        day_meta = days_meta_by_id.get(
            day_id,
            {
                "id": day_id,
                "dayNumber": idx,
                "label": f"Day {idx} - {day_id}",
                "shortLabel": f"Day {idx} · {day_id}",
                "fromStop": None,
                "toStop": None,
            },
        )
        dest_stop = stops_by_id.get(day_meta.get("toStop"))

        day_tracks_detail = []
        day_tracks_overview = []
        day_rider_summaries = []
        day_bounds_list = []

        for entry in manifest["tracks"]:
            rider_id = Path(entry["file"]).stem
            gpx_path = event_dir / entry["file"]
            points, has_timestamps = parse_gpx(gpx_path)
            approximate = False
            if not has_timestamps:
                timing = entry.get("timing")
                if not timing:
                    raise ValueError(f"{day_id}/{entry['file']}: untimed GPX missing timing metadata")
                t_start = parse_iso_timestamp(timing["start"])
                estimate_untimed_points(points, t_start, float(timing["durationSeconds"]))
                approximate = True

            holds = clamp_gps_spikes(points)
            stats = compute_track_stats(points, dest_stop)
            profile = get_rider_profile(rider_id, entry["name"].strip(), entry.get("gear"))
            profile["totalDistanceNm"] = round(profile["totalDistanceNm"] + stats["distanceNm"], 2)
            profile["totalDurationSeconds"] += stats["durationSeconds"]
            profile["daysCompleted"] += 1
            if stats.get("hasHr"):
                profile["hasHr"] = True
                profile["maxHr"] = max(profile.get("maxHr", 0), stats.get("maxHr", 0))

            detail_pts = simplify_time_sync_rdp(points, detail_tolerance)
            overview_pts = simplify_time_sync_rdp(points, overview_tolerance)

            day_bounds_list.append(stats["bounds"])
            all_bounds.append(stats["bounds"])

            summary = {
                "riderId": rider_id,
                "name": profile["name"],
                "color": profile["color"],
                "gear": entry.get("gear") or profile["gear"],
                "approximate": approximate,
                "gpsHolds": holds,
                "keptPoints": len(detail_pts),
                **{k: v for k, v in stats.items() if k != "bounds"},
            }
            day_rider_summaries.append(summary)

            day_tracks_detail.append({
                "riderId": rider_id,
                "approximate": approximate,
                **encode_delta_track(detail_pts),
            })
            day_tracks_overview.append({
                "riderId": rider_id,
                **encode_delta_track(overview_pts),
            })

        day_start = min(s["startEpoch"] for s in day_rider_summaries)
        day_end = max(s["endEpoch"] for s in day_rider_summaries)
        day_span = max(1, day_end - day_start)
        tl_start = timeline_cursor
        tl_end = timeline_cursor + day_span
        timeline_cursor = tl_end

        day_bounds = merge_bounds(day_bounds_list)
        detail_payload = {
            "id": day_id,
            "dayNumber": day_meta["dayNumber"],
            "label": day_meta["label"],
            "shortLabel": day_meta["shortLabel"],
            "fromStop": day_meta.get("fromStop"),
            "toStop": day_meta.get("toStop"),
            "startEpoch": day_start,
            "endEpoch": day_end,
            "bounds": day_bounds,
            "tracks": day_tracks_detail,
        }
        detail_text = canonical_json(detail_payload)
        detail_hash = short_hash(detail_text)
        detail_rel = f"days/{day_id}.{detail_hash}.json"
        day_bundles[detail_rel] = detail_text

        overview_days.append({
            "id": day_id,
            "dayNumber": day_meta["dayNumber"],
            "startEpoch": day_start,
            "endEpoch": day_end,
            "timelineStart": tl_start,
            "timelineEnd": tl_end,
            "tracks": day_tracks_overview,
        })

        catalog_days.append({
            "id": day_id,
            "dayNumber": day_meta["dayNumber"],
            "label": day_meta["label"],
            "shortLabel": day_meta["shortLabel"],
            "fromStop": day_meta.get("fromStop"),
            "toStop": day_meta.get("toStop"),
            "file": detail_rel,
            "bytes": len(detail_text.encode("utf-8")),
            "startEpoch": day_start,
            "endEpoch": day_end,
            "timelineStart": tl_start,
            "timelineEnd": tl_end,
            "bounds": day_bounds,
            "riders": day_rider_summaries,
        })

    overview_payload = {
        "toleranceMeters": overview_tolerance,
        "totalTimelineSeconds": timeline_cursor,
        "days": overview_days,
    }
    overview_text = canonical_json(overview_payload)
    overview_hash = short_hash(overview_text)
    overview_rel = f"overview.{overview_hash}.json"
    wind_rel, wind_text = encode_wind_payload(WIND_SOURCE_PATH)
    tides_rel, tides_text = encode_tides_payload(TIDES_SOURCE_PATH)
    photos_rel, photos_text = encode_photos_payload(PHOTOS_SOURCE_PATH)

    # Order riders: explicit order from trip.json first, then alphabetical
    explicit_order = list(rider_overrides.keys())
    ordered_riders = sorted(
        riders_registry.values(),
        key=lambda r: (explicit_order.index(r["id"]) if r["id"] in explicit_order else 999, r["name"].casefold()),
    )

    catalog = {
        "schemaVersion": 2,
        "title": trip["title"],
        "subtitle": trip["subtitle"],
        "timezone": trip["timezone"],
        "defaultView": trip.get("defaultView", "all"),
        "detailToleranceMeters": detail_tolerance,
        "overviewFile": overview_rel,
        **({"windFile": wind_rel} if wind_rel else {}),
        **({"tidesFile": tides_rel} if tides_rel else {}),
        **({"photosFile": photos_rel} if photos_rel else {}),
        "totalTimelineSeconds": timeline_cursor,
        "bounds": merge_bounds(all_bounds),
        "stops": trip["stops"],
        "riders": ordered_riders,
        "days": catalog_days,
    }
    catalog_text = json.dumps(catalog, indent=2, ensure_ascii=False) + "\n"

    return catalog_text, overview_rel, overview_text, wind_rel, wind_text, tides_rel, tides_text, photos_rel, photos_text, day_bundles


def check_outputs(
    catalog_text,
    overview_rel,
    overview_text,
    wind_rel,
    wind_text,
    tides_rel,
    tides_text,
    photos_rel,
    photos_text,
    day_bundles,
):
    stale = []
    catalog_path = OUT_DATA_DIR / "catalog.json"
    if not catalog_path.is_file() or catalog_path.read_text(encoding="utf-8") != catalog_text:
        stale.append("public/data/catalog.json")

    overview_path = OUT_DATA_DIR / overview_rel
    if not overview_path.is_file() or overview_path.read_text(encoding="utf-8") != overview_text:
        stale.append(f"public/data/{overview_rel}")

    if wind_rel and wind_text is not None:
        wind_path = OUT_DATA_DIR / wind_rel
        if not wind_path.is_file() or wind_path.read_text(encoding="utf-8") != wind_text:
            stale.append(f"public/data/{wind_rel}")

    if tides_rel and tides_text is not None:
        tides_path = OUT_DATA_DIR / tides_rel
        if not tides_path.is_file() or tides_path.read_text(encoding="utf-8") != tides_text:
            stale.append(f"public/data/{tides_rel}")

    if photos_rel and photos_text is not None:
        photos_path = OUT_DATA_DIR / photos_rel
        if not photos_path.is_file() or photos_path.read_text(encoding="utf-8") != photos_text:
            stale.append(f"public/data/{photos_rel}")

    if OUT_DATA_DIR.is_dir():
        extra_overviews = [
            p.name for p in OUT_DATA_DIR.glob("overview.*.json") if p.name != overview_rel
        ]
        for extra in extra_overviews:
            stale.append(f"stale file public/data/{extra}")
        extra_winds = [
            p.name for p in OUT_DATA_DIR.glob("wind.*.json") if p.name != wind_rel
        ]
        for extra in extra_winds:
            stale.append(f"stale file public/data/{extra}")
        extra_tides = [
            p.name for p in OUT_DATA_DIR.glob("tides.*.json") if p.name != tides_rel
        ]
        for extra in extra_tides:
            stale.append(f"stale file public/data/{extra}")
        extra_photos = [
            p.name for p in OUT_DATA_DIR.glob("photos.*.json") if p.name != photos_rel
        ]
        for extra in extra_photos:
            stale.append(f"stale file public/data/{extra}")

    expected_day_files = set()
    for rel, text in day_bundles.items():
        expected_day_files.add(Path(rel).name)
        target = OUT_DATA_DIR / rel
        if not target.is_file() or target.read_text(encoding="utf-8") != text:
            stale.append(f"public/data/{rel}")

    if OUT_DAYS_DIR.is_dir():
        for existing in OUT_DAYS_DIR.glob("*.json"):
            if existing.name not in expected_day_files:
                stale.append(f"stale file public/data/days/{existing.name}")

    return stale


def write_outputs(
    catalog_text,
    overview_rel,
    overview_text,
    wind_rel,
    wind_text,
    tides_rel,
    tides_text,
    photos_rel,
    photos_text,
    day_bundles,
):
    OUT_DAYS_DIR.mkdir(parents=True, exist_ok=True)
    for old in OUT_DATA_DIR.glob("overview.*.json"):
        old.unlink()
    for old in OUT_DATA_DIR.glob("wind.*.json"):
        old.unlink()
    for old in OUT_DATA_DIR.glob("tides.*.json"):
        old.unlink()
    for old in OUT_DATA_DIR.glob("photos.*.json"):
        old.unlink()
    for old in OUT_DAYS_DIR.glob("*.json"):
        old.unlink()

    (OUT_DATA_DIR / "catalog.json").write_text(catalog_text, encoding="utf-8")
    (OUT_DATA_DIR / overview_rel).write_text(overview_text, encoding="utf-8")
    if wind_rel and wind_text is not None:
        (OUT_DATA_DIR / wind_rel).write_text(wind_text, encoding="utf-8")
    if tides_rel and tides_text is not None:
        (OUT_DATA_DIR / tides_rel).write_text(tides_text, encoding="utf-8")
    if photos_rel and photos_text is not None:
        (OUT_DATA_DIR / photos_rel).write_text(photos_text, encoding="utf-8")
    for rel, text in day_bundles.items():
        (OUT_DATA_DIR / rel).write_text(text, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--tolerance",
        type=float,
        default=3.0,
        help="Time-synchronized RDP tolerance in meters for detailed day bundles (0 = lossless). Default: 3.0",
    )
    parser.add_argument(
        "--overview-tolerance",
        type=float,
        default=80.0,
        help="Time-synchronized RDP tolerance in meters for overview bundle. Default: 80.0",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Exit with status 1 if public/data/ is missing or out of date.",
    )
    args = parser.parse_args()

    (
        catalog_text,
        overview_rel,
        overview_text,
        wind_rel,
        wind_text,
        tides_rel,
        tides_text,
        photos_rel,
        photos_text,
        day_bundles,
    ) = build_payloads(
        detail_tolerance=args.tolerance,
        overview_tolerance=args.overview_tolerance,
    )

    if args.check:
        stale = check_outputs(
            catalog_text,
            overview_rel,
            overview_text,
            wind_rel,
            wind_text,
            tides_rel,
            tides_text,
            photos_rel,
            photos_text,
            day_bundles,
        )
        if stale:
            print("build_tracks check failed (run python3 scripts/build_tracks.py):", file=sys.stderr)
            for item in stale:
                print(f"- {item}", file=sys.stderr)
            return 1
        extras = "".join(f" + {rel}" for rel in (wind_rel, tides_rel, photos_rel) if rel)
        print(f"public/data/ is up to date ({len(day_bundles)} day bundles + {overview_rel}{extras}).")
        return 0

    write_outputs(
        catalog_text,
        overview_rel,
        overview_text,
        wind_rel,
        wind_text,
        tides_rel,
        tides_text,
        photos_rel,
        photos_text,
        day_bundles,
    )
    total_detail_kb = sum(len(t.encode("utf-8")) for t in day_bundles.values()) / 1024.0
    overview_kb = len(overview_text.encode("utf-8")) / 1024.0
    wind_kb = len(wind_text.encode("utf-8")) / 1024.0 if wind_text else 0.0
    tides_kb = len(tides_text.encode("utf-8")) / 1024.0 if tides_text else 0.0
    photos_kb = len(photos_text.encode("utf-8")) / 1024.0 if photos_text else 0.0
    catalog_kb = len(catalog_text.encode("utf-8")) / 1024.0
    wind_msg = f", {wind_rel} ({wind_kb:.1f} KB)" if wind_rel else ""
    tides_msg = f", {tides_rel} ({tides_kb:.1f} KB)" if tides_rel else ""
    photos_msg = f", {photos_rel} ({photos_kb:.1f} KB)" if photos_rel else ""
    print(
        f"Built {len(day_bundles)} day bundles ({total_detail_kb:.1f} KB total), "
        f"{overview_rel} ({overview_kb:.1f} KB){wind_msg}{tides_msg}{photos_msg}, and catalog.json ({catalog_kb:.1f} KB)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
