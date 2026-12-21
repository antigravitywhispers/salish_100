#!/usr/bin/env python3
"""Regression tests for scripts/build_tracks.py and scripts/validate_tracks.py."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import build_tracks
import validate_tracks


class TrackPipelineTests(unittest.TestCase):
    # Intent: verify untimed GPX missing timing metadata produces a clean validation error instead of crashing.
    def test_validate_untimed_without_timing_does_not_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            gpx = tmp_path / "Untimed.gpx"
            gpx.write_text(
                '<?xml version="1.0"?><gpx><trk><trkseg>'
                '<trkpt lat="47.06" lon="-122.90"></trkpt>'
                '<trkpt lat="47.07" lon="-122.89"></trkpt>'
                "</trkseg></trk></gpx>",
                encoding="utf-8",
            )
            manifest = tmp_path / "tracks.json"
            manifest.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": [47.06, -122.90], "end": [47.065, -122.895]},
                        "tracks": [
                            {
                                "name": "Untimed Rider",
                                "discipline": "Windsurf",
                                "file": "Untimed.gpx",
                                "color": "#38d9ff",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            orig_root = validate_tracks.ROOT
            try:
                validate_tracks.ROOT = tmp_path
                errors = validate_tracks.validate_manifest(manifest)
            finally:
                validate_tracks.ROOT = orig_root

            self.assertTrue(
                any("needs timing.start and timing.durationSeconds" in e for e in errors),
                f"Expected missing timing error, got: {errors}",
            )

    # Intent: verify a manifest error on track 1 does not suppress GPX validation for track 2.
    def test_validate_manifest_checks_all_tracks_independently(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bad_gpx = tmp_path / "Second.gpx"
            bad_gpx.write_text("not xml at all", encoding="utf-8")
            manifest = tmp_path / "tracks.json"
            manifest.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": [47.06, -122.90], "end": [47.065, -122.895]},
                        "tracks": [
                            {
                                "name": "First",
                                "discipline": "InvalidDiscipline",
                                "file": "Missing.gpx",
                                "color": "#38d9ff",
                            },
                            {
                                "name": "Second",
                                "discipline": "Windsurf",
                                "file": "Second.gpx",
                                "color": "#ff6b35",
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            orig_root = validate_tracks.ROOT
            try:
                validate_tracks.ROOT = tmp_path
                errors = validate_tracks.validate_manifest(manifest)
            finally:
                validate_tracks.ROOT = orig_root

            self.assertTrue(any("Second" in e and "not valid XML" in e for e in errors), errors)

    # Intent: verify time-synchronized RDP keeps spatiotemporal error strictly within the configured tolerance.
    def test_time_sync_rdp_preserves_spatiotemporal_bound(self):
        # Straight leg with a 25 m sideways excursion at t=50s
        pts = [
            [47.06000, -122.90000, 1000.0],
            [47.06050, -122.90000, 1025.0],
            [47.06100, -122.89967, 1050.0],  # ~25 m east
            [47.06150, -122.90000, 1075.0],
            [47.06200, -122.90000, 1100.0],
        ]
        kept = build_tracks.simplify_time_sync_rdp(pts, tolerance_meters=3.0)
        self.assertIn(pts[2], kept, "25 m excursion must be retained under 3 m tolerance")
        self.assertEqual(kept[0], pts[0])
        self.assertEqual(kept[-1], pts[-1])

    # Intent: verify delta encoding round-trips coordinates within 1.2 m and exact integer timestamps.
    def test_encode_delta_track_round_trip(self):
        pts = [
            [47.05896, -122.89719, 1784311790.0],
            [47.06012, -122.89504, 1784311812.0],
            [47.06155, -122.89310, 1784311855.0],
        ]
        enc = build_tracks.encode_delta_track(pts)
        lat_acc = 0
        lon_acc = 0
        t_acc = enc["t0"]
        for i, orig in enumerate(pts):
            lat_acc += enc["lat"][i]
            lon_acc += enc["lon"][i]
            t_acc += enc["dt"][i]
            dist = build_tracks.distance_meters(orig[0], orig[1], lat_acc / enc["scale"], lon_acc / enc["scale"])
            self.assertLess(dist, 1.2)
            self.assertEqual(t_acc, int(round(orig[2])))


if __name__ == "__main__":
    unittest.main()
