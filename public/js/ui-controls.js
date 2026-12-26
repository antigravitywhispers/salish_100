/**
 * UI bindings: persistent-DOM touch scrubber, canonical rider cards, live Voyage HUD,
 * and mobile drawer controls.
 */

import { formatDurationShort } from "./timeline-engine.js";
import { classifyHeartRateZone } from "./track-codec.js";

/**
 * Lock mobile viewport height to window.visualViewport so Android Chrome/installed PWAs
 * never clip bottom transport or drawer controls beneath OS navigation bars.
 */
export function bindMobileViewportLock(onResize) {
  function syncAppHeight() {
    const vv = window.visualViewport;
    if (vv) {
      if (Math.abs((vv.scale ?? 1) - 1) > 0.02) return;
      document.documentElement.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
    } else {
      document.documentElement.style.setProperty("--app-height", `${window.innerHeight}px`);
    }
    onResize?.();
  }

  syncAppHeight();
  window.addEventListener("resize", syncAppHeight, { passive: true });
  window.visualViewport?.addEventListener("resize", syncAppHeight, { passive: true });
  window.visualViewport?.addEventListener("scroll", syncAppHeight, { passive: true });
}

/**
 * Bind a persistent-DOM timeline scrubber that never destroys its DOM element during drags.
 * Supports mouse/pen Pointer Events + explicit { passive: false } touch listeners so mobile
 * browsers never hijack horizontal scrubbing.
 */
export function createTimelineScrubber(trackEl, fillEl, thumbEl, chaptersEl, {
  onScrubStart,
  onScrubFraction,
  onScrubEnd,
  onStepFraction,
} = {}) {
  let dragging = false;
  let activePointerId = null;
  let pendingFraction = null;
  let rafId = 0;
  let lastFraction = 0;

  function fractionFromClientX(clientX) {
    const rect = trackEl.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  }

  function applyVisual(fraction) {
    lastFraction = Math.max(0, Math.min(1, fraction));
    const pct = `${(lastFraction * 100).toFixed(3)}%`;
    fillEl.style.width = pct;
    thumbEl.style.left = pct;
  }

  function flushPending() {
    rafId = 0;
    if (pendingFraction === null) return;
    const f = pendingFraction;
    pendingFraction = null;
    applyVisual(f);
    onScrubFraction?.(f);
  }

  function scheduleFraction(fraction) {
    pendingFraction = Math.max(0, Math.min(1, fraction));
    applyVisual(pendingFraction);
    if (!rafId) {
      rafId = requestAnimationFrame(flushPending);
    }
  }

  function startDrag(clientX, pointerId = null) {
    if (dragging) return;
    dragging = true;
    activePointerId = pointerId;
    trackEl.classList.add("is-dragging");
    onScrubStart?.();
    const f = fractionFromClientX(clientX);
    applyVisual(f);
    onScrubFraction?.(f);
  }

  function moveDrag(clientX) {
    if (!dragging) return;
    scheduleFraction(fractionFromClientX(clientX));
  }

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    activePointerId = null;
    trackEl.classList.remove("is-dragging");
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (pendingFraction !== null) {
      const f = pendingFraction;
      pendingFraction = null;
      applyVisual(f);
      onScrubFraction?.(f);
    }
    onScrubEnd?.();
  }

  trackEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (typeof trackEl.setPointerCapture === "function") {
      try {
        trackEl.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic pointer events in headless tests may omit active pointer registration
      }
    }
    startDrag(e.clientX, e.pointerId);
  });

  trackEl.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    moveDrag(e.clientX);
  });

  trackEl.addEventListener("pointerup", (e) => {
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    endDrag();
  });

  trackEl.addEventListener("pointercancel", () => {
    endDrag();
  });

  // Explicit non-passive touch listeners so mobile browsers cannot hijack horizontal scrubs
  trackEl.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length === 0) return;
      e.preventDefault();
      startDrag(e.touches[0].clientX);
    },
    { passive: false },
  );

  trackEl.addEventListener(
    "touchmove",
    (e) => {
      if (!dragging || e.touches.length === 0) return;
      e.preventDefault();
      moveDrag(e.touches[0].clientX);
    },
    { passive: false },
  );

  trackEl.addEventListener("touchend", () => {
    endDrag();
  });

  trackEl.addEventListener("touchcancel", () => {
    endDrag();
  });

  trackEl.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      onStepFraction?.(Math.min(1, lastFraction + step));
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      onStepFraction?.(Math.max(0, lastFraction - step));
    } else if (e.key === "Home") {
      e.preventDefault();
      onStepFraction?.(0);
    } else if (e.key === "End") {
      e.preventDefault();
      onStepFraction?.(1);
    }
  });

  function setPosition(fraction, { valueNow, valueMax, valueText } = {}) {
    if (!dragging) {
      applyVisual(fraction);
    }
    if (valueMax !== undefined) trackEl.setAttribute("aria-valuemax", String(Math.round(valueMax)));
    if (valueNow !== undefined) trackEl.setAttribute("aria-valuenow", String(Math.round(valueNow)));
    if (valueText !== undefined) trackEl.setAttribute("aria-valuetext", valueText);
  }

  function setChapters(chapters, totalSeconds) {
    chaptersEl.replaceChildren();
    if (!chapters || chapters.length <= 1 || !totalSeconds) return;
    for (let i = 0; i < chapters.length; i += 1) {
      const ch = chapters[i];
      if (i > 0) {
        const tick = document.createElement("span");
        tick.className = "scrubber-chapter-tick";
        tick.style.left = `${(ch.timelineStart / totalSeconds) * 100}%`;
        chaptersEl.append(tick);
      }
      const centerPct = ((ch.timelineStart + ch.spanSeconds * 0.5) / totalSeconds) * 100;
      const lbl = document.createElement("span");
      lbl.className = "scrubber-chapter-label";
      lbl.style.left = `${centerPct}%`;
      lbl.textContent = `D${ch.dayNumber}`;
      chaptersEl.append(lbl);
    }
  }

  return {
    setPosition,
    setChapters,
    isDragging: () => dragging,
  };
}

export function populateDaySelect(selectEl, catalog, activeDay) {
  selectEl.replaceChildren();
  const allOpt = document.createElement("option");
  allOpt.value = "all";
  allOpt.textContent = "All 7 Days · Olympia → Port Townsend";
  selectEl.append(allOpt);

  for (const day of catalog.days) {
    const opt = document.createElement("option");
    opt.value = day.id;
    opt.textContent = day.shortLabel;
    selectEl.append(opt);
  }
  selectEl.value = activeDay;
}

export function renderRiderCards(
  containerEl,
  catalog,
  { activeDay, visibleRiders, hrRiders = new Set(), onToggleRider, onToggleHr },
) {
  containerEl.replaceChildren();
  const dayMeta = activeDay === "all" ? null : catalog.days.find((d) => d.id === activeDay);
  let anyApproximate = false;

  for (const rider of catalog.riders) {
    const daySummary = dayMeta?.riders.find((r) => r.riderId === rider.id) ?? null;
    if (daySummary?.approximate) anyApproximate = true;
    const riderHasHr = Boolean(daySummary ? daySummary.hasHr : rider.hasHr);

    const absentOnDay = Boolean(dayMeta && !daySummary);
    const card = document.createElement("article");
    card.className = absentOnDay ? "rider-card is-absent-day" : "rider-card";
    card.dataset.riderId = rider.id;

    const head = document.createElement("div");
    head.className = "rider-card-head";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "rider-check";
    checkbox.autocomplete = "off";
    checkbox.checked = visibleRiders.has(rider.id);
    checkbox.setAttribute("aria-label", `Show ${rider.name}`);
    checkbox.addEventListener("change", () => onToggleRider(rider.id, checkbox.checked));

    const swatch = document.createElement("span");
    swatch.className = "rider-swatch";
    swatch.style.background = rider.color;

    const nameEl = document.createElement("span");
    nameEl.className = "rider-name";
    nameEl.textContent = rider.name;

    const distEl = document.createElement("span");
    distEl.className = "rider-distance";
    if (daySummary) {
      distEl.textContent = `${daySummary.distanceNm.toFixed(1)} nm`;
    } else if (absentOnDay) {
      distEl.textContent = "—";
    } else {
      distEl.textContent = `${rider.totalDistanceNm.toFixed(1)} nm`;
    }

    head.append(checkbox, swatch, nameEl, distEl);
    card.append(head);

    const stats = document.createElement("div");
    stats.className = "rider-stats";
    if (daySummary) {
      stats.innerHTML = `
        <span>${formatDurationShort(daySummary.durationSeconds)}</span>
        <span>Avg ${daySummary.avgSpeedKt.toFixed(1)} kt</span>
        <span>Max ${daySummary.maxSpeedKt.toFixed(1)} kt</span>
      `;
    } else if (absentOnDay) {
      stats.innerHTML = `<span>No track recorded on this leg</span>`;
    } else {
      const avgKt =
        rider.totalDurationSeconds > 0
          ? (rider.totalDistanceNm / (rider.totalDurationSeconds / 3600)).toFixed(1)
          : "0.0";
      stats.innerHTML = `
        <span>${rider.daysCompleted} days</span>
        <span>${formatDurationShort(rider.totalDurationSeconds)} total</span>
        <span>Avg ${avgKt} kt</span>
      `;
    }
    card.append(stats);

    const gearText = daySummary?.gear || rider.gear;
    if (gearText) {
      const gearEl = document.createElement("p");
      gearEl.className = "rider-gear";
      gearEl.textContent = gearText;
      card.append(gearEl);
    }

    if (daySummary?.incompleteNote) {
      const noteEl = document.createElement("p");
      noteEl.className = "rider-note";
      noteEl.textContent = `⚠ ${daySummary.incompleteNote}`;
      card.append(noteEl);
    }

    if (riderHasHr && onToggleHr) {
      const hrToggle = document.createElement("label");
      hrToggle.className = "rider-hr-toggle";
      const hrCheck = document.createElement("input");
      hrCheck.type = "checkbox";
      hrCheck.className = "rider-hr-check";
      hrCheck.autocomplete = "off";
      hrCheck.dataset.riderId = rider.id;
      hrCheck.checked = hrRiders.has(rider.id);
      hrCheck.setAttribute("aria-label", `Show ${rider.name} heart rate gauge`);
      hrCheck.addEventListener("change", () => onToggleHr(rider.id, hrCheck.checked));
      const heart = document.createElement("span");
      heart.className = "rider-hr-heart";
      heart.setAttribute("aria-hidden", "true");
      heart.textContent = "♥";
      const txt = document.createElement("span");
      const maxSuffix = (daySummary?.maxHr ?? rider.maxHr) ? ` (max ${daySummary?.maxHr ?? rider.maxHr})` : "";
      txt.textContent = `Heart rate gauge${maxSuffix}`;
      hrToggle.append(hrCheck, heart, txt);
      card.append(hrToggle);
    }

    containerEl.append(card);
  }

  return { anyApproximate };
}

const HR_ARC_LENGTH = 113.1; // Semicircle arc length for r=36 (pi * 36)

/**
 * Render and update per-racer heart-rate gauges without DOM churn.
 * Displays a full semicircular BPM tachometer when 1 sailor is active, and automatically
 * switches to compact horizontal pills when >1 sailor HR gauges are enabled.
 */
export function renderHeartRateGauges(containerEl, entries) {
  if (!containerEl) return;
  if (!entries || entries.length === 0) {
    containerEl.hidden = true;
    delete containerEl.dataset.layout;
    if (containerEl.childElementCount > 0) containerEl.replaceChildren();
    return;
  }

  containerEl.hidden = false;
  const layoutMode = entries.length > 1 ? "compact" : "single";
  if (containerEl.dataset.layout !== layoutMode) {
    containerEl.dataset.layout = layoutMode;
  }

  const activeIds = new Set(entries.map((e) => e.rider.id));
  for (const child of [...containerEl.children]) {
    if (!activeIds.has(child.dataset.riderId)) child.remove();
  }

  for (const item of entries) {
    let card = containerEl.querySelector(`.hr-card[data-rider-id="${CSS.escape(item.rider.id)}"]`);
    if (!card) {
      card = document.createElement("div");
      card.className = "hr-card";
      card.dataset.riderId = item.rider.id;
      card.innerHTML = `
        <div class="hr-card-head">
          <span class="hr-card-dot"></span>
          <span class="hr-card-name"></span>
          <span class="hr-compact-val">--</span>
          <span class="hr-card-heart" aria-hidden="true">♥</span>
        </div>
        <div class="hr-compact-meter" aria-hidden="true">
          <span class="hr-compact-fill"></span>
        </div>
        <svg class="hr-gauge-svg" viewBox="0 0 100 58" aria-hidden="true">
          <path class="hr-arc-bg" d="M 14 50 A 36 36 0 0 1 86 50"/>
          <path class="hr-arc-fill" d="M 14 50 A 36 36 0 0 1 86 50" stroke-dasharray="${HR_ARC_LENGTH}" stroke-dashoffset="${HR_ARC_LENGTH}"/>
          <text class="hr-bpm-num" x="50" y="42">--</text>
          <text class="hr-bpm-unit" x="50" y="53">bpm</text>
        </svg>
        <div class="hr-card-zone">--</div>
      `;
      card.querySelector(".hr-card-dot").style.background = item.rider.color;
      card.querySelector(".hr-card-name").textContent = item.rider.name;
      containerEl.append(card);
    }

    const bpm = Number.isFinite(item.hrBpm) && item.hrBpm > 0 ? Math.round(item.hrBpm) : null;
    const { zone, label } = classifyHeartRateZone(bpm);
    if (card.dataset.zone !== zone) card.dataset.zone = zone;

    const bpmText = bpm !== null ? String(bpm) : "--";
    const bpmEl = card.querySelector(".hr-bpm-num");
    if (bpmEl && bpmEl.textContent !== bpmText) bpmEl.textContent = bpmText;

    const compactValEl = card.querySelector(".hr-compact-val");
    const compactText = bpm !== null ? `${bpm} bpm` : "--";
    if (compactValEl && compactValEl.textContent !== compactText) {
      compactValEl.textContent = compactText;
    }

    const zoneEl = card.querySelector(".hr-card-zone");
    if (zoneEl && zoneEl.textContent !== label) zoneEl.textContent = label;

    // Map 45..185 bpm across 0..100% of both the semicircular arc and compact effort meter
    const frac = bpm !== null ? Math.max(0.04, Math.min(1, (bpm - 45) / 140)) : 0;
    const fillEl = card.querySelector(".hr-arc-fill");
    if (fillEl) {
      fillEl.setAttribute("stroke-dashoffset", (HR_ARC_LENGTH * (1 - frac)).toFixed(1));
    }
    const barEl = card.querySelector(".hr-compact-fill");
    if (barEl) {
      barEl.style.width = `${Math.round(frac * 100)}%`;
    }
  }
}

export function renderVoyageHud(listEl, emptyEl, entries) {
  const sorted = [...entries].sort((a, b) => b.progress - a.progress || b.distanceNm - a.distanceNm);
  emptyEl.hidden = sorted.length > 0;
  listEl.replaceChildren();

  for (const item of sorted) {
    const li = document.createElement("li");
    li.className = "hud-row";

    const dot = document.createElement("span");
    dot.className = "hud-dot";
    dot.style.background = item.rider.color;

    const name = document.createElement("span");
    name.className = "hud-name";
    name.textContent = item.rider.name;

    const metrics = document.createElement("span");
    metrics.className = "hud-metrics";
    const pct = Math.round(item.progress * 100);
    if (!item.state.started) {
      metrics.textContent = "Launch";
    } else if (item.state.finished) {
      metrics.textContent = `${item.distanceNm.toFixed(1)} nm · ${pct}%`;
    } else if (item.state.inGap) {
      metrics.textContent = `Stopped · ${pct}%`;
    } else {
      const dispSpeed = Number.isFinite(item.state.avgSpeedKt)
        ? item.state.avgSpeedKt
        : item.state.speedKt;
      metrics.textContent = `${dispSpeed.toFixed(1)} kt · ${pct}%`;
    }

    li.append(dot, name, metrics);
    listEl.append(li);
  }
}
