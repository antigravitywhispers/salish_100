#!/usr/bin/env python3
"""
Headless Firefox Marionette end-to-end UI/UX, touch scrubbing, and performance verification.
Follows the outdoor-conditions-pwa verification protocol across 360x800, 390x844, and 1280x800.
"""

import argparse
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class MarionetteClient:
    def __init__(self, port):
        self.sock = None
        for _ in range(80):
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), timeout=15)
                break
            except OSError:
                time.sleep(0.2)
        if not self.sock:
            raise RuntimeError("Timed out connecting to Firefox Marionette")
        self.buf = b""
        self.mid = 0
        self._recv()  # greeting

    def _recv(self):
        while b":" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("Marionette socket closed unexpectedly")
            self.buf += chunk
        length_bytes, self.buf = self.buf.split(b":", 1)
        length = int(length_bytes)
        while len(self.buf) < length:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("Marionette socket closed mid-message")
            self.buf += chunk
        raw, self.buf = self.buf[:length], self.buf[length:]
        return json.loads(raw.decode("utf-8"))

    def cmd(self, name, params=None):
        self.mid += 1
        payload = json.dumps([0, self.mid, name, params or {}]).encode("utf-8")
        self.sock.sendall(f"{len(payload)}:".encode("ascii") + payload)
        while True:
            resp = self._recv()
            if resp[0] == 1 and resp[1] == self.mid:
                if resp[2]:
                    raise RuntimeError(f"Marionette error on {name}: {resp[2]}")
                return resp[3]

    def eval(self, script, args=None):
        return self.cmd("WebDriver:ExecuteScript", {"script": script, "args": args or []})["value"]

    def eval_async(self, script, args=None):
        return self.cmd("WebDriver:ExecuteAsyncScript", {"script": script, "args": args or []})["value"]

    def screenshot(self, out_path, elem_id=None):
        params = {"full": False}
        if elem_id:
            params["id"] = elem_id
        b64 = self.cmd("WebDriver:TakeScreenshot", params)["value"]
        Path(out_path).write_bytes(base64.b64decode(b64))

    def close(self):
        try:
            self.cmd("WebDriver:DeleteSession")
        except Exception:
            pass
        if self.sock:
            self.sock.close()


def check_http_headers_and_compression(base_url):
    catalog_req = urllib.request.Request(
        f"{base_url}/data/catalog.json",
        headers={"Accept-Encoding": "br, gzip"},
    )
    with urllib.request.urlopen(catalog_req, timeout=10) as resp:
        assert resp.status == 200
        assert resp.headers.get("Content-Encoding") == "br", f"Expected br on catalog, got {resp.headers.get('Content-Encoding')}"
        catalog_cc = resp.headers.get("Cache-Control") or ""
        assert "max-age=0" in catalog_cc and "must-revalidate" in catalog_cc, f"Unhashed catalog.json must revalidate immediately, got: {catalog_cc}"
        assert "stale-while-revalidate" not in catalog_cc, f"Unhashed catalog.json must not serve stale manifests via stale-while-revalidate: {catalog_cc}"
        assert resp.headers.get("X-Content-Type-Options") == "nosniff"
        catalog_br_bytes = len(resp.read())

    catalog = json.loads((ROOT / "public" / "data" / "catalog.json").read_text(encoding="utf-8"))
    total_data_br = catalog_br_bytes
    data_files = [catalog["overviewFile"], *[d["file"] for d in catalog["days"]]]
    if catalog.get("windFile"):
        data_files.append(catalog["windFile"])
    if catalog.get("tidesFile"):
        data_files.append(catalog["tidesFile"])
    if catalog.get("photosFile"):
        data_files.append(catalog["photosFile"])
    for rel in data_files:
        req = urllib.request.Request(f"{base_url}/data/{rel}", headers={"Accept-Encoding": "br"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            assert resp.status == 200, f"{rel} returned {resp.status}"
            assert resp.headers.get("Content-Encoding") == "br", f"{rel} not Brotli-compressed"
            cc = resp.headers.get("Cache-Control") or ""
            assert "immutable" in cc and "31536000" in cc, f"Bad Cache-Control on {rel}: {cc}"
            total_data_br += len(resp.read())

    assert total_data_br < 75_000, f"Total Brotli track/wind/tide/photo manifest data too large: {total_data_br} B"
    if catalog.get("photosFile"):
        photos_manifest = json.loads((ROOT / "public" / "data" / catalog["photosFile"]).read_text(encoding="utf-8"))
        sample_file = photos_manifest["photos"][0]["file"]
        with urllib.request.urlopen(f"{base_url}/photos/{sample_file}", timeout=10) as resp:
            assert resp.status == 200, f"Photo {sample_file} returned {resp.status}"
            ctype = resp.headers.get("Content-Type") or ""
            assert "image/webp" in ctype, f"Expected image/webp for {sample_file}, got {ctype}"
            cc = resp.headers.get("Cache-Control") or ""
            assert "immutable" in cc and "31536000" in cc, f"Bad Cache-Control on {sample_file}: {cc}"
            assert len(resp.read()) > 4000, f"Sample photo {sample_file} unexpectedly tiny"
    print(f"[PASS] HTTP headers & Brotli compression: all 7 days + overview + wind + tides + photos manifest + catalog = {total_data_br/1024:.1f} KB Brotli")


def wait_for_app_ready(client, target_expr="window"):
    for _ in range(60):
        res = client.eval(
            f"""
            const w = {target_expr};
            const d = w.document;
            const play = d.querySelector('#btn-play');
            const toast = d.querySelector('#status-toast')?.textContent?.trim() || '';
            const clock = d.querySelector('#clock-main')?.textContent?.trim() || '';
            return {{ playEnabled: Boolean(play && !play.disabled), toast, clock }};
            """
        )
        if res["playEnabled"] and res["toast"] == "" and res["clock"] != "--:--":
            return res
        time.sleep(0.15)
    raise AssertionError(f"App did not become ready: {res}")


def attach_error_listeners(client, target_expr="window"):
    client.eval(
        f"""
        const w = {target_expr};
        w.__testErrors = [];
        w.addEventListener('error', (e) => w.__testErrors.push(String(e.message || e.error || 'error')));
        w.addEventListener('unhandledrejection', (e) => w.__testErrors.push(String(e.reason || 'rejection')));
        """
    )


def run_suite(base_url, shot_dir):
    shot_dir = Path(shot_dir)
    shot_dir.mkdir(parents=True, exist_ok=True)

    check_http_headers_and_compression(base_url)

    m_port = find_free_port()
    with tempfile.TemporaryDirectory(prefix="ff-salish-verify-") as profile:
        Path(profile, "user.js").write_text(
            f'user_pref("marionette.port", {m_port});\n'
            'user_pref("browser.cache.disk.enable", true);\n',
            encoding="utf-8",
        )
        env = os.environ.copy()
        env["MOZ_DISABLE_CONTENT_SANDBOX"] = "1"
        ff = subprocess.Popen(
            ["firefox", "--headless", "--marionette", "--profile", profile, "--no-remote"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
        )
        client = MarionetteClient(m_port)
        try:
            client.cmd("WebDriver:NewSession", {"capabilities": {"alwaysMatch": {"pageLoadStrategy": "eager"}}})
            client.cmd("WebDriver:SetTimeouts", {"script": 15000})

            # ----------------------------------------------------------------
            # 1. Desktop 1280x800: Cold & Warm Perf + All Days + SPA Switching + HUD + Theme
            # ----------------------------------------------------------------
            client.cmd("WebDriver:SetWindowRect", {"width": 1280, "height": 800})
            client.cmd("WebDriver:Navigate", {"url": f"{base_url}/"})
            attach_error_listeners(client)
            wait_for_app_ready(client)
            time.sleep(0.6)

            desktop = client.eval("""
                const nav = performance.getEntriesByType('navigation')[0];
                const paints = performance.getEntriesByType('paint');
                const fcp = paints.find(p => p.name === 'first-contentful-paint')?.startTime ?? null;
                const dataRes = performance.getEntriesByType('resource').filter(r => r.name.includes('/data/'));
                const dupData = dataRes.length - new Set(dataRes.map(r => r.name)).size;
                const labels = [...document.querySelectorAll('.rider-pin-label:not(.is-hidden)')].map(el => {
                    const r = el.getBoundingClientRect();
                    return { text: el.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
                });
                let labelOverlap = false;
                for (let i = 0; i < labels.length; i++) {
                    for (let j = i + 1; j < labels.length; j++) {
                        if (labels[i].left < labels[j].right && labels[i].right > labels[j].left &&
                            labels[i].top < labels[j].bottom && labels[i].bottom > labels[j].top) {
                            labelOverlap = true;
                        }
                    }
                }
                return {
                    errors: window.__testErrors || [],
                    overflowX: document.documentElement.scrollWidth > window.innerWidth,
                    svgCount: document.querySelectorAll('#map .leaflet-overlay-pane svg').length,
                    harborCount: document.querySelectorAll('.harbor-marker-icon').length,
                    riderPinCount: document.querySelectorAll('.rider-marker-icon').length,
                    hudHeading: document.querySelector('#hud-heading')?.textContent?.trim(),
                    labelOverlap,
                    labels,
                    dupData,
                    dataFetchCount: dataRes.length,
                    fcpMs: fcp !== null ? Math.round(fcp) : null,
                    dclMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
                    loadMs: nav ? Math.round(nav.loadEventEnd) : null,
                    followPressed: document.querySelector('#btn-follow')?.getAttribute('aria-pressed'),
                    dayVal: document.querySelector('#day-select')?.value,
                    speedText: document.querySelector('#btn-speed')?.textContent,
                    clock: document.querySelector('#clock-main')?.textContent,
                };
            """)
            assert desktop["errors"] == [], f"Desktop JS errors: {desktop['errors']}"
            assert not desktop["overflowX"], "Desktop horizontal overflow"
            assert desktop["svgCount"] == 1, f"Expected 1 shared SVG overlay, got {desktop['svgCount']}"
            assert desktop["hudHeading"] == "Sailors", f"Expected HUD heading 'Sailors', got {desktop['hudHeading']!r}"
            assert desktop["harborCount"] == 8, f"Expected 8 harbor markers, got {desktop['harborCount']}"
            assert desktop["riderPinCount"] <= 3, f"Expected <=3 active rider pins, got {desktop['riderPinCount']}"
            assert not desktop["labelOverlap"], f"Rider labels overlapped: {desktop['labels']}"
            assert desktop["dupData"] == 0, f"Duplicate /data/ fetches: {desktop['dupData']}"
            assert desktop["dayVal"] == "all", f"Expected default All Days, got {desktop['dayVal']}"
            assert desktop["speedText"] == "300×", f"Expected default speed 300×, got {desktop['speedText']!r}"
            assert desktop["followPressed"] == "true"

            # Initial-state coherence check across EVERY checkbox & dropdown in the Display & Time + Sailors panels
            init_boxes = client.eval("""
                const boxes = [...document.querySelectorAll('#side-panel input[type="checkbox"]')];
                const allAutocompleteOff = boxes.every(b => b.getAttribute('autocomplete') === 'off');
                return {
                    allAutocompleteOff,
                    iconType: document.querySelector('#icon-type-select').value,
                    closeupStyle: document.querySelector('#closeup-style-select').value,
                    fullRoute: document.querySelector('#opt-full-route').checked,
                    pinNames: document.querySelector('#opt-pin-names').checked,
                    pinNamesDomVisible: !document.querySelector('#map').classList.contains('hide-rider-labels'),
                    labelSpeed: document.querySelector('#opt-label-speed').checked,
                    sunDial: document.querySelector('#opt-sun-dial').checked,
                    sunDialDomVisible: !document.querySelector('#sun-dial').hidden,
                    windGauge: document.querySelector('#opt-wind-gauge').checked,
                    windGaugeDomVisible: !document.querySelector('#wind-gauge').hidden,
                    tideGauge: document.querySelector('#opt-tide-gauge').checked,
                    tideGaugeDomVisible: !document.querySelector('#tide-gauge').hidden,
                    dayTitles: document.querySelector('#opt-day-titles').checked,
                    titleCardWait: document.querySelector('#opt-title-card-wait').checked,
                    titleCardPauseRowVisible: !document.querySelector('#title-card-pause-row').hidden,
                    photos: document.querySelector('#opt-photos').checked,
                    photoPinCount: document.querySelectorAll('.photo-map-pin').length,
                    closeup: document.querySelector('#opt-closeup').checked,
                    closeupDomVisible: !document.querySelector('#closeup-dock').hidden,
                    closeupStyleRowVisible: !document.querySelector('#closeup-style-row').hidden,
                    troyMode: document.querySelector('#opt-troy-mode').checked,
                    troyModeRowVisible: !document.querySelector('#troy-mode-row').hidden,
                    troyShirtlessOnLoad: document.querySelector('.closeup-card[data-rider-id="Troy_V"]')?.dataset.shirtless,
                    troyGearText: document.querySelector('.rider-card[data-rider-id="Troy_V"] .rider-gear')?.textContent || '',
                };
            """)
            assert init_boxes["allAutocompleteOff"], f"Missing autocomplete=off on checkboxes: {init_boxes}"
            assert init_boxes["iconType"] == "lets-be-real", f"Expected default icon lets-be-real: {init_boxes}"
            assert init_boxes["closeupStyle"] == "action-real", f"Expected default closeup action-real: {init_boxes}"
            assert init_boxes["fullRoute"] is False, f"opt-full-route default should be False: {init_boxes}"
            assert init_boxes["pinNames"] is True and init_boxes["pinNamesDomVisible"] is True
            assert init_boxes["labelSpeed"] is True
            assert init_boxes["sunDial"] is True and init_boxes["sunDialDomVisible"] is True
            assert init_boxes["windGauge"] is True and init_boxes["windGaugeDomVisible"] is True
            assert init_boxes["tideGauge"] is True and init_boxes["tideGaugeDomVisible"] is True
            assert init_boxes["dayTitles"] is True and init_boxes["titleCardWait"] is True and init_boxes["titleCardPauseRowVisible"] is True
            assert init_boxes["photos"] is True and init_boxes["photoPinCount"] >= 1, f"Expected trip photos ON with camera pins: {init_boxes}"
            assert init_boxes["closeup"] is True and init_boxes["closeupDomVisible"] is True and init_boxes["closeupStyleRowVisible"] is True
            assert init_boxes["troyMode"] is True and init_boxes["troyModeRowVisible"] is True and init_boxes["troyShirtlessOnLoad"] == "1", f"Troy mode default-ON shirtless check failed: {init_boxes}"
            assert "8.5 Ezzy Lion" in init_boxes["troyGearText"] and "Steaks" in init_boxes["troyGearText"], f"Expected Troy gear text, got: {init_boxes['troyGearText']!r}"

            # Verify toggling checkboxes OFF/ON persists cleanly across a real page reload with zero UI/DOM drift
            client.eval("""
                const setCk = (sel, v) => { const el = document.querySelector(sel); el.checked = v; el.dispatchEvent(new Event('change')); };
                setCk('#opt-troy-mode', false);
                setCk('#opt-closeup', false);
                setCk('#opt-wind-gauge', false);
                setCk('#opt-tide-gauge', false);
                setCk('#opt-title-card-wait', false);
                setCk('#opt-photos', false);
                setCk('#opt-full-route', true);
            """)
            client.cmd("WebDriver:Refresh")
            wait_for_app_ready(client)
            reloaded_boxes = client.eval("""
                return {
                    closeupChecked: document.querySelector('#opt-closeup').checked,
                    closeupHidden: document.querySelector('#closeup-dock').hidden,
                    closeupStyleHidden: document.querySelector('#closeup-style-row').hidden,
                    troyModeChecked: document.querySelector('#opt-troy-mode').checked,
                    troyModeRowHidden: document.querySelector('#troy-mode-row').hidden,
                    windChecked: document.querySelector('#opt-wind-gauge').checked,
                    windHidden: document.querySelector('#wind-gauge').hidden,
                    tideChecked: document.querySelector('#opt-tide-gauge').checked,
                    tideHidden: document.querySelector('#tide-gauge').hidden,
                    titleCardWaitChecked: document.querySelector('#opt-title-card-wait').checked,
                    photosChecked: document.querySelector('#opt-photos').checked,
                    photoPinsAfterOff: document.querySelectorAll('.photo-map-pin').length,
                    fullRouteChecked: document.querySelector('#opt-full-route').checked,
                };
            """)
            assert reloaded_boxes == {
                "closeupChecked": False,
                "closeupHidden": True,
                "closeupStyleHidden": True,
                "troyModeChecked": False,
                "troyModeRowHidden": True,
                "windChecked": False,
                "windHidden": True,
                "tideChecked": False,
                "tideHidden": True,
                "titleCardWaitChecked": False,
                "photosChecked": False,
                "photoPinsAfterOff": 0,
                "fullRouteChecked": True,
            }, f"Checkbox reload coherence failed: {reloaded_boxes}"
            # Restore defaults and reload cleanly for the rest of the suite
            client.eval("""
                const setCk = (sel, v) => { const el = document.querySelector(sel); el.checked = v; el.dispatchEvent(new Event('change')); };
                setCk('#opt-troy-mode', true);
                setCk('#opt-closeup', true);
                setCk('#opt-wind-gauge', true);
                setCk('#opt-tide-gauge', true);
                setCk('#opt-title-card-wait', true);
                setCk('#opt-photos', true);
                setCk('#opt-full-route', false);
            """)
            client.cmd("WebDriver:Refresh")
            wait_for_app_ready(client)

            # Camera-mode coherence invariant: when Follow is active on initial load, after the brief overview
            # establishing shot and smooth glide-in settle, the map must actually be zoomed into Follow range
            # with sailors inside the unobstructed viewport (not stuck at full 7-day Fit bounds).
            settled_follow = client.eval_async("""
                const done = arguments[0];
                (async () => {
                    const t0 = performance.now();
                    while (window.__salishDebug.isFollowGlideActive() && performance.now() - t0 < 4500) {
                        await new Promise(r => setTimeout(r, 80));
                    }
                    const c = window.__salishDebug.getMapCenter();
                    const mapR = document.querySelector('#map').getBoundingClientRect();
                    const pins = [...document.querySelectorAll('.rider-marker-icon')];
                    let inside = pins.length > 0;
                    for (const p of pins) {
                        const r = p.getBoundingClientRect();
                        const cx = (r.left + r.right) / 2;
                        const cy = (r.top + r.bottom) / 2;
                        if (cx < mapR.left + 8 || cx > mapR.right - 8 || cy < mapR.top + 8 || cy > mapR.bottom - 8) {
                            inside = false;
                        }
                    }
                    done({
                        followPressed: document.querySelector('#btn-follow')?.getAttribute('aria-pressed'),
                        glideActive: window.__salishDebug.isFollowGlideActive(),
                        zoom: Number(c.zoom.toFixed(2)),
                        pinsInsideMap: inside,
                    });
                })();
            """)
            assert settled_follow["followPressed"] == "true" and not settled_follow["glideActive"], f"Follow intro glide did not settle cleanly: {settled_follow}"
            assert settled_follow["zoom"] >= 10.6 and settled_follow["pinsInsideMap"], f"Initial-load Follow coherence failed (stuck zoomed out?): {settled_follow}"

            client.screenshot(shot_dir / "desktop-all-days-dusk.png")
            print(f"[PASS] Desktop 1280x800 cold: FCP={desktop['fcpMs']}ms DCL={desktop['dclMs']}ms svgs={desktop['svgCount']} hud={desktop['hudHeading']} overlap={desktop['labelOverlap']} followZoom={settled_follow['zoom']}")

            # Warm load performance check (about:blank -> live URL)
            client.cmd("WebDriver:Navigate", {"url": "about:blank"})
            client.cmd("WebDriver:Navigate", {"url": f"{base_url}/"})
            wait_for_app_ready(client)
            warm = client.eval("""
                const nav = performance.getEntriesByType('navigation')[0];
                const fcp = performance.getEntriesByType('paint').find(p => p.name === 'first-contentful-paint')?.startTime ?? null;
                return {
                    fcpMs: fcp !== null ? Math.round(fcp) : null,
                    dclMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
                    loadMs: nav ? Math.round(nav.loadEventEnd) : null,
                };
            """)
            if warm["fcpMs"] is not None:
                assert warm["fcpMs"] < 500, f"Warm FCP too slow: {warm['fcpMs']}ms"
            assert warm["dclMs"] < 500, f"Warm DCL too slow: {warm['dclMs']}ms"
            print(f"[PASS] Warm timing: FCP={warm['fcpMs']}ms DCL={warm['dclMs']}ms load={warm['loadMs']}ms")

            # High-speed 5000x Follow containment stress test + log speed slider + SVG non-scaling-stroke + Day 5 HUD
            day5_check = client.eval_async("""
                const done = arguments[0];
                (async () => {
                    // Verify log-scale speed slider popover & sync
                    document.querySelector('#btn-speed').click();
                    const popSlider = document.querySelector('#transport-speed-slider');
                    const popVisible = !document.querySelector('#speed-popover').hidden;
                    popSlider.value = '500';
                    popSlider.dispatchEvent(new Event('input'));
                    const midSpeedLabel = document.querySelector('#btn-speed').textContent;
                    // Max out at 5000x for extreme Follow containment stress test!
                    popSlider.value = '1000';
                    popSlider.dispatchEvent(new Event('input'));
                    const maxSpeedLabel = document.querySelector('#btn-speed').textContent;
                    const settingsSliderSynced = document.querySelector('#speed-slider').value === '1000';
                    document.querySelector('#btn-speed').click(); // close popover

                    const beforeClock = document.querySelector('#clock-main').textContent;
                    const mapRectNow = document.querySelector('#map').getBoundingClientRect();
                    const zoomRectNow = document.querySelector('.leaflet-control-zoom').getBoundingClientRect();
                    const dialRect = document.querySelector('#sun-dial').getBoundingClientRect();
                    const windRect = document.querySelector('#wind-gauge').getBoundingClientRect();
                    const tideRect = document.querySelector('#tide-gauge').getBoundingClientRect();
                    const dialBefore = {
                        visible: !document.querySelector('#sun-dial').hidden,
                        width: Math.round(dialRect.width),
                        top: Math.round(dialRect.top),
                        leftGapPx: Math.round(dialRect.left - mapRectNow.left),
                        bottomAligned: Math.abs(mapRectNow.bottom - dialRect.bottom) <= 22,
                        belowTide: dialRect.top >= tideRect.bottom - 1,
                        leftStacked: Math.abs((windRect.left + windRect.right) / 2 - (dialRect.left + dialRect.right) / 2) <= 12,
                        insideMapBottom: dialRect.bottom <= mapRectNow.bottom - 2,
                        needle: document.querySelector('#sun-dial-needle')?.getAttribute('transform'),
                        day: document.querySelector('#sun-dial-day')?.textContent,
                    };
                    const stewartGearText = [...document.querySelectorAll('.rider-card')]
                        .find(c => c.dataset.riderId === 'Stewart_M')?.querySelector('.rider-gear')?.textContent?.trim() || '';
                    const stewartRoundLens = document.querySelector('.closeup-card[data-rider-id="Stewart_M"] .cu-glasses ellipse');
                    const stewartHasGlasses = Boolean(stewartRoundLens && Number(stewartRoundLens.getAttribute('rx')) >= 8.5);
                    const thomasHasGlasses = Boolean(document.querySelector('.closeup-card[data-rider-id="Thomas_M"] .cu-glasses'));
                    const windBefore = {
                        visible: !document.querySelector('#wind-gauge').hidden,
                        width: Math.round(windRect.width),
                        top: Math.round(windRect.top - mapRectNow.top),
                        bottom: Math.round(windRect.bottom),
                        leftAlignedDesktop: windRect.left < mapRectNow.left + 80,
                        clearsZoomCtrl: windRect.top >= zoomRectNow.bottom - 1 || windRect.left >= zoomRectNow.right - 1,
                        aboveSunDial: windRect.bottom <= dialRect.top + 2,
                        speed: document.querySelector('#wind-gauge-speed')?.textContent,
                        station: document.querySelector('.wind-gauge-meta')?.textContent?.trim(),
                        dist: document.querySelector('#wind-gauge-dist')?.textContent?.trim(),
                        reliability: document.querySelector('#wind-gauge')?.dataset.reliability,
                    };
                    const tideBefore = {
                        visible: !document.querySelector('#tide-gauge').hidden,
                        width: Math.round(tideRect.width),
                        belowWind: tideRect.top >= windRect.bottom - 1,
                        aboveSunDial: tideRect.bottom <= dialRect.top - 4,
                        speed: document.querySelector('#tide-gauge-speed')?.textContent?.trim(),
                        phase: document.querySelector('#tide-gauge')?.dataset.phase,
                        phaseText: document.querySelector('#tide-gauge-phase')?.textContent?.trim(),
                        station: document.querySelector('#tide-gauge-station')?.textContent?.trim(),
                        dist: document.querySelector('#tide-gauge-dist')?.textContent?.trim(),
                    };
                    const tideOpt = document.querySelector('#opt-tide-gauge');
                    tideOpt.checked = false;
                    tideOpt.dispatchEvent(new Event('change'));
                    const tideHiddenWhenOff = document.querySelector('#tide-gauge').hidden;
                    tideOpt.checked = true;
                    tideOpt.dispatchEvent(new Event('change'));
                    const tideRestored = !document.querySelector('#tide-gauge').hidden;
                    const safeInsetsDesktop = window.__salishDebug.getSafeInsets();
                    const closeupRect = document.querySelector('#closeup-dock').getBoundingClientRect();
                    const closeupBefore = {
                        visible: !document.querySelector('#closeup-dock').hidden,
                        cards: document.querySelectorAll('.closeup-card').length,
                        bottomRightDesktop: closeupRect.right >= mapRectNow.right - 24 && closeupRect.bottom >= mapRectNow.bottom - 36,
                        clearsSunDial: closeupRect.left >= dialRect.right + 10,
                    };
                    const closeupOpt = document.querySelector('#opt-closeup');
                    closeupOpt.checked = false;
                    closeupOpt.dispatchEvent(new Event('change'));
                    const closeupHiddenWhenOff = document.querySelector('#closeup-dock').hidden;
                    closeupOpt.checked = true;
                    closeupOpt.dispatchEvent(new Event('change'));
                    const closeupRestored = !document.querySelector('#closeup-dock').hidden;
                    const cuStyleSel = document.querySelector('#closeup-style-select');
                    const closeupStyleOptions = [...cuStyleSel.options].map(o => [o.value, o.textContent.trim()]);
                    cuStyleSel.value = 'action';
                    cuStyleSel.dispatchEvent(new Event('change'));
                    const closeupActionRendered = document.querySelector('#closeup-dock').dataset.style === 'action' && document.querySelectorAll('.cu-action-sail').length >= 2;
                    cuStyleSel.value = 'action-real';
                    cuStyleSel.dispatchEvent(new Event('change'));
                    window.__salishDebug.renderCloseupSample([
                        { rider: { id: 'T1', name: 'BeamSlow', color: '#39c5f3' }, speedKt: 2.0, hrBpm: 130, active: true, inGap: false, finished: false, bearingDeg: 75, windFlowDeg: 0 },
                        { rider: { id: 'T2', name: 'DownwindSlow', color: '#ff6f3c' }, speedKt: 1.5, hrBpm: 95, active: true, inGap: false, finished: false, bearingDeg: 45, windFlowDeg: 0 },
                        { rider: { id: 'T3', name: 'ThreeKt', color: '#3ee6a8' }, speedKt: 3.0, hrBpm: 95, active: true, inGap: false, finished: false, bearingDeg: 180, windFlowDeg: 0 },
                        { rider: { id: 'T4', name: 'ZenBreak', color: '#c77dff' }, speedKt: 0, hrBpm: 90, active: true, inGap: true, finished: false, bearingDeg: 0, windFlowDeg: 0 },
                        { rider: { id: 'Stewart_M', name: 'DoneCheers', color: '#ff6b35' }, speedKt: 0, hrBpm: 100, active: false, inGap: false, finished: true, bearingDeg: 0, windFlowDeg: 0 },
                    ], { skyPhase: 'morning', style: 'action-real' });
                    const cuRealCards = [...document.querySelectorAll('.closeup-card')].map(c => ({
                        id: c.dataset.riderId,
                        mood: c.dataset.mood,
                        paddling: c.dataset.paddling,
                        pumping: c.dataset.pumping,
                        zen: c.dataset.zen,
                        celebrating: c.dataset.celebrating,
                        zenVisible: getComputedStyle(c.querySelector('.cu-action-zen')).display !== 'none',
                        cheersVisible: getComputedStyle(c.querySelector('.cu-action-cheers')).display !== 'none',
                        pumpWhooshVisible: getComputedStyle(c.querySelector('.cu-pump-whoosh')).display !== 'none',
                        mugCount: c.querySelectorAll('.cu-cheers-mug').length,
                        tel: c.querySelector('.closeup-telemetry')?.textContent?.trim(),
                    }));
                    cuStyleSel.value = 'action-real';
                    cuStyleSel.dispatchEvent(new Event('change'));
                    // Verify windsurfer icon dropdown switches cleanly between Windsurfer, Let's Be Real, and Dot
                    const iconSelect = document.querySelector('#icon-type-select');
                    const iconOptions = [...iconSelect.options].map(o => o.value);
                    const surferCountDefault = document.querySelectorAll('.rider-surfer-svg').length;
                    const sailingPersonCircles = document.querySelectorAll('.surfer-sailing circle').length;
                    const paddlingPersonCircles = document.querySelectorAll('.surfer-paddling circle').length;
                    iconSelect.value = 'dot';
                    iconSelect.dispatchEvent(new Event('change'));
                    const dotCountSwitched = document.querySelectorAll('.rider-pin-dot').length;
                    iconSelect.value = 'lets-be-real';
                    iconSelect.dispatchEvent(new Event('change'));
                    const realSurferCount = document.querySelectorAll('.rider-surfer-svg').length;
                    iconSelect.value = 'windsurfer';
                    iconSelect.dispatchEvent(new Event('change'));
                    const surferCountRestored = document.querySelectorAll('.rider-surfer-svg').length;

                    // Verify per-racer HR toggle appears ONLY for Thomas_M (who has HR data) and switches single vs compact (>1 active)
                    const hrChecks = [...document.querySelectorAll('.rider-hr-check')];
                    const hrRiderIds = hrChecks.map(c => c.dataset.riderId);
                    const hrHiddenByDefault = document.querySelector('#hr-panel').hidden;
                    if (hrChecks[0]) {
                        hrChecks[0].checked = true;
                        hrChecks[0].dispatchEvent(new Event('change'));
                    }
                    const hrVisibleWhenEnabled = !document.querySelector('#hr-panel').hidden;
                    const hrSingleLayout = document.querySelector('#hr-panel').dataset.layout;
                    // Test compact multi-sailor HR layout when >1 active (simulating 4 sailors)
                    window.__salishDebug.renderHrSample([
                        { rider: { id: 'R1', name: 'Thomas M', color: '#39c5f3' }, hrBpm: 128 },
                        { rider: { id: 'R2', name: 'Stewart M', color: '#ff6f3c' }, hrBpm: 142 },
                        { rider: { id: 'R3', name: 'Sailor 3', color: '#3ee6a8' }, hrBpm: 115 },
                        { rider: { id: 'R4', name: 'Sailor 4', color: '#ffd15c' }, hrBpm: 158 },
                    ]);
                    const hrCompactLayout = document.querySelector('#hr-panel').dataset.layout;
                    const hrCompactHeight4 = Math.round(document.querySelector('#hr-panel').getBoundingClientRect().height);
                    // Restore actual live HR state cleanly before playback
                    window.__salishDebug.renderHrSample([]);
                    const windOpt = document.querySelector('#opt-wind-gauge');
                    windOpt.checked = false;
                    windOpt.dispatchEvent(new Event('change'));
                    const windHiddenWhenOff = document.querySelector('#wind-gauge').hidden;
                    const dialStaysVisibleWithoutWind = !document.querySelector('#sun-dial').hidden;
                    windOpt.checked = true;
                    windOpt.dispatchEvent(new Event('change'));
                    const windRestored = !document.querySelector('#wind-gauge').hidden;
                    // Default is "Pause day cards until clicked" ON: verify card holds past auto-dismiss window (2.6s), then click to continue
                    const waitOpt = document.querySelector('#opt-title-card-wait');
                    document.querySelector('#btn-play').click();
                    await new Promise(r => setTimeout(r, 120));
                    const openingCard = {
                        active: window.__salishDebug.isTitleCardActive(),
                        hidden: document.querySelector('#day-title-card').hidden,
                        day: document.querySelector('#title-card-day').textContent,
                        route: document.querySelector('#title-card-route').textContent,
                        hint: document.querySelector('#title-card-hint')?.textContent?.trim(),
                    };
                    await new Promise(r => setTimeout(r, 2500));
                    openingCard.stillPausedAfter2500ms = window.__salishDebug.isTitleCardActive();
                    document.querySelector('#day-title-card').click();
                    await new Promise(r => setTimeout(r, 80));
                    const cardDismissedOnClick = !window.__salishDebug.isTitleCardActive();
                    // Also leave waitOpt ON or verify inter-day triggers cleanly
                    waitOpt.checked = false;
                    waitOpt.dispatchEvent(new Event('change'));

                    // Independently toggle Sun Dial off (wind must stay visible) and Day Title Cards off for 5000x stress test
                    const sunOpt = document.querySelector('#opt-sun-dial');
                    sunOpt.checked = false;
                    sunOpt.dispatchEvent(new Event('change'));
                    const dialHiddenWhenToggledOff = document.querySelector('#sun-dial').hidden;
                    const windStaysVisibleWithoutSun = !document.querySelector('#wind-gauge').hidden;
                    const titlesOpt = document.querySelector('#opt-day-titles');
                    titlesOpt.checked = false;
                    titlesOpt.dispatchEvent(new Event('change'));

                    let offscreenSamples = 0;
                    let totalSamples = 0;
                    const mapR = document.querySelector('#map').getBoundingClientRect();
                    for (let i = 0; i < 14; i++) {
                        await new Promise(r => setTimeout(r, 120));
                        const pins = [...document.querySelectorAll('.rider-marker-icon')];
                        for (const p of pins) {
                            const r = p.getBoundingClientRect();
                            const cx = (r.left + r.right) / 2;
                            const cy = (r.top + r.bottom) / 2;
                            totalSamples++;
                            if (cx < mapR.left || cx > mapR.right || cy < mapR.top || cy > mapR.bottom) {
                                offscreenSamples++;
                            }
                        }
                    }
                    const afterClock = document.querySelector('#clock-main').textContent;
                    const activeLabels = [...document.querySelectorAll('.rider-pin-label')].map(el => el.textContent);
                    // Switch to Let's Be Real at a slow (<3kt) moment and verify .is-paddling activates
                    iconSelect.value = 'lets-be-real';
                    iconSelect.dispatchEvent(new Event('change'));
                    const paddlingCountMidPlay = document.querySelectorAll('.rider-pin-surfer.is-paddling').length;
                    iconSelect.value = 'windsurfer';
                    iconSelect.dispatchEvent(new Event('change'));
                    const labelSpeedOpt = document.querySelector('#opt-label-speed');
                    labelSpeedOpt.checked = false;
                    labelSpeedOpt.dispatchEvent(new Event('change'));
                    const labelsWithoutSpeed = [...document.querySelectorAll('.rider-pin-label')].map(el => el.textContent);
                    labelSpeedOpt.checked = true;
                    labelSpeedOpt.dispatchEvent(new Event('change'));
                    const hrBpmDuringPlay = document.querySelector('.hr-bpm-num')?.textContent || '';
                    if (hrChecks[0]) {
                        hrChecks[0].checked = false;
                        hrChecks[0].dispatchEvent(new Event('change'));
                    }
                    const hrHiddenAfterDisable = document.querySelector('#hr-panel').hidden;
                    document.querySelector('#btn-play').click();

                    // Re-enable sun dial and day titles independently and verify inter-day title card pauses on day boundary
                    sunOpt.checked = true;
                    sunOpt.dispatchEvent(new Event('change'));
                    titlesOpt.checked = true;
                    titlesOpt.dispatchEvent(new Event('change'));
                    const dialRestored = !document.querySelector('#sun-dial').hidden;
                    const dialNeedleAfter = document.querySelector('#sun-dial-needle')?.getAttribute('transform');

                    // Scrub just before the Day 1 -> Day 2 chapter tick and play across the boundary
                    const track = document.querySelector('#scrubber-track');
                    const tr = track.getBoundingClientRect();
                    const firstTick = document.querySelector('#scrubber-chapters .scrubber-chapter-tick');
                    const d1EndX = firstTick ? firstTick.getBoundingClientRect().left : (tr.left + tr.width * 0.1);
                    const xEndD1 = Math.max(tr.left + 4, d1EndX - Math.max(6, tr.width * 0.012));
                    const yMid = tr.top + tr.height / 2;
                    track.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, button: 0, clientX: xEndD1, clientY: yMid }));
                    track.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: xEndD1, clientY: yMid }));
                    document.querySelector('#btn-play').click();
                    let interDayCard = { triggered: false, day: '', route: '' };
                    for (let k = 0; k < 25; k++) {
                        await new Promise(r => setTimeout(r, 80));
                        if (window.__salishDebug.isTitleCardActive()) {
                            interDayCard = {
                                triggered: true,
                                day: document.querySelector('#title-card-day').textContent,
                                route: document.querySelector('#title-card-route').textContent,
                            };
                            break;
                        }
                    }
                    document.querySelector('#btn-play').click(); // pauses and clears title card

                    // Check SVG non-scaling-stroke on rendered paths
                    const paths = [...document.querySelectorAll('#map .leaflet-overlay-pane svg path')];
                    const allNonScaling = paths.length > 0 && paths.every(p => getComputedStyle(p).vectorEffect === 'non-scaling-stroke');

                    // Switch via SPA dropdown to Day 5 (2026-07-21): single-day view resets Follow=false (full leg overview)
                    const sel = document.querySelector('#day-select');
                    sel.value = '2026-07-21';
                    sel.dispatchEvent(new Event('change'));
                    await new Promise(r => setTimeout(r, 450));
                    const day5OverviewZoom = Number(window.__salishDebug.getMapCenter().zoom.toFixed(2));
                    const day5FollowPressed = document.querySelector('#btn-follow')?.getAttribute('aria-pressed');
                    // Clicking Follow ON smoothly glides from leg overview into the Day 5 launch point
                    document.querySelector('#btn-follow').click();
                    const d5t0 = performance.now();
                    while (window.__salishDebug.isFollowGlideActive() && performance.now() - d5t0 < 2500) {
                        await new Promise(r => setTimeout(r, 80));
                    }
                    const day5FollowZoom = Number(window.__salishDebug.getMapCenter().zoom.toFixed(2));
                    const day5FollowAfterClick = document.querySelector('#btn-follow')?.getAttribute('aria-pressed');

                    // Expand Voyage HUD & switch to Daylight theme
                    document.querySelector('#hud-toggle').click();
                    document.querySelector('#btn-theme').click();
                    await new Promise(r => setTimeout(r, 250));

                    const day5Url = location.search;
                    const noteText = [...document.querySelectorAll('.rider-note')].map(el => el.textContent).join(' | ');
                    const hudRows = [...document.querySelectorAll('.hud-row')].map(el => el.textContent);
                    const troyDay5CamEl = document.querySelector('.closeup-card[data-rider-id="Troy_V"]');
                    const troyWorkShirtBox = troyDay5CamEl?.querySelector('.cu-work-shirt')?.getBoundingClientRect();
                    const troyDay5WorkCam = troyDay5CamEl ? {
                        working: troyDay5CamEl.dataset.working,
                        shirtless: troyDay5CamEl.dataset.shirtless,
                        mood: troyDay5CamEl.dataset.mood,
                        tel: troyDay5CamEl.querySelector('.closeup-telemetry')?.textContent?.trim(),
                        hasShirt: Boolean(troyWorkShirtBox && troyWorkShirtBox.width > 10 && troyWorkShirtBox.height > 8),
                        troyModeChecked: document.querySelector('#opt-troy-mode')?.checked,
                    } : null;
                    const theme = document.documentElement.dataset.theme;
                    const fetchesBeforeRevisit = performance.getEntriesByType('resource').filter(r => r.name.includes('/data/days/2026-07-21')).length;

                    // Switch to Day 1 and back to Day 5; Day 5 must hit in-memory cache (0 new fetches)
                    sel.value = '2026-07-17';
                    sel.dispatchEvent(new Event('change'));
                    await new Promise(r => setTimeout(r, 300));
                    sel.value = '2026-07-21';
                    sel.dispatchEvent(new Event('change'));
                    await new Promise(r => setTimeout(r, 300));
                    const fetchesAfterRevisit = performance.getEntriesByType('resource').filter(r => r.name.includes('/data/days/2026-07-21')).length;

                    // Regression: unchecking Pin Names persists across SPA day switches
                    const pinOpt = document.querySelector('#opt-pin-names');
                    pinOpt.checked = false;
                    pinOpt.dispatchEvent(new Event('change'));
                    sel.value = '2026-07-19';
                    sel.dispatchEvent(new Event('change'));
                    await new Promise(r => setTimeout(r, 300));
                    const labelsVisibleWhenDisabled = [...document.querySelectorAll('.rider-pin-label')].filter(
                        el => getComputedStyle(el).display !== 'none'
                    ).length;
                    pinOpt.checked = true;
                    pinOpt.dispatchEvent(new Event('change'));

                    // Regression: clicking zoom '+' button disengages Follow camera
                    const followBtn = document.querySelector('#btn-follow');
                    if (followBtn.getAttribute('aria-pressed') !== 'true') followBtn.click();
                    document.querySelector('.leaflet-control-zoom-in').click();
                    await new Promise(r => setTimeout(r, 150));
                    const followAfterZoomBtn = followBtn.getAttribute('aria-pressed');

                    // Regression: opening harbor popup tucks HUD cleanly without overlap
                    const harborPin = document.querySelectorAll('.harbor-marker-icon')[3];
                    harborPin?.click();
                    await new Promise(r => setTimeout(r, 200));
                    const popupOpenTucksHud = document.querySelector('.map-stage').classList.contains('has-open-popup');
                    document.querySelector('.leaflet-popup-close-button')?.click();
                    await new Promise(r => setTimeout(r, 150));
                    const popupCloseRestoresHud = !document.querySelector('.map-stage').classList.contains('has-open-popup');

                    done({
                        popVisible, midSpeedLabel, maxSpeedLabel, settingsSliderSynced,
                        dialBefore, stewartGearText, stewartHasGlasses, thomasHasGlasses, windBefore, tideBefore, tideHiddenWhenOff, tideRestored, safeInsetsDesktop, closeupBefore, closeupHiddenWhenOff, closeupRestored, closeupStyleOptions, closeupActionRendered, cuRealCards, windHiddenWhenOff, dialStaysVisibleWithoutWind, windRestored,
                        iconOptions, surferCountDefault, sailingPersonCircles, paddlingPersonCircles, dotCountSwitched, realSurferCount, surferCountRestored, paddlingCountMidPlay,
                        hrRiderIds, hrHiddenByDefault, hrVisibleWhenEnabled, hrSingleLayout, hrCompactLayout, hrCompactHeight4, hrBpmDuringPlay, hrHiddenAfterDisable,
                        activeLabels, labelsWithoutSpeed,
                        openingCard, cardDismissedOnClick, dialHiddenWhenToggledOff, windStaysVisibleWithoutSun,
                        dialRestored, dialNeedleAfter, interDayCard,
                        offscreenSamples, totalSamples, allNonScaling, pathCount: paths.length,
                        played: beforeClock !== afterClock,
                        beforeClock, afterClock,
                        day5Url, day5OverviewZoom, day5FollowZoom, day5FollowPressed, day5FollowAfterClick, noteText, hudRows, troyDay5WorkCam, theme,
                        fetchesBeforeRevisit, fetchesAfterRevisit,
                        labelsVisibleWhenDisabled,
                        followAfterZoomBtn,
                        popupOpenTucksHud,
                        popupCloseRestoresHud,
                        svgCount: document.querySelectorAll('#map .leaflet-overlay-pane svg').length,
                        riderPinCount: document.querySelectorAll('.rider-marker-icon').length,
                    });
                })();
            """)
            assert day5_check["popVisible"] and day5_check["settingsSliderSynced"], f"Log speed popover/sync failed: {day5_check}"
            assert day5_check["dialBefore"]["visible"] and day5_check["dialBefore"]["day"] == "D1" and 180 <= day5_check["dialBefore"]["width"] <= 225 and day5_check["dialBefore"]["leftGapPx"] <= 10 and day5_check["dialBefore"]["bottomAligned"] and day5_check["dialBefore"]["belowTide"] and day5_check["dialBefore"]["leftStacked"] and day5_check["dialBefore"]["insideMapBottom"], f"Bottom-left flush vertical stack wind->tide->sun check failed: {day5_check['dialBefore']}"
            assert "Sailworks Retro 10M" in day5_check["stewartGearText"], f"Expected Stewart M Sailworks Retro 10M gear, got: {day5_check['stewartGearText']!r}"
            assert day5_check["stewartHasGlasses"] is True and day5_check["thomasHasGlasses"] is False, f"Stewart round glasses check failed: stewart={day5_check['stewartHasGlasses']} thomas={day5_check['thomasHasGlasses']}"
            assert day5_check["windBefore"]["visible"] and day5_check["windBefore"]["leftAlignedDesktop"] and day5_check["windBefore"]["clearsZoomCtrl"] and day5_check["windBefore"]["aboveSunDial"] and 150 <= day5_check["windBefore"]["width"] <= 230 and "nm" in day5_check["windBefore"]["dist"] and day5_check["windBefore"]["reliability"] in ("local", "nearby", "distant") and day5_check["windHiddenWhenOff"] and day5_check["dialStaysVisibleWithoutWind"] and day5_check["windRestored"] and day5_check["windStaysVisibleWithoutSun"], f"Bottom-left wind dial & toggle check failed: {day5_check['windBefore']}"
            assert day5_check["tideBefore"]["visible"] and day5_check["tideBefore"]["belowWind"] and day5_check["tideBefore"]["aboveSunDial"] and day5_check["tideBefore"]["phase"] in ("flood", "ebb", "slack") and "nm" in day5_check["tideBefore"]["dist"] and day5_check["tideHiddenWhenOff"] and day5_check["tideRestored"], f"Tide current gauge check failed: {day5_check['tideBefore']}"
            assert day5_check["safeInsetsDesktop"]["left"] >= 120 and day5_check["safeInsetsDesktop"]["right"] >= 200 and day5_check["safeInsetsDesktop"]["safeWidth"] >= 400 and day5_check["safeInsetsDesktop"]["safeHeight"] >= 300, f"Desktop safe-area insets failed: {day5_check['safeInsetsDesktop']}"
            assert day5_check["closeupBefore"]["visible"] and day5_check["closeupBefore"]["cards"] == 3 and day5_check["closeupBefore"]["bottomRightDesktop"] and day5_check["closeupBefore"]["clearsSunDial"] and day5_check["closeupHiddenWhenOff"] and day5_check["closeupRestored"] and day5_check["closeupActionRendered"], f"Windsurfer closeup check failed: {day5_check['closeupBefore']} action={day5_check['closeupActionRendered']}"
            assert day5_check["closeupStyleOptions"] == [["portrait", "Face cam"], ["action", "Windsurfing"], ["action-real", "Let's Be Real"]], f"Unexpected closeup options: {day5_check['closeupStyleOptions']}"
            cu_by_id = {c["id"]: c for c in day5_check["cuRealCards"]}
            assert cu_by_id == {
                "T1": {"id": "T1", "mood": "annoyed", "paddling": "1", "pumping": "0", "zen": "0", "celebrating": "0", "zenVisible": False, "cheersVisible": False, "pumpWhooshVisible": False, "mugCount": 1, "tel": "2kt · ♥130"},
                "T2": {"id": "T2", "mood": "annoyed", "paddling": "0", "pumping": "1", "zen": "0", "celebrating": "0", "zenVisible": False, "cheersVisible": False, "pumpWhooshVisible": True, "mugCount": 1, "tel": "2kt · ♥95"},
                "T3": {"id": "T3", "mood": "chill", "paddling": "0", "pumping": "0", "zen": "0", "celebrating": "0", "zenVisible": False, "cheersVisible": False, "pumpWhooshVisible": False, "mugCount": 1, "tel": "3kt · ♥95"},
                "T4": {"id": "T4", "mood": "chill", "paddling": "0", "pumping": "0", "zen": "1", "celebrating": "0", "zenVisible": True, "cheersVisible": False, "pumpWhooshVisible": False, "mugCount": 1, "tel": "Break"},
                "Stewart_M": {"id": "Stewart_M", "mood": "stoked", "paddling": "0", "pumping": "0", "zen": "0", "celebrating": "1", "zenVisible": False, "cheersVisible": True, "pumpWhooshVisible": False, "mugCount": 1, "tel": "Cheers!"},
            }, f"Board-bow Let's Be Real downwind/pumping/3kt/zen/cheers check failed: {day5_check['cuRealCards']}"
            assert day5_check["day5FollowPressed"] == "false" and day5_check["day5FollowAfterClick"] == "true" and day5_check["day5FollowZoom"] > day5_check["day5OverviewZoom"] + 0.5, f"Day-switch Follow coherence failed: overview={day5_check['day5OverviewZoom']} follow={day5_check['day5FollowZoom']} pressed={day5_check['day5FollowPressed']}/{day5_check['day5FollowAfterClick']}"
            assert day5_check["iconOptions"] == ["windsurfer", "lets-be-real", "dot"] and day5_check["surferCountDefault"] >= 2 and day5_check["sailingPersonCircles"] == 0 and day5_check["paddlingPersonCircles"] >= 2 and day5_check["dotCountSwitched"] >= 2 and day5_check["realSurferCount"] >= 2 and day5_check["surferCountRestored"] >= 2, f"Icon dropdown / rig-only sailing check failed: {day5_check['iconOptions']} sailingCircles={day5_check['sailingPersonCircles']} paddlingCircles={day5_check['paddlingPersonCircles']}"
            assert day5_check["hrRiderIds"] == ["Thomas_M"] and day5_check["hrHiddenByDefault"] and day5_check["hrVisibleWhenEnabled"] and day5_check["hrSingleLayout"] == "single" and day5_check["hrCompactLayout"] == "compact" and day5_check["hrCompactHeight4"] <= 175 and day5_check["hrBpmDuringPlay"].isdigit() and 40 <= int(day5_check["hrBpmDuringPlay"]) <= 200 and day5_check["hrHiddenAfterDisable"], f"Per-racer HR gauge check failed: ids={day5_check['hrRiderIds']} layout={day5_check['hrSingleLayout']}/{day5_check['hrCompactLayout']} h4={day5_check['hrCompactHeight4']} bpm={day5_check['hrBpmDuringPlay']}"
            assert any("kt)" in lbl for lbl in day5_check["activeLabels"]) and all("kt)" not in lbl for lbl in day5_check["labelsWithoutSpeed"]), f"Label speed toggle failed: {day5_check['activeLabels']} vs {day5_check['labelsWithoutSpeed']}"
            assert day5_check["openingCard"]["active"] and day5_check["openingCard"]["stillPausedAfter2500ms"] and "Paused" in (day5_check["openingCard"]["hint"] or "") and "Day 1" in day5_check["openingCard"]["day"] and "Olympia" in day5_check["openingCard"]["route"], f"Opening title card wait-for-click failed: {day5_check['openingCard']}"
            assert day5_check["cardDismissedOnClick"], "Clicking day title card did not dismiss it!"
            assert day5_check["dialHiddenWhenToggledOff"] and day5_check["dialRestored"], "Sun dial toggle failed!"
            assert day5_check["dialNeedleAfter"] != day5_check["dialBefore"]["needle"], f"Sun dial needle did not rotate: {day5_check['dialBefore']['needle']} vs {day5_check['dialNeedleAfter']}"
            assert day5_check["interDayCard"]["triggered"] and "Day 2" in day5_check["interDayCard"]["day"] and "Longbranch" in day5_check["interDayCard"]["route"], f"Inter-day title card did not trigger on Day 1->2: {day5_check['interDayCard']}"
            assert day5_check["midSpeedLabel"] in ("70×", "71×"), f"Expected ~71x at midpoint, got {day5_check['midSpeedLabel']}"
            assert day5_check["maxSpeedLabel"] == "5000×", f"Expected 5000x max, got {day5_check['maxSpeedLabel']}"
            assert day5_check["offscreenSamples"] == 0 and day5_check["totalSamples"] >= 20, f"Sailors went offscreen at 5000x! {day5_check['offscreenSamples']}/{day5_check['totalSamples']}"
            assert day5_check["allNonScaling"], f"SVG paths missing vector-effect: non-scaling-stroke (paths={day5_check['pathCount']})"
            assert day5_check["played"], f"Playback did not advance clock: {day5_check['beforeClock']} -> {day5_check['afterClock']}"
            assert "2026-07-21" in day5_check["day5Url"], f"SPA pushState URL missing day: {day5_check['day5Url']}"
            assert "Kingston" in day5_check["noteText"], f"Expected Day 5 incomplete note, got: {day5_check['noteText']}"
            assert len(day5_check["hudRows"]) == 2, f"Expected 2 HUD rows, got: {day5_check['hudRows']}"
            assert day5_check["troyDay5WorkCam"] and day5_check["troyDay5WorkCam"]["working"] == "1" and day5_check["troyDay5WorkCam"]["shirtless"] == "0" and day5_check["troyDay5WorkCam"]["hasShirt"] is True and day5_check["troyDay5WorkCam"]["troyModeChecked"] is True and day5_check["troyDay5WorkCam"]["tel"] == "At work" and day5_check["troyDay5WorkCam"]["mood"] in ("chill", "annoyed", "frustrated"), f"Troy Day 5 working-at-computer cam (shirted even with Troy mode) failed: {day5_check['troyDay5WorkCam']}"
            assert day5_check["theme"] == "light"
            assert day5_check["fetchesAfterRevisit"] == day5_check["fetchesBeforeRevisit"], "Revisiting cached Day 5 triggered redundant network fetch!"
            assert day5_check["labelsVisibleWhenDisabled"] == 0, f"Pin-names off did not persist across day switch: {day5_check['labelsVisibleWhenDisabled']}"
            assert day5_check["followAfterZoomBtn"] == "false", "Clicking zoom '+' did not disengage Follow!"
            assert day5_check["popupOpenTucksHud"] and day5_check["popupCloseRestoresHud"], "Harbor popup did not tuck/restore HUD cleanly!"
            assert day5_check["svgCount"] == 1
            client.screenshot(shot_dir / "desktop-day5-daylight.png")
            print(f"[PASS] 5000x containment ({day5_check['totalSamples']} samples, 0 offscreen), log slider ({day5_check['midSpeedLabel']}..{day5_check['maxSpeedLabel']}), SVG non-scaling-stroke ({day5_check['pathCount']} paths) verified")

            # Reset theme & icon type back to defaults for trip photo, Day 3 paddling, & mobile checks
            client.eval("localStorage.setItem('salish-playback-theme', 'dark'); localStorage.setItem('salish-icon-type', 'lets-be-real');")
            client.cmd("WebDriver:Navigate", {"url": f"{base_url}/?day=2026-07-19"})
            wait_for_app_ready(client)
            time.sleep(0.5)

            # Trip Photos Desktop Verification: Underway floating toast, camera pin highlight, Lightbox, and Blake Island camp Polaroids
            underway_photo = client.eval_async("""
                const done = arguments[0];
                (async () => {
                    const stats = window.__salishDebug.getPhotoStats();
                    // Find a multi-photo underway bucket on Day 3 (2026-07-19)
                    let sample = null;
                    for (let i = 0; i < 12; i++) {
                        const s = window.__salishDebug.showUnderwayPhotoSample('2026-07-19', i);
                        if (!s) break;
                        sample = s;
                        if (s.count > 1) break;
                    }
                    const img = document.querySelector('#photo-toast-img');
                    for (let i = 0; i < 40 && !(img.complete && img.naturalWidth > 0); i++) {
                        await new Promise(r => setTimeout(r, 75));
                    }
                    await new Promise(r => setTimeout(r, 260));
                    const toast = document.querySelector('#photo-toast');
                    const tr = toast.getBoundingClientRect();
                    const others = ['#leg-banner', '#voyage-hud', '#wind-gauge', '#tide-gauge', '#sun-dial', '#closeup-dock'];
                    const toastOverlaps = [];
                    for (const sel of others) {
                        const el = document.querySelector(sel);
                        if (!el || el.hidden || getComputedStyle(el).display === 'none') continue;
                        const r = el.getBoundingClientRect();
                        if (tr.left < r.right - 1 && tr.right > r.left + 1 && tr.top < r.bottom - 1 && tr.bottom > r.top + 1) {
                            toastOverlaps.push(sel);
                        }
                    }
                    done({
                        stats,
                        sample,
                        visible: !toast.hidden && toast.classList.contains('is-visible'),
                        toastWidth: Math.round(tr.width),
                        naturalWidth: img.naturalWidth,
                        badge: document.querySelector('#photo-toast-badge')?.textContent?.trim(),
                        activePins: document.querySelectorAll('.photo-map-pin.is-active-photo').length,
                        totalPins: document.querySelectorAll('.photo-map-pin').length,
                        toastOverlaps,
                    });
                })();
            """)
            assert underway_photo["stats"]["loaded"] and underway_photo["stats"]["totalPhotos"] >= 190, f"Photo stats invalid: {underway_photo['stats']}"
            assert underway_photo["visible"] and underway_photo["naturalWidth"] > 0 and underway_photo["toastWidth"] >= 320, f"Underway photo toast failed to render at enlarged size: {underway_photo}"
            assert underway_photo["sample"]["count"] >= 2 and "1 of " in underway_photo["badge"], f"Expected multi-photo bucket badge: {underway_photo}"
            assert underway_photo["activePins"] == 1 and 5 <= underway_photo["totalPins"] <= 9, f"Day 3 consolidated camera pins check failed: {underway_photo}"
            assert underway_photo["toastOverlaps"] == [], f"Underway photo toast overlaps desktop overlays: {underway_photo['toastOverlaps']}"
            client.screenshot(shot_dir / "desktop-underway-photo.png")

            # Click floating photo -> Lightbox opens, steps to photo 2, closes cleanly
            lightbox_res = client.eval_async("""
                const done = arguments[0];
                (async () => {
                    document.querySelector('#photo-toast-btn').click();
                    const lbImg = document.querySelector('#lightbox-img');
                    for (let i = 0; i < 40 && !(lbImg.complete && lbImg.naturalWidth > 0); i++) {
                        await new Promise(r => setTimeout(r, 75));
                    }
                    await new Promise(r => setTimeout(r, 200));
                    const openState = {
                        hidden: document.querySelector('#photo-lightbox').hidden,
                        naturalWidth: lbImg.naturalWidth,
                        subBefore: document.querySelector('#lightbox-sub')?.textContent?.trim(),
                    };
                    document.querySelector('#lightbox-next').click();
                    await new Promise(r => setTimeout(r, 150));
                    const subAfter = document.querySelector('#lightbox-sub')?.textContent?.trim();
                    done({ ...openState, subAfter });
                })();
            """)
            assert not lightbox_res["hidden"] and lightbox_res["naturalWidth"] > 0, f"Lightbox did not load image: {lightbox_res}"
            assert "Photo 1 of" in lightbox_res["subBefore"] and "Photo by " in lightbox_res["subBefore"] and "Photo 2 of" in lightbox_res["subAfter"], f"Lightbox next button/owner attribution failed: {lightbox_res}"
            client.screenshot(shot_dir / "desktop-photo-lightbox.png")
            client.eval("document.querySelector('#lightbox-close').click();")
            assert client.eval("return document.querySelector('#photo-lightbox').hidden;") is True, "Lightbox failed to close"

            # Day 5 Blake Island Camp Title Card: verify all 9 Polaroids pop up around the center card with zero overlap
            camp_card = client.eval_async("""
                const done = arguments[0];
                (async () => {
                    const shown = window.__salishDebug.showDayCardSample('2026-07-21');
                    for (let i = 0; i < 60; i++) {
                        const all = [...document.querySelectorAll('.camp-polaroid')];
                        const popped = document.querySelectorAll('.camp-polaroid.is-popped').length;
                        const loaded = all.every(el => {
                            const im = el.querySelector('img');
                            return im && im.complete && im.naturalWidth > 0;
                        });
                        if (all.length >= 7 && popped === all.length && loaded) break;
                        await new Promise(r => setTimeout(r, 120));
                    }
                    await new Promise(r => setTimeout(r, 560));
                    const innerR = document.querySelector('.title-card-inner').getBoundingClientRect();
                    const cardR = document.querySelector('#day-title-card').getBoundingClientRect();
                    const polaroids = [...document.querySelectorAll('.camp-polaroid')];
                    let overlapsCenter = 0;
                    let brokenImgs = 0;
                    let clippedOutside = 0;
                    for (const p of polaroids) {
                        const im = p.querySelector('img');
                        if (!im || im.naturalWidth === 0) brokenImgs += 1;
                        const r = p.getBoundingClientRect();
                        if (r.left < innerR.right - 2 && r.right > innerR.left + 2 && r.top < innerR.bottom - 2 && r.bottom > innerR.top + 2) {
                            overlapsCenter += 1;
                        }
                        if (r.left < cardR.left - 8 || r.right > cardR.right + 8 || r.top < cardR.top - 8 || r.bottom > cardR.bottom + 8) {
                            clippedOutside += 1;
                        }
                    }
                    const leftEpochs = [...document.querySelectorAll('#title-card-photos-a .camp-polaroid')].map(p => Number(p.dataset.epoch));
                    const rightEpochs = [...document.querySelectorAll('#title-card-photos-b .camp-polaroid')].map(p => Number(p.dataset.epoch));
                    done({
                        shown,
                        totalPolaroids: polaroids.length,
                        categories: [...new Set(polaroids.map(p => p.dataset.category))],
                        leftEpochs,
                        rightEpochs,
                        minPolaroidWidth: Math.round(Math.min(...polaroids.map(p => p.getBoundingClientRect().width))),
                        poppedCount: document.querySelectorAll('.camp-polaroid.is-popped').length,
                        brokenImgs,
                        overlapsCenter,
                        clippedOutside,
                    });
                })();
            """)
            assert camp_card["shown"] and camp_card["totalPolaroids"] == 8 and camp_card["poppedCount"] == camp_card["totalPolaroids"], f"Blake Island camp Polaroids did not finish popping: {camp_card}"
            assert camp_card["leftEpochs"] == sorted(camp_card["leftEpochs"]) and camp_card["rightEpochs"] == sorted(camp_card["rightEpochs"]) and max(camp_card["leftEpochs"]) <= min(camp_card["rightEpochs"]), f"Desktop camp Polaroids not chronologically left->right: {camp_card}"
            assert set(camp_card["categories"]) == {"participants", "gear", "camp", "other"}, f"Blake Island Polaroids should balance all 4 categories: {camp_card['categories']}"
            assert camp_card["brokenImgs"] == 0 and camp_card["overlapsCenter"] == 0 and camp_card["clippedOutside"] == 0 and camp_card["minPolaroidWidth"] >= 150, f"Blake Island camp Polaroid layout/size failed: {camp_card}"
            client.screenshot(shot_dir / "desktop-day5-camp-card.png")
            client.eval("document.querySelector('#day-title-card').click();")
            print(f"[PASS] Desktop Trip Photos: underway toast (0 overlaps) + Lightbox + Day 5 camp collage ({camp_card['totalPolaroids']} Polaroids, 0 center overlaps) verified")

            # Deep link & Legacy ?date= URL verification + Stewart Day 3 forced paddling until Fox Island
            client.cmd("WebDriver:Navigate", {"url": f"{base_url}/?day=2026-07-19&t=7200&basemap=nautical"})
            wait_for_app_ready(client)
            deep = client.eval("""
                const stCam = document.querySelector('.closeup-card[data-rider-id="Stewart_M"]');
                const stPin = [...document.querySelectorAll('.rider-marker-icon')].find(el => (el.textContent || '').includes('Stewart'));
                return {
                    day: document.querySelector('#day-select').value,
                    basemap: document.querySelector('#basemap-select').value,
                    ariaNow: Number(document.querySelector('#scrubber-track').getAttribute('aria-valuenow')),
                    stewartCamPaddling: stCam?.dataset.paddling,
                    stewartPinPaddling: Boolean(stPin?.querySelector('.rider-pin-surfer.is-paddling')),
                };
            """)
            assert deep["day"] == "2026-07-19"
            assert deep["basemap"] == "nautical"
            assert abs(deep["ariaNow"] - 7200) <= 5, f"Deep link timestamp mismatch: {deep['ariaNow']}"
            assert deep["stewartCamPaddling"] == "1" and deep["stewartPinPaddling"] is True, f"Stewart must be forced paddling on Day 3 before Fox Island: {deep}"
            client.screenshot(shot_dir / "desktop-day3-stewart-paddling.png")

            # After Fox Island break (12:10 PM PDT = t+12600), Stewart switches cleanly to sailing!
            client.cmd("WebDriver:Navigate", {"url": f"{base_url}/?day=2026-07-19&t=12600"})
            wait_for_app_ready(client)
            after_fox = client.eval("""
                const stCam = document.querySelector('.closeup-card[data-rider-id="Stewart_M"]');
                const stPin = [...document.querySelectorAll('.rider-marker-icon')].find(el => (el.textContent || '').includes('Stewart'));
                return {
                    stewartCamPaddling: stCam?.dataset.paddling,
                    stewartPinPaddling: Boolean(stPin?.querySelector('.rider-pin-surfer.is-paddling')),
                };
            """)
            assert after_fox["stewartCamPaddling"] == "0" and after_fox["stewartPinPaddling"] is False, f"Stewart should sail after Fox Island: {after_fox}"

            client.cmd("WebDriver:Navigate", {"url": f"{base_url}/?date=2026-07-23&mode=relative"})
            wait_for_app_ready(client)
            legacy = client.eval("""
                return {
                    day: document.querySelector('#day-select').value,
                    mode: document.querySelector('#time-mode-select').value,
                };
            """)
            assert legacy["day"] == "2026-07-23" and legacy["mode"] == "aligned"
            print("[PASS] Deep-link moment sharing (?day&t&basemap) and legacy ?date=&mode=relative verified")

            # ----------------------------------------------------------------
            # 1b. Standard Tall Desktop 1440x960 (+25% Enlarged Gauges Check) & Ultrawide/Short 1600x600
            # ----------------------------------------------------------------
            client.cmd("WebDriver:SetWindowRect", {"width": 1440, "height": 960})
            client.cmd("WebDriver:Navigate", {"url": f"{base_url}/"})
            wait_for_app_ready(client)
            time.sleep(0.5)
            tall_desktop = client.eval("""
                const mapR = document.querySelector('#map').getBoundingClientRect();
                const zR = document.querySelector('.leaflet-control-zoom').getBoundingClientRect();
                const wR = document.querySelector('#wind-gauge').getBoundingClientRect();
                const wSvgR = document.querySelector('.wind-gauge-svg').getBoundingClientRect();
                const tR = document.querySelector('#tide-gauge').getBoundingClientRect();
                const sR = document.querySelector('#sun-dial').getBoundingClientRect();
                return {
                    innerH: window.innerHeight,
                    sunWidth: Math.round(sR.width),
                    windSvgWidth: Math.round(wSvgR.width),
                    leftGapPx: Math.round(sR.left - mapR.left),
                    clearsZoomVertically: wR.top >= zR.bottom - 1,
                    verticalStack: wR.bottom <= tR.top + 1 && tR.bottom <= sR.top + 1 && sR.bottom <= mapR.bottom - 1,
                };
            """)
            assert tall_desktop["sunWidth"] >= 208 and tall_desktop["windSvgWidth"] >= 108 and tall_desktop["leftGapPx"] <= 10 and tall_desktop["clearsZoomVertically"] and tall_desktop["verticalStack"], f"1440x960 enlarged desktop gauge check failed: {tall_desktop}"
            client.screenshot(shot_dir / "desktop-1440x960-enlarged.png")
            print(f"[PASS] Desktop 1440x960 (+25% gauges): sunWidth={tall_desktop['sunWidth']}px windSvg={tall_desktop['windSvgWidth']}px leftGap={tall_desktop['leftGapPx']}px clearsZoom=True")

            client.cmd("WebDriver:SetWindowRect", {"width": 1600, "height": 600})
            client.cmd("WebDriver:Navigate", {"url": f"{base_url}/"})
            wait_for_app_ready(client)
            time.sleep(0.5)
            wide_check = client.eval("""
                const sels = ['#wind-gauge', '#tide-gauge', '#sun-dial', '#closeup-dock', '#voyage-hud', '#leg-banner', '.leaflet-control-zoom'];
                const boxes = sels.map(sel => {
                    const el = document.querySelector(sel);
                    if (!el || el.hidden || getComputedStyle(el).display === 'none') return null;
                    const r = el.getBoundingClientRect();
                    return { sel, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
                }).filter(Boolean);
                const overlaps = [];
                for (let i = 0; i < boxes.length; i++) {
                    for (let j = i + 1; j < boxes.length; j++) {
                        const a = boxes[i], b = boxes[j];
                        if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) {
                            overlaps.push([a.sel, b.sel, a, b]);
                        }
                    }
                }
                const mapR = document.querySelector('#map').getBoundingClientRect();
                const zoomR = document.querySelector('.leaflet-control-zoom').getBoundingClientRect();
                const wR = document.querySelector('#wind-gauge').getBoundingClientRect();
                const tR = document.querySelector('#tide-gauge').getBoundingClientRect();
                const sR = document.querySelector('#sun-dial').getBoundingClientRect();
                return {
                    innerW: window.innerWidth,
                    innerH: window.innerHeight,
                    leftGapPx: Math.round(sR.left - mapR.left),
                    clearsZoomVertically: wR.top >= zoomR.bottom - 1,
                    verticalStack: wR.bottom <= tR.top + 1 && tR.bottom <= sR.top + 1 && sR.bottom <= mapR.bottom - 1,
                    boxes,
                    overlaps,
                };
            """)
            assert wide_check["overlaps"] == [] and wide_check["verticalStack"] and wide_check["leftGapPx"] <= 12 and wide_check["clearsZoomVertically"], f"1600x600 flush vertical left stack or overlap failed: {wide_check}"
            client.screenshot(shot_dir / "desktop-wide-1600x600.png")
            print(f"[PASS] Wide/Short 1600x600 zero overlay overlap ({len(wide_check['boxes'])} gauges/controls verified)")

            # ----------------------------------------------------------------
            # 2. Exact Mobile 360x800 and 390x844 Verification via exact CSS-pixel viewport harness
            # ----------------------------------------------------------------
            for label, mw, mh in [("mobile-360x800", 360, 800), ("mobile-390x844", 390, 844)]:
                client.cmd("WebDriver:SetWindowRect", {"width": max(600, mw + 60), "height": mh + 260})
                client.cmd("WebDriver:Navigate", {"url": f"{base_url}/"})
                # Build an exact mw x mh viewport iframe on same origin so true narrow CSS pixels are verified
                client.eval(
                    """
                    const [url, w, h] = arguments;
                    document.documentElement.style.cssText = 'margin:0;padding:0;height:auto;max-height:none;overflow:visible;background:#000;';
                    document.body.style.cssText = 'margin:0;padding:0;height:auto;max-height:none;overflow:visible;background:#000;';
                    document.body.replaceChildren();
                    const frame = document.createElement('iframe');
                    frame.id = 'mobile-viewport-frame';
                    frame.src = url;
                    frame.style.cssText = `display:block;border:0;width:${w}px;height:${h}px;`;
                    document.body.append(frame);
                    """,
                    [f"{base_url}/", mw, mh],
                )
                time.sleep(0.6)
                attach_error_listeners(client, "document.querySelector('#mobile-viewport-frame').contentWindow")
                wait_for_app_ready(client, "document.querySelector('#mobile-viewport-frame').contentWindow")
                time.sleep(0.5)

                mob = client.eval("""
                    const w = document.querySelector('#mobile-viewport-frame').contentWindow;
                    const d = w.document;
                    const playR = d.querySelector('#btn-play').getBoundingClientRect();
                    const scrubR = d.querySelector('#scrubber-track').getBoundingClientRect();
                    const mapR = d.querySelector('#map').getBoundingClientRect();
                    const drawerR = d.querySelector('#btn-drawer-toggle').getBoundingClientRect();
                    const bannerEl = d.querySelector('#leg-banner');
                    const bannerStyle = getComputedStyle(bannerEl);
                    const bannerVisible = bannerStyle.display !== 'none' && !bannerEl.hidden;
                    const bannerR = bannerEl.getBoundingClientRect();
                    const hudR = d.querySelector('#voyage-hud').getBoundingClientRect();
                    const bannerHudOverlap = bannerVisible &&
                        bannerR.left < hudR.right && bannerR.right > hudR.left &&
                        bannerR.top < hudR.bottom && bannerR.bottom > hudR.top;
                    const gaugeSels = ['#wind-gauge', '#tide-gauge', '#sun-dial', '#closeup-dock', '#voyage-hud', '.leaflet-control-zoom'];
                    const gaugeBoxes = gaugeSels.map(sel => {
                        const el = d.querySelector(sel);
                        if (!el || el.hidden || w.getComputedStyle(el).display === 'none') return null;
                        const r = el.getBoundingClientRect();
                        return { sel, left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
                    }).filter(Boolean);
                    const gaugeOverlaps = [];
                    for (let i = 0; i < gaugeBoxes.length; i++) {
                        for (let j = i + 1; j < gaugeBoxes.length; j++) {
                            const a = gaugeBoxes[i], b = gaugeBoxes[j];
                            if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) {
                                gaugeOverlaps.push([a.sel, b.sel, a, b]);
                            }
                        }
                    }
                    const labels = [...d.querySelectorAll('.rider-pin-label:not(.is-hidden)')].map(el => {
                        const r = el.getBoundingClientRect();
                        return { text: el.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
                    });
                    let labelOverlap = false;
                    for (let i = 0; i < labels.length; i++) {
                        for (let j = i + 1; j < labels.length; j++) {
                            if (labels[i].left < labels[j].right && labels[i].right > labels[j].left &&
                                labels[i].top < labels[j].bottom && labels[i].bottom > labels[j].top) {
                                labelOverlap = true;
                            }
                        }
                    }
                    const wR = d.querySelector('#wind-gauge').getBoundingClientRect();
                    const tR = d.querySelector('#tide-gauge').getBoundingClientRect();
                    const sR = d.querySelector('#sun-dial').getBoundingClientRect();
                    const cDockR = d.querySelector('#closeup-dock').getBoundingClientRect();
                    const cCards = [...d.querySelectorAll('.closeup-card')].map(el => el.getBoundingClientRect());
                    const mobileLeftStack = wR.bottom <= tR.top + 1 && tR.bottom <= sR.top + 1 && sR.left <= mapR.left + 16;
                    const mobileCamerasVerticalRight = cCards.length >= 2 &&
                        cDockR.right >= mapR.right - 16 &&
                        cCards[1].top >= cCards[0].bottom - 1;
                    return {
                        errors: w.__testErrors || [],
                        innerW: w.innerWidth,
                        innerH: w.innerHeight,
                        scrollW: d.documentElement.scrollWidth,
                        scrollY: w.scrollY,
                        mapHeight: Math.round(mapR.height),
                        playBottom: Math.round(playR.bottom),
                        scrubHeight: Math.round(scrubR.height),
                        scrubBottom: Math.round(scrubR.bottom),
                        drawerBottom: Math.round(drawerR.bottom),
                        svgCount: d.querySelectorAll('#map .leaflet-overlay-pane svg').length,
                        riderPinCount: d.querySelectorAll('.rider-marker-icon').length,
                        labelOverlap,
                        bannerHudOverlap,
                        gaugeOverlaps,
                        mobileLeftStack,
                        mobileCamerasVerticalRight,
                    };
                """)
                assert mob["errors"] == [], f"{label} JS errors: {mob['errors']}"
                assert mob["innerW"] == mw and mob["innerH"] == mh, f"{label} viewport mismatch: {mob}"
                assert mob["scrollW"] <= mob["innerW"], f"{label} horizontal overflow: {mob['scrollW']} > {mob['innerW']}"
                assert mob["scrollY"] == 0, f"{label} outer window scrolled"
                assert mob["mapHeight"] >= 450, f"{label} map too short: {mob['mapHeight']}px"
                assert mob["playBottom"] <= mh, f"{label} Play button below fold: {mob['playBottom']} > {mh}"
                assert mob["scrubHeight"] >= 44, f"{label} scrubber target < 44px: {mob['scrubHeight']}px"
                assert mob["scrubBottom"] <= mh, f"{label} scrubber below fold: {mob['scrubBottom']} > {mh}"
                assert mob["drawerBottom"] <= mh + 1, f"{label} drawer bar clipped: {mob['drawerBottom']} > {mh}"
                assert mob["svgCount"] == 1
                assert not mob["labelOverlap"], f"{label} overlapping rider labels"
                assert not mob["bannerHudOverlap"], f"{label} leg banner overlaps voyage HUD!"
                assert mob["gaugeOverlaps"] == [], f"{label} overlapping map gauges: {mob['gaugeOverlaps']}"
                assert mob["mobileLeftStack"], f"{label} expected Wind->Tide->Sun vertically on left edge"
                assert mob["mobileCamerasVerticalRight"], f"{label} expected closeup camera views vertically stacked on right edge"

                # Capture crisp exact-viewport screenshot of the iframe element
                frame_el = client.cmd("WebDriver:FindElement", {"using": "css selector", "value": "#mobile-viewport-frame"})["value"]
                elem_id = frame_el.get("element-6066-11e4-a52e-4f735466cecf")
                client.screenshot(shot_dir / f"{label}-all-days.png", elem_id=elem_id)

                # Persistent-DOM continuous Pointer & Touch Scrubbing Regression Check (outdoor-conditions-pwa!)
                scrub = client.eval_async("""
                    const done = arguments[0];
                    (async () => {
                        const w = document.querySelector('#mobile-viewport-frame').contentWindow;
                        const d = w.document;
                        const track = d.querySelector('#scrubber-track');
                        const rect = track.getBoundingClientRect();
                        let sameNode = true;
                        const pointerValues = [];

                        const steps = [0.05, 0.2, 0.35, 0.55, 0.75, 0.92];
                        track.dispatchEvent(new w.PointerEvent('pointerdown', {
                            bubbles: true, cancelable: true, pointerId: 1, button: 0,
                            clientX: rect.left + rect.width * steps[0], clientY: rect.top + rect.height / 2
                        }));
                        for (const f of steps) {
                            track.dispatchEvent(new w.PointerEvent('pointermove', {
                                bubbles: true, cancelable: true, pointerId: 1,
                                clientX: rect.left + rect.width * f, clientY: rect.top + rect.height / 2
                            }));
                            await new Promise(r => w.requestAnimationFrame(() => w.requestAnimationFrame(r)));
                            if (d.querySelector('#scrubber-track') !== track) sameNode = false;
                            pointerValues.push(Number(track.getAttribute('aria-valuenow')));
                        }
                        track.dispatchEvent(new w.PointerEvent('pointerup', {
                            bubbles: true, cancelable: true, pointerId: 1,
                            clientX: rect.left + rect.width * 0.92, clientY: rect.top + rect.height / 2
                        }));

                        // Cancelable touch scrubbing check (verifies touchmove.defaultPrevented === true)
                        let touchMovePrevented = false;
                        let touchStartPrevented = false;
                        const makeTouchEv = (type, frac) => {
                            const ev = new w.Event(type, { bubbles: true, cancelable: true });
                            ev.touches = type === 'touchend' ? [] : [{ clientX: rect.left + rect.width * frac, clientY: rect.top + rect.height / 2 }];
                            return ev;
                        };
                        const ts = makeTouchEv('touchstart', 0.15);
                        track.dispatchEvent(ts);
                        touchStartPrevented = ts.defaultPrevented;
                        const tm = makeTouchEv('touchmove', 0.65);
                        track.dispatchEvent(tm);
                        touchMovePrevented = tm.defaultPrevented;
                        await new Promise(r => w.requestAnimationFrame(() => w.requestAnimationFrame(r)));
                        const touchVal = Number(track.getAttribute('aria-valuenow'));
                        track.dispatchEvent(makeTouchEv('touchend', 0.65));
                        await new Promise(r => setTimeout(r, 250));
                        const centerAfterScrub = w.__salishDebug.getMapCenter();

                        // Also test opening bottom drawer on mobile and verifying zero overflow
                        d.querySelector('#btn-drawer-toggle').click();
                        await new Promise(r => setTimeout(r, 150));
                        const drawerOverflow = d.documentElement.scrollWidth > w.innerWidth;
                        const drawerRiderCards = d.querySelectorAll('.rider-card').length;

                        done({
                            sameNode,
                            pointerValues,
                            touchStartPrevented,
                            touchMovePrevented,
                            touchVal,
                            centerAfterScrub,
                            drawerOverflow,
                            drawerRiderCards,
                            riderPinCountAfterScrub: d.querySelectorAll('.rider-marker-icon').length,
                        });
                    })();
                """)
                assert scrub["sameNode"], f"{label}: scrubber DOM node was rebuilt during drag!"
                for i in range(1, len(scrub["pointerValues"])):
                    assert scrub["pointerValues"][i] > scrub["pointerValues"][i - 1], f"{label}: non-monotonic pointer scrub {scrub['pointerValues']}"
                assert scrub["touchStartPrevented"] and scrub["touchMovePrevented"], f"{label}: touch scrub did not preventDefault!"
                assert scrub["touchVal"] > 0, f"{label}: touch scrub did not update aria-valuenow"
                assert scrub["centerAfterScrub"]["lat"] > 47.45, f"{label}: Follow camera did not pan north to Day 5 after scrub! center={scrub['centerAfterScrub']}"
                assert not scrub["drawerOverflow"], f"{label}: mobile drawer caused horizontal overflow!"
                assert scrub["drawerRiderCards"] >= 2
                assert scrub["riderPinCountAfterScrub"] <= 3, f"{label}: tooltip/marker leak after scrubbing!"

                client.screenshot(shot_dir / f"{label}-drawer-open.png", elem_id=elem_id)

                if label == "mobile-390x844":
                    # Close bottom drawer and verify mobile underway photo toast + Blake Island camp collage
                    mob_photos = client.eval_async("""
                        const done = arguments[0];
                        (async () => {
                            const w = document.querySelector('#mobile-viewport-frame').contentWindow;
                            const d = w.document;
                            d.querySelector('#btn-drawer-toggle').click();
                            await new Promise(r => setTimeout(r, 150));
                            w.__salishDebug.showUnderwayPhotoSample('2026-07-19', 0);
                            const img = d.querySelector('#photo-toast-img');
                            for (let i = 0; i < 40 && !(img.complete && img.naturalWidth > 0); i++) {
                                await new Promise(r => setTimeout(r, 75));
                            }
                            await new Promise(r => setTimeout(r, 260));
                            const toastEl = d.querySelector('#photo-toast');
                            const tr = toastEl.getBoundingClientRect();
                            const toastOverlaps = [];
                            for (const sel of ['#voyage-hud', '#wind-gauge', '#tide-gauge', '#sun-dial', '#closeup-dock', '.leaflet-control-zoom']) {
                                const el = d.querySelector(sel);
                                if (!el || el.hidden || w.getComputedStyle(el).display === 'none') continue;
                                const r = el.getBoundingClientRect();
                                if (tr.left < r.right - 1 && tr.right > r.left + 1 && tr.top < r.bottom - 1 && tr.bottom > r.top + 1) {
                                    toastOverlaps.push(sel);
                                }
                            }
                            let sailorOverlaps = 0;
                            for (const el of d.querySelectorAll('.rider-marker-icon, .rider-pin-label:not(.is-hidden)')) {
                                const r = el.getBoundingClientRect();
                                if (r.width <= 1 || r.height <= 1) continue;
                                if (tr.left < r.right - 1 && tr.right > r.left + 1 && tr.top < r.bottom - 1 && tr.bottom > r.top + 1) {
                                    sailorOverlaps += 1;
                                }
                            }
                            done({
                                naturalWidth: img.naturalWidth,
                                toastWidth: Math.round(tr.width),
                                slot: toastEl.dataset.slot || '',
                                overflowX: d.documentElement.scrollWidth > w.innerWidth,
                                toastOverlaps,
                                sailorOverlaps,
                            });
                        })();
                    """)
                    assert mob_photos["naturalWidth"] > 0 and 120 <= mob_photos["toastWidth"] <= 220 and mob_photos["slot"] != "" and not mob_photos["overflowX"] and mob_photos["toastOverlaps"] == [] and mob_photos["sailorOverlaps"] == 0, f"Mobile dynamic underway photo failed: {mob_photos}"
                    client.screenshot(shot_dir / f"{label}-underway-photo.png", elem_id=elem_id)

                    mob_camp = client.eval_async("""
                        const done = arguments[0];
                        (async () => {
                            const w = document.querySelector('#mobile-viewport-frame').contentWindow;
                            const d = w.document;
                            d.querySelector('#photo-toast-close')?.click();
                            w.__salishDebug.showDayCardSample('2026-07-21');
                            for (let i = 0; i < 60; i++) {
                                const all = [...d.querySelectorAll('.camp-polaroid')];
                                const popped = d.querySelectorAll('.camp-polaroid.is-popped').length;
                                const loaded = all.every(el => {
                                    const im = el.querySelector('img');
                                    return im && im.complete && im.naturalWidth > 0;
                                });
                                if (all.length >= 7 && popped === all.length && loaded) break;
                                await new Promise(r => setTimeout(r, 120));
                            }
                            await new Promise(r => setTimeout(r, 380));
                            const innerR = d.querySelector('.title-card-inner').getBoundingClientRect();
                            const polaroids = [...d.querySelectorAll('.camp-polaroid')];
                            let overlapsCenter = 0;
                            let brokenImgs = 0;
                            for (const p of polaroids) {
                                const im = p.querySelector('img');
                                if (!im || im.naturalWidth === 0) brokenImgs += 1;
                                const r = p.getBoundingClientRect();
                                if (r.left < innerR.right - 2 && r.right > innerR.left + 2 && r.top < innerR.bottom - 2 && r.bottom > innerR.top + 2) {
                                    overlapsCenter += 1;
                                }
                            }
                            const topEpochs = [...d.querySelectorAll('#title-card-photos-a .camp-polaroid')].map(p => Number(p.dataset.epoch));
                            const botEpochs = [...d.querySelectorAll('#title-card-photos-b .camp-polaroid')].map(p => Number(p.dataset.epoch));
                            done({
                                totalPolaroids: polaroids.length,
                                poppedCount: d.querySelectorAll('.camp-polaroid.is-popped').length,
                                topEpochs,
                                botEpochs,
                                brokenImgs,
                                overlapsCenter,
                                overflowX: d.documentElement.scrollWidth > w.innerWidth,
                            });
                        })();
                    """)
                    assert mob_camp["totalPolaroids"] >= 7 and mob_camp["poppedCount"] == mob_camp["totalPolaroids"] and mob_camp["brokenImgs"] == 0 and mob_camp["overlapsCenter"] == 0 and not mob_camp["overflowX"], f"Mobile Day 5 camp card failed: {mob_camp}"
                    assert mob_camp["topEpochs"] == sorted(mob_camp["topEpochs"]) and mob_camp["botEpochs"] == sorted(mob_camp["botEpochs"]) and max(mob_camp["topEpochs"]) <= min(mob_camp["botEpochs"]), f"Mobile camp Polaroids not chronologically sorted: {mob_camp}"
                    client.screenshot(shot_dir / f"{label}-day5-camp-card.png", elem_id=elem_id)
                    print(f"[PASS] {label} Trip Photos: underway toast (0 overlaps) + Day 5 camp collage ({mob_camp['totalPolaroids']} Polaroids, 0 center overlaps) verified")

                print(f"[PASS] {label}: map={mob['mapHeight']}px playBottom={mob['playBottom']}px scrubH={mob['scrubHeight']}px scrubCenterLat={scrub['centerAfterScrub']['lat']:.3f} touchPreventDefault=True drawerOverflow=False")

        finally:
            client.close()
            ff.terminate()
            try:
                ff.wait(timeout=5)
            except subprocess.TimeoutExpired:
                ff.kill()


def verify_manifest_reload_freshness():
    """
    Intent: prove a returning browser with disk cache enabled immediately picks up a mutated
    unhashed catalog.json and fetches the newly referenced content-hashed day bundle on its very
    first return navigation (without a hard refresh).
    """
    with tempfile.TemporaryDirectory(prefix="salish-stage-") as stage_str:
        stage_dir = Path(stage_str)
        pub_dir = ROOT / "public"
        for item in pub_dir.iterdir():
            if item.name == "data":
                continue
            os.symlink(item, stage_dir / item.name)
        stage_data = stage_dir / "data"
        stage_days = stage_data / "days"
        stage_days.mkdir(parents=True)
        for item in (pub_dir / "data").iterdir():
            if item.name == "days":
                continue
            if item.name == "catalog.json":
                shutil.copy2(item, stage_data / "catalog.json")
            else:
                os.symlink(item, stage_data / item.name)
        for item in (pub_dir / "data" / "days").iterdir():
            os.symlink(item, stage_days / item.name)

        port = find_free_port()
        env = os.environ.copy()
        env["PORT"] = str(port)
        env["HOST"] = "127.0.0.1"
        env["PUBLIC_DIR"] = str(stage_dir)
        srv = subprocess.Popen(
            ["node", str(ROOT / "dev-server.mjs")],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        base_url = f"http://127.0.0.1:{port}"
        try:
            for _ in range(40):
                try:
                    with urllib.request.urlopen(f"{base_url}/data/catalog.json", timeout=2) as r:
                        if r.status == 200:
                            break
                except Exception:
                    time.sleep(0.1)
            else:
                raise RuntimeError("Staging dev-server.mjs failed to start")

            m_port = find_free_port()
            with tempfile.TemporaryDirectory(prefix="salish-ff-cache-") as profile:
                (Path(profile) / "user.js").write_text(
                    f'user_pref("marionette.port", {m_port});\n'
                    'user_pref("browser.cache.disk.enable", true);\n',
                    encoding="utf-8",
                )
                ff_env = os.environ.copy()
                ff_env["MOZ_DISABLE_CONTENT_SANDBOX"] = "1"
                ff = subprocess.Popen(
                    ["firefox", "--headless", "--marionette", "--profile", profile, "--no-remote"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    env=ff_env,
                )
                client = MarionetteClient(m_port)
                try:
                    client.cmd("WebDriver:NewSession", {"capabilities": {"alwaysMatch": {"pageLoadStrategy": "eager"}}})
                    client.cmd("WebDriver:SetWindowRect", {"width": 1280, "height": 800})
                    target_url = f"{base_url}/?day=2026-07-17"

                    # 1. Initial load caches v1 catalog.json + v1 Day 1 bundle in Firefox disk cache
                    client.cmd("WebDriver:Navigate", {"url": target_url})
                    wait_for_app_ready(client)
                    v1 = client.eval("""
                        const thStats = document.querySelector('.rider-card[data-rider-id="Thomas_M"] .rider-stats')?.textContent?.trim() || '';
                        const dayFiles = performance.getEntriesByType('resource')
                            .map(r => r.name)
                            .filter(n => n.includes('/data/days/2026-07-17'));
                        return { thStats, dayFiles };
                    """)
                    assert "4h 40m" in v1["thStats"], f"Unexpected v1 Day 1 stats: {v1}"

                    # 2. Mutate staged catalog.json to point Day 1 at a new content-hashed v2 bundle
                    cat_path = stage_data / "catalog.json"
                    cat = json.loads(cat_path.read_text(encoding="utf-8"))
                    orig_day1_file = cat["days"][0]["file"]
                    v2_rel = "days/2026-07-17.v2reload.json"
                    shutil.copy2(pub_dir / "data" / orig_day1_file, stage_data / v2_rel)
                    cat["days"][0]["file"] = v2_rel
                    for r in cat["days"][0]["riders"]:
                        if r["riderId"] == "Thomas_M":
                            r["durationSeconds"] = 12300  # 3h 25m sentinel
                    cat_path.write_text(json.dumps(cat), encoding="utf-8")

                    # 3. Simulate a returning visitor navigating back (NOT a hard refresh!)
                    client.cmd("WebDriver:Navigate", {"url": "about:blank"})
                    client.cmd("WebDriver:Navigate", {"url": target_url})
                    wait_for_app_ready(client)
                    v2 = client.eval("""
                        const thStats = document.querySelector('.rider-card[data-rider-id="Thomas_M"] .rider-stats')?.textContent?.trim() || '';
                        const dayFiles = performance.getEntriesByType('resource')
                            .map(r => r.name)
                            .filter(n => n.includes('/data/days/2026-07-17'));
                        return { thStats, dayFiles };
                    """)
                    assert any("2026-07-17.v2reload.json" in u for u in v2["dayFiles"]), (
                        f"Returning navigation served stale v1 catalog instead of v2 bundle: {v2}"
                    )
                    assert "3h 25m" in v2["thStats"], f"DOM did not reflect mutated v2 manifest on first return load: {v2}"
                    print("[PASS] Returning-browser reload-after-manifest-mutation: v1 -> mutated v2 loaded on first return navigation")
                finally:
                    client.close()
                    ff.terminate()
                    try:
                        ff.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        ff.kill()
        finally:
            srv.terminate()
            try:
                srv.wait(timeout=5)
            except subprocess.TimeoutExpired:
                srv.kill()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=None, help="Verify an already-running server URL (otherwise starts dev-server.mjs locally)")
    parser.add_argument("--screenshots", default="/tmp/salish-verify-shots", help="Directory to save verification PNG screenshots")
    args = parser.parse_args()

    server = None
    try:
        if args.url:
            base_url = args.url.rstrip("/")
        else:
            port = find_free_port()
            env = os.environ.copy()
            env["PORT"] = str(port)
            env["HOST"] = "127.0.0.1"
            server = subprocess.Popen(
                ["node", str(ROOT / "dev-server.mjs")],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            base_url = f"http://127.0.0.1:{port}"
            for _ in range(40):
                try:
                    with urllib.request.urlopen(f"{base_url}/data/catalog.json", timeout=2) as r:
                        if r.status == 200:
                            break
                except Exception:
                    time.sleep(0.15)
            else:
                raise RuntimeError("dev-server.mjs failed to start")

        run_suite(base_url, args.screenshots)
        if not args.url:
            verify_manifest_reload_freshness()
        print("\nALL BROWSER UI/UX AND PERFORMANCE CHECKS PASSED.")
        return 0
    finally:
        if server:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()


if __name__ == "__main__":
    sys.exit(main())
