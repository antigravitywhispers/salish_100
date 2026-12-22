#!/usr/bin/env python3
"""
Fetch and cross-validate historical July 17-24, 2026 Puget Sound wind sensor observations
from authoritative NOAA CO-OPS, NOAA NDBC/UW ORCA, and NOAA NCEI GHCNh archives.

Writes normalized source observations to data/wind-observations.json so build_tracks.py
can compile a deterministic, offline-reproducible public/data/wind.<hash>.json bundle.
"""

import csv
import gzip
import io
import json
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT_PATH = ROOT / "data" / "wind-observations.json"

WINDOW_START_EPOCH = int(datetime(2026, 7, 17, 12, 0, 0, tzinfo=timezone.utc).timestamp())
WINDOW_END_EPOCH = int(datetime(2026, 7, 24, 6, 0, 0, tzinfo=timezone.utc).timestamp())
MPS_TO_KNOTS = 1.9438444924406
USER_AGENT = "Salish100TrackViewer/2.0 (+https://salish.thomasmanning.dev)"

COOPS_STATIONS = [
    {
        "id": "9446482",
        "name": "Tacoma MET",
        "shortName": "Tacoma MET",
        "source": "NOAA CO-OPS",
        "kind": "marine",
        "lat": 47.2758,
        "lon": -122.4178,
        "stride": 2,  # 6-min -> 12-min cadence (high resolution, compact bundle)
    },
    {
        "id": "9445958",
        "name": "Bremerton",
        "shortName": "Bremerton",
        "source": "NOAA CO-OPS",
        "kind": "marine",
        "lat": 47.5617,
        "lon": -122.6230,
        "stride": 2,
    },
    {
        "id": "9444900",
        "name": "Port Townsend",
        "shortName": "Port Townsend",
        "source": "NOAA CO-OPS",
        "kind": "marine",
        "lat": 48.1112,
        "lon": -122.7597,
        "stride": 2,
    },
]

NDBC_STATIONS = [
    {
        "id": "WPOW1",
        "ndbcId": "wpow1",
        "name": "West Point",
        "shortName": "West Point",
        "source": "NOAA NDBC",
        "kind": "marine",
        "lat": 47.6620,
        "lon": -122.4350,
    },
    {
        "id": "46125",
        "ndbcId": "46125",
        "name": "Hansville Buoy",
        "shortName": "Hansville Buoy",
        "source": "UW ORCA / NDBC",
        "kind": "marine",
        "lat": 47.9070,
        "lon": -122.6270,
    },
]

GHCNH_STATIONS = [
    {
        "id": "KOLM",
        "ghcnhId": "USW00024227",
        "name": "Olympia Airport",
        "shortName": "Olympia",
        "source": "NOAA GHCNh",
        "kind": "airport",
        "lat": 46.9736,
        "lon": -122.9050,
    },
    {
        "id": "KTIW",
        "ghcnhId": "USW00094274",
        "name": "Tacoma Narrows",
        "shortName": "Tacoma Narrows",
        "source": "NOAA GHCNh",
        "kind": "airport",
        "lat": 47.2675,
        "lon": -122.5761,
    },
]


def http_get_bytes(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def normalize_direction(raw_deg, speed_kt):
    """Return integer compass direction [0..359] or -1 when calm/variable."""
    if speed_kt < 0.5:
        return -1
    if raw_deg is None:
        return -1
    d = int(round(float(raw_deg)))
    if d < 0 or d > 360:
        return -1
    return 0 if d == 360 else d


def dedupe_and_sort(observations):
    by_ts = {}
    for obs in observations:
        ts = obs["t"]
        if WINDOW_START_EPOCH <= ts <= WINDOW_END_EPOCH:
            by_ts[ts] = obs
    return [by_ts[ts] for ts in sorted(by_ts)]


def fetch_coops(cfg):
    url = (
        "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter"
        f"?begin_date=20260717&end_date=20260724&station={cfg['id']}"
        "&product=wind&time_zone=gmt&units=english&format=json"
    )
    payload = json.loads(http_get_bytes(url).decode("utf-8"))
    if "data" not in payload:
        raise RuntimeError(f"CO-OPS {cfg['id']} returned no data: {payload.get('error')}")
    rows = []
    stride = cfg.get("stride", 1)
    for idx, item in enumerate(payload["data"]):
        if stride > 1 and idx % stride != 0:
            continue
        s_raw = item.get("s")
        d_raw = item.get("d")
        if s_raw in ("", None) or d_raw in ("", None):
            continue
        ts = int(datetime.strptime(item["t"], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).timestamp())
        spd_kt = round(float(s_raw), 1)
        g_raw = item.get("g")
        gst_kt = round(float(g_raw), 1) if g_raw not in ("", None) else 0.0
        if gst_kt < spd_kt:
            gst_kt = 0.0
        if spd_kt < 0 or spd_kt > 65:
            continue
        rows.append({
            "t": ts,
            "s": spd_kt,
            "g": gst_kt,
            "d": normalize_direction(d_raw, spd_kt),
        })
    return dedupe_and_sort(rows)


def fetch_ndbc(cfg):
    url = f"https://www.ndbc.noaa.gov/data/stdmet/Jul/{cfg['ndbcId']}72026.txt.gz"
    text = gzip.decompress(http_get_bytes(url)).decode("utf-8", errors="replace")
    rows = []
    for line in text.splitlines()[2:]:
        cols = line.split()
        if len(cols) < 8 or cols[0] != "2026" or cols[1] != "07":
            continue
        if cols[6] in ("MM", "99.0", "99.00", "999"):
            continue
        spd_mps = float(cols[6])
        if spd_mps < 0 or spd_mps > 35:
            continue
        spd_kt = round(spd_mps * MPS_TO_KNOTS, 1)
        d_col = cols[5]
        raw_dir = None if d_col in ("MM", "999", "999.0") else float(d_col)
        g_col = cols[7]
        gst_kt = 0.0
        if g_col not in ("MM", "99.0", "99.00", "999"):
            g_mps = float(g_col)
            if 0 <= g_mps <= 45:
                gst_kt = round(g_mps * MPS_TO_KNOTS, 1)
                if gst_kt < spd_kt:
                    gst_kt = 0.0
        ts = int(
            datetime(
                int(cols[0]), int(cols[1]), int(cols[2]), int(cols[3]), int(cols[4]),
                tzinfo=timezone.utc,
            ).timestamp()
        )
        rows.append({
            "t": ts,
            "s": spd_kt,
            "g": gst_kt,
            "d": normalize_direction(raw_dir, spd_kt),
        })
    return dedupe_and_sort(rows)


def fetch_ghcnh(cfg):
    url = (
        "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/"
        f"access/by-year/2026/psv/GHCNh_{cfg['ghcnhId']}_2026.psv"
    )
    text = http_get_bytes(url, timeout=25).decode("utf-8", errors="replace")
    rows = []
    for rec in csv.DictReader(io.StringIO(text), delimiter="|"):
        dt_str = rec.get("DATE", "")
        if not ("2026-07-17" <= dt_str[:10] <= "2026-07-24"):
            continue
        s_raw = rec.get("wind_speed")
        if s_raw in ("", None):
            continue
        spd_mps = float(s_raw)
        if spd_mps < 0 or spd_mps > 35:
            continue
        spd_kt = round(spd_mps * MPS_TO_KNOTS, 1)
        d_raw = rec.get("wind_direction")
        raw_dir = None if d_raw in ("", None, "999") else float(d_raw)
        # METAR/GHCNh encodes calm winds as dir=0, spd=0; variable winds sometimes omit dir
        if spd_kt < 0.5:
            raw_dir = None
        g_raw = rec.get("wind_gust")
        gst_kt = 0.0
        if g_raw not in ("", None):
            g_mps = float(g_raw)
            if 0 <= g_mps <= 45:
                gst_kt = round(g_mps * MPS_TO_KNOTS, 1)
                if gst_kt < spd_kt:
                    gst_kt = 0.0
        ts = int(datetime.fromisoformat(dt_str).replace(tzinfo=timezone.utc).timestamp())
        rows.append({
            "t": ts,
            "s": spd_kt,
            "g": gst_kt,
            "d": normalize_direction(raw_dir, spd_kt),
        })
    return dedupe_and_sort(rows)


def main():
    stations_out = []
    for cfg in GHCNH_STATIONS:
        obs = fetch_ghcnh(cfg)
        print(f"[GHCNh]  {cfg['id']:7s} ({cfg['shortName']:14s}): {len(obs):4d} obs")
        stations_out.append({**{k: cfg[k] for k in ("id", "name", "shortName", "source", "kind", "lat", "lon")}, "observations": obs})
    for cfg in COOPS_STATIONS:
        obs = fetch_coops(cfg)
        print(f"[CO-OPS] {cfg['id']:7s} ({cfg['shortName']:14s}): {len(obs):4d} obs")
        stations_out.append({**{k: cfg[k] for k in ("id", "name", "shortName", "source", "kind", "lat", "lon")}, "observations": obs})
    for cfg in NDBC_STATIONS:
        obs = fetch_ndbc(cfg)
        print(f"[NDBC]   {cfg['id']:7s} ({cfg['shortName']:14s}): {len(obs):4d} obs")
        stations_out.append({**{k: cfg[k] for k in ("id", "name", "shortName", "source", "kind", "lat", "lon")}, "observations": obs})

    # Sort stations South -> North for clean readability
    stations_out.sort(key=lambda s: s["lat"])

    # Sanity invariants: every station must have observations across all 7 voyage days (Jul 17-23)
    for st in stations_out:
        days = {datetime.fromtimestamp(o["t"], tz=timezone.utc).day for o in st["observations"]}
        missing = [d for d in range(17, 24) if d not in days]
        if missing:
            raise RuntimeError(f"Station {st['id']} missing voyage days: {missing}")

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": 1,
        "windowStart": WINDOW_START_EPOCH,
        "windowEnd": WINDOW_END_EPOCH,
        "units": {"speed": "knots", "direction": "degrees_from_true_north"},
        "stations": stations_out,
    }
    OUT_PATH.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n", encoding="utf-8")
    kb = OUT_PATH.stat().st_size / 1024.0
    print(f"\nWrote {OUT_PATH.relative_to(ROOT)} ({len(stations_out)} stations, {kb:.1f} KB raw JSON).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
