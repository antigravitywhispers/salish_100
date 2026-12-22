#!/usr/bin/env python3
"""
Fetch and cross-validate July 17-24, 2026 Puget Sound harmonic tidal current predictions
from authoritative NOAA CO-OPS ADCP-derived PUG* current prediction stations.

Independently cross-validates flood/ebb sign conventions against NOAA CO-OPS harmonic
water-level tide height predictions (9447130 Seattle & 9444900 Port Townsend) so we verify
that positive Velocity_Major (Flood / Inflow) aligns with rising Puget Sound water levels
and negative Velocity_Major (Ebb / Outflow) aligns with falling water levels.

Writes normalized source predictions to data/tide-currents.json so build_tracks.py can
compile a deterministic, offline-reproducible public/data/tides.<hash>.json bundle.
"""

import json
import math
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT_PATH = ROOT / "data" / "tide-currents.json"

WINDOW_START_EPOCH = int(datetime(2026, 7, 17, 12, 0, 0, tzinfo=timezone.utc).timestamp())
WINDOW_END_EPOCH = int(datetime(2026, 7, 24, 6, 0, 0, tzinfo=timezone.utc).timestamp())
STEP_SECONDS = 1800  # 30-minute NOAA harmonic current predictions
USER_AGENT = "Salish100TrackViewer/2.0 (+https://salish.thomasmanning.dev)"

# Shallowest surface-layer NOAA CO-OPS harmonic current stations along the Salish 100 route
# ordered South -> North from Budd Inlet (Olympia) to Point Wilson (Port Townsend).
TIDE_STATIONS = [
    {
        "id": "PUG1540",
        "bin": 10,
        "name": "Budd Inlet Entrance",
        "shortName": "Budd Inlet",
        "lat": 47.1402,
        "lon": -122.9215,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1539",
        "bin": 12,
        "name": "Dana Passage",
        "shortName": "Dana Passage",
        "lat": 47.1631,
        "lon": -122.8681,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1537",
        "bin": 20,
        "name": "Drayton Passage",
        "shortName": "Drayton Pass",
        "lat": 47.1726,
        "lon": -122.7415,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1535",
        "bin": 16,
        "name": "Balch Passage, NE of Eagle Island",
        "shortName": "Balch Passage",
        "lat": 47.1906,
        "lon": -122.6916,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1529",
        "bin": 11,
        "name": "Hale Passage, East end",
        "shortName": "Hale Passage",
        "lat": 47.2479,
        "lon": -122.5956,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1527",
        "bin": 19,
        "name": "The Narrows, 0.3 mi N of Bridge",
        "shortName": "Tacoma Narrows",
        "lat": 47.2743,
        "lon": -122.5453,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1523",
        "bin": 14,
        "name": "Gig Harbor Entrance",
        "shortName": "Gig Harbor",
        "lat": 47.3242,
        "lon": -122.5719,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1519",
        "bin": 18,
        "name": "Colvos Passage, Point Richmond",
        "shortName": "Colvos Pass S",
        "lat": 47.3766,
        "lon": -122.5287,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1518",
        "bin": 19,
        "name": "Colvos Passage, Anderson Point",
        "shortName": "Colvos Pass N",
        "lat": 47.4394,
        "lon": -122.5258,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1517",
        "bin": 21,
        "name": "Blake Island, South of",
        "shortName": "Blake Island",
        "lat": 47.5203,
        "lon": -122.4879,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1516",
        "bin": 17,
        "name": "Alki Point, West of",
        "shortName": "Alki Point",
        "lat": 47.5761,
        "lon": -122.4278,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1515",
        "bin": 15,
        "name": "West Point, West of",
        "shortName": "West Point",
        "lat": 47.6621,
        "lon": -122.4417,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1509",
        "bin": 9,
        "name": "Point Jefferson, East of",
        "shortName": "Pt Jefferson",
        "lat": 47.7445,
        "lon": -122.4680,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1503",
        "bin": 34,
        "name": "Edmonds / Apple Cove",
        "shortName": "Kingston Sound",
        "lat": 47.8071,
        "lon": -122.4441,
        "refGauge": "9447130",
    },
    {
        "id": "PUG1607",
        "bin": 33,
        "name": "Point No Point, 2.1 mi E of",
        "shortName": "Point No Point",
        "lat": 47.9189,
        "lon": -122.4841,
        "refGauge": "9444900",
    },
    {
        "id": "PUG1608",
        "bin": 35,
        "name": "Hood Canal Entrance, Foulweather Bluff",
        "shortName": "Foulweather",
        "lat": 47.9284,
        "lon": -122.6388,
        "refGauge": "9444900",
    },
    {
        "id": "PUG1614",
        "bin": 7,
        "name": "Port Townsend Canal",
        "shortName": "PT Canal",
        "lat": 48.0325,
        "lon": -122.7326,
        "refGauge": "9444900",
    },
    {
        "id": "PUG1619",
        "bin": 46,
        "name": "Marrowstone Point, 0.8 mi NE of",
        "shortName": "Marrowstone Pt",
        "lat": 48.1063,
        "lon": -122.6725,
        "refGauge": "9444900",
    },
    {
        "id": "PUG1623",
        "bin": 45,
        "name": "Point Wilson, 0.6 mi NE of",
        "shortName": "Point Wilson",
        "lat": 48.1501,
        "lon": -122.7454,
        "refGauge": "9444900",
    },
]


def http_get_json(url, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_water_level_dhdt(gauge_id):
    """Fetch 30-min NOAA water-level predictions and return {epoch: dh/dt (ft/hr)}."""
    url = (
        "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter"
        f"?product=predictions&station={gauge_id}&datum=MLLW"
        "&begin_date=20260717&end_date=20260724&time_zone=gmt&units=english&interval=30&format=json"
    )
    payload = http_get_json(url)
    preds = payload.get("predictions", [])
    if not preds:
        raise RuntimeError(f"No tide height predictions for {gauge_id}: {payload.get('error')}")
    series = []
    for item in preds:
        ts = int(datetime.strptime(item["t"], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).timestamp())
        series.append((ts, float(item["v"])))
    dhdt = {}
    for i in range(1, len(series) - 1):
        t_prev, v_prev = series[i - 1]
        t_cur, _ = series[i]
        t_next, v_next = series[i + 1]
        dt_hr = (t_next - t_prev) / 3600.0
        if dt_hr > 0:
            dhdt[t_cur] = (v_next - v_prev) / dt_hr
    return dhdt


def pearson_corr(xs, ys):
    n = len(xs)
    if n < 10:
        return 0.0
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    denx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    deny = math.sqrt(sum((y - my) ** 2 for y in ys))
    if denx <= 1e-9 or deny <= 1e-9:
        return 0.0
    return num / (denx * deny)


def fetch_current_station(cfg):
    url = (
        "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter"
        f"?product=currents_predictions&station={cfg['id']}&bin={cfg['bin']}"
        "&begin_date=20260717&end_date=20260724&time_zone=gmt&units=english&interval=30&format=json"
    )
    payload = http_get_json(url)
    cp = payload.get("current_predictions", {}).get("cp")
    if not cp:
        raise RuntimeError(f"NOAA CO-OPS {cfg['id']} bin={cfg['bin']} returned no cp: {payload.get('error')}")

    by_ts = {}
    flood_dir = None
    ebb_dir = None
    depth_ft = None
    for item in cp:
        ts = int(datetime.strptime(item["Time"], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).timestamp())
        if not (WINDOW_START_EPOCH <= ts <= WINDOW_END_EPOCH):
            continue
        vel = round(float(item["Velocity_Major"]), 2)
        if not (-12.0 <= vel <= 12.0):
            raise RuntimeError(f"{cfg['id']} implausible velocity {vel} kt at {item['Time']}")
        if flood_dir is None:
            flood_dir = int(round(float(item["meanFloodDir"]))) % 360
        if ebb_dir is None:
            ebb_dir = int(round(float(item["meanEbbDir"]))) % 360
        if depth_ft is None and item.get("Depth") not in (None, ""):
            depth_ft = round(float(item["Depth"]), 1)
        by_ts[ts] = vel

    sorted_ts = sorted(by_ts)
    if len(sorted_ts) < 300:
        raise RuntimeError(f"{cfg['id']} too few predictions ({len(sorted_ts)})")
    # Verify strictly regular 30-minute step spacing across the full voyage window
    for i in range(1, len(sorted_ts)):
        if sorted_ts[i] - sorted_ts[i - 1] != STEP_SECONDS:
            raise RuntimeError(f"{cfg['id']} irregular step {sorted_ts[i] - sorted_ts[i - 1]}s at idx {i}")

    return {
        "id": cfg["id"],
        "bin": cfg["bin"],
        "name": cfg["name"],
        "shortName": cfg["shortName"],
        "source": "NOAA CO-OPS",
        "lat": cfg["lat"],
        "lon": cfg["lon"],
        "depthFt": depth_ft,
        "floodDir": flood_dir,
        "ebbDir": ebb_dir,
        "t0": sorted_ts[0],
        "stepSec": STEP_SECONDS,
        "velocitiesKt": [by_ts[t] for t in sorted_ts],
        "refGauge": cfg["refGauge"],
    }


def main():
    print("Fetching independent NOAA CO-OPS water-level tide height predictions for cross-validation...")
    ref_dhdt = {
        "9447130": fetch_water_level_dhdt("9447130"),  # Seattle
        "9444900": fetch_water_level_dhdt("9444900"),  # Port Townsend
    }

    stations_out = []
    for cfg in TIDE_STATIONS:
        st = fetch_current_station(cfg)
        dhdt_map = ref_dhdt[st["refGauge"]]

        # Cross-validate against independent tide-height derivative dh/dt across lags -90..+90 min
        best_r = -2.0
        best_lag_min = 0
        for lag_min in (-90, -60, -30, 0, 30, 60, 90):
            xs, ys = [], []
            for idx, v in enumerate(st["velocitiesKt"]):
                t_cur = st["t0"] + idx * st["stepSec"]
                rate = dhdt_map.get(t_cur + lag_min * 60)
                if rate is not None:
                    xs.append(v)
                    ys.append(rate)
            r = pearson_corr(xs, ys)
            if r > best_r:
                best_r = r
                best_lag_min = lag_min

        max_flood = max(st["velocitiesKt"])
        max_ebb = min(st["velocitiesKt"])
        print(
            f"[CO-OPS] {st['id']} bin={st['bin']:2d} ({st['shortName']:15s}) "
            f"depth={st['depthFt'] or 0:4.0f}ft flood={st['floodDir']:3d}° (+{max_flood:4.2f}kt) "
            f"ebb={st['ebbDir']:3d}° ({max_ebb:5.2f}kt) | dh/dt r={best_r:+.2f} (lag {best_lag_min:+3d}m)"
        )
        # Note: Every primary tidal channel should correlate positively with rising Puget Sound water level
        # (positive Velocity_Major = flood/inflow). Flag anything inverted or broken!
        if best_r < 0.45:
            print(f"  [WARN] Low correlation on {st['id']} (r={best_r:.2f}); verify local eddy/canal dynamics!")

        stations_out.append({k: v for k, v in st.items() if k != "refGauge"})

    # Sort South -> North
    stations_out.sort(key=lambda s: s["lat"])

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": 1,
        "windowStart": WINDOW_START_EPOCH,
        "windowEnd": WINDOW_END_EPOCH,
        "units": {
            "speed": "knots",
            "sign": "positive=flood(inflow), negative=ebb(outflow)",
            "direction": "degrees_toward_true_north",
        },
        "stations": stations_out,
    }
    OUT_PATH.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n", encoding="utf-8")
    kb = OUT_PATH.stat().st_size / 1024.0
    print(f"\nWrote {OUT_PATH.relative_to(ROOT)} ({len(stations_out)} stations, {kb:.1f} KB raw JSON).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
