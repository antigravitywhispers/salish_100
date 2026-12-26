/**
 * Kerbal Space Program-inspired "Windsurfer Closeup" cockpit portrait cam.
 *
 * Pure mood/exertion telemetry mapper + zero-churn painterly SVG renderer:
 * - Speed controls emotional valence (stoked grin when planing -> happy -> annoyed -> frustrated doldrums).
 * - Heart rate (when recorded) controls physical exertion (calm -> rosy warm -> sweaty flustered -> redline).
 * - Sky backdrop syncs live with the Sun Dial phase (dawn, morning, midday, afternoon, golden, dusk, night).
 */

import {
  PADDLING_SPEED_THRESHOLD_KT,
  SUSTAINED_ANIMATION_MIN_SECONDS,
  isPaddlingSpeed,
  isSailingDownwind,
} from "./timeline-engine.js";

export const CLOSEUP_SPEED_THRESHOLDS = Object.freeze({
  frustratedMax: 1.3,
  annoyedMax: PADDLING_SPEED_THRESHOLD_KT, // <= 2.5 mph (~2.17 kt)
  neutralMax: 3.8, // 3.0 knots sits squarely in neutral (neither happy nor unhappy)
  happyMax: 6.2,
});

export const CLOSEUP_HR_THRESHOLDS = Object.freeze({
  calmMax: 105,
  warmMax: 128,
  flusteredMax: 148,
});

const CHARACTER_PRESETS = [
  {
    skinLight: "#f9d6b8",
    skinMid: "#e7b189",
    skinShadow: "#c4845c",
    hairDark: "#4e311d",
    hairMid: "#734b2e",
    hairLight: "#9a6b43",
    iris: "#2e6b8a",
    stubbleOpacity: 0.14,
    hairStyle: "wavy",
    hasGlasses: false,
  },
  {
    skinLight: "#f3c7a1",
    skinMid: "#dc9f73",
    skinShadow: "#b5744a",
    hairDark: "#241b17",
    hairMid: "#3e2f28",
    hairLight: "#614c42",
    iris: "#4f3a29",
    stubbleOpacity: 0.34,
    hairStyle: "swept",
    hasGlasses: true,
  },
  {
    skinLight: "#f7d1b2",
    skinMid: "#e3ae84",
    skinShadow: "#bd8159",
    hairDark: "#3c291b",
    hairMid: "#5b412c",
    hairLight: "#7e5d42",
    iris: "#3f654d",
    stubbleOpacity: 0.34,
    hairStyle: "short",
    hasGlasses: false,
  },
  {
    skinLight: "#e5b68f",
    skinMid: "#c98f64",
    skinShadow: "#9f663f",
    hairDark: "#2d3238",
    hairMid: "#4d565e",
    hairLight: "#7c8892",
    iris: "#3a4a5e",
    stubbleOpacity: 0.25,
    hairStyle: "swept",
    hasGlasses: false,
  },
];

function hashString(str) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) {
    h = (h * 31 + str.charCodeAt(i)) >>> 0;
  }
  return h;
}

function getCharacterPreset(riderId, index) {
  if (riderId === "Thomas_M") return CHARACTER_PRESETS[0];
  if (riderId === "Stewart_M") return CHARACTER_PRESETS[1];
  if (riderId === "Troy_V") return CHARACTER_PRESETS[2];
  const slot = Number.isInteger(index) ? index : hashString(String(riderId || ""));
  return CHARACTER_PRESETS[slot % CHARACTER_PRESETS.length];
}

/**
 * Randomly pick a realistic desk-bound mood for an absent sailor working at a computer
 * while friends are out windsurfing: neutral ("chill") vs upset ("annoyed" / "frustrated").
 */
export function pickWorkMood(rng = Math.random) {
  const r = typeof rng === "function" ? rng() : Math.random();
  if (r < 0.45) return "chill";
  if (r < 0.78) return "annoyed";
  return "frustrated";
}

/**
 * Pure telemetry -> facial mood & physical exertion state mapper.
 */
export function computeCloseupState({
  speedKt = 0,
  hrBpm = null,
  active = false,
  inGap = false,
  gapDurationSec = null,
  paddlingDurationSec = null,
  finished = false,
  working = false,
  workMood = null,
  bearingDeg = null,
  windFlowDeg = null,
} = {}) {
  if (working) {
    const deskMood =
      workMood === "chill" || workMood === "annoyed" || workMood === "frustrated"
        ? workMood
        : "annoyed";
    return {
      mood: deskMood,
      moodLabel: "At work",
      working: true,
      zen: false,
      celebrating: false,
      paddling: false,
      pumping: false,
      exertion: "calm",
      sweatDrops: 0,
      flushOpacity: 0,
      breathSec: deskMood === "frustrated" ? 1.45 : 2.3,
      hairFlutterSec: 2.6,
      waveSpeedSec: 3.0,
      sprayOpacity: 0,
      speedKt: 0,
      hrBpm: null,
    };
  }

  const safeSpeed = Number.isFinite(speedKt) && speedKt > 0 ? speedKt : 0;
  const hasHr = Number.isFinite(hrBpm) && hrBpm > 0;
  const safeHr = hasHr ? hrBpm : null;

  let mood = "chill";
  let moodLabel = "Ready";
  const downwind = Boolean(active && !inGap && isSailingDownwind(bearingDeg, windFlowDeg));
  const zenSustained =
    !Number.isFinite(gapDurationSec) || gapDurationSec >= SUSTAINED_ANIMATION_MIN_SECONDS;
  const zen = Boolean(inGap && zenSustained);
  const celebrating = Boolean(!active && !inGap && finished);
  const slowSpeed = Boolean(active && !inGap && isPaddlingSpeed(safeSpeed));
  const paddlingSustained =
    !Number.isFinite(paddlingDurationSec) ||
    paddlingDurationSec >= SUSTAINED_ANIMATION_MIN_SECONDS;
  const paddling = Boolean(slowSpeed && !downwind && paddlingSustained);
  const pumping = Boolean(slowSpeed && downwind);
  if (active && !inGap) {
    if (safeSpeed >= CLOSEUP_SPEED_THRESHOLDS.happyMax) {
      mood = "stoked";
      moodLabel = "Ripping!";
    } else if (safeSpeed >= CLOSEUP_SPEED_THRESHOLDS.neutralMax) {
      mood = "happy";
      moodLabel = "Sailing";
    } else if (safeSpeed > CLOSEUP_SPEED_THRESHOLDS.annoyedMax) {
      mood = "chill";
      moodLabel = "Cruising";
    } else if (safeSpeed >= CLOSEUP_SPEED_THRESHOLDS.frustratedMax) {
      mood = "annoyed";
      moodLabel = paddling ? "Paddling" : pumping ? "Pumping" : "Drifting";
    } else {
      mood = "frustrated";
      moodLabel = paddling ? "Doldrums" : pumping ? "Pumping" : "Drifting";
    }
  } else if (inGap) {
    mood = "chill";
    moodLabel = "Break";
  } else if (celebrating) {
    mood = "stoked";
    moodLabel = "Cheers!";
  }

  let exertion = "calm";
  let sweatDrops = 0;
  let flushOpacity = 0;
  let breathSec = zen ? 3.6 : celebrating ? 1.7 : pumping ? 0.95 : 2.6;
  if (hasHr && active && !inGap) {
    flushOpacity = Math.max(0, Math.min(0.92, (safeHr - 96) / 64));
    if (safeHr >= CLOSEUP_HR_THRESHOLDS.flusteredMax) {
      exertion = "redline";
      sweatDrops = 3;
      breathSec = 0.72;
    } else if (safeHr >= CLOSEUP_HR_THRESHOLDS.warmMax) {
      exertion = "flustered";
      sweatDrops = 2;
      breathSec = 1.08;
    } else if (safeHr >= CLOSEUP_HR_THRESHOLDS.calmMax) {
      exertion = "warm";
      sweatDrops = 1;
      breathSec = 1.65;
    } else {
      exertion = "calm";
      sweatDrops = 0;
      breathSec = 2.4;
    }
  }

  // Hair flutter and water spray intensity scale smoothly with speed
  const speedNorm = active && !inGap ? Math.max(0, Math.min(1, safeSpeed / 9.0)) : 0;
  const hairFlutterSec = Number((2.2 - speedNorm * 1.88).toFixed(2));
  const waveSpeedSec = Number((3.0 - speedNorm * 2.35).toFixed(2));
  const sprayOpacity =
    active && !inGap ? Number(Math.max(0, Math.min(1, (safeSpeed - 3.8) / 3.8)).toFixed(2)) : 0;

  return {
    mood,
    moodLabel,
    working: false,
    zen,
    celebrating,
    paddling,
    pumping,
    exertion,
    sweatDrops,
    flushOpacity: Number(flushOpacity.toFixed(2)),
    breathSec,
    hairFlutterSec,
    waveSpeedSec,
    sprayOpacity,
    speedKt: safeSpeed,
    hrBpm: safeHr ? Math.round(safeHr) : null,
  };
}

function buildHairPaths(style, ids, preset) {
  if (style === "short") {
    return `
      <path class="cu-hair-back" d="M 36.5 47 Q 36 30 47 23 Q 60 19 73 23 Q 84 30 83.5 47 Q 76 38 60 37 Q 44 38 36.5 47 Z" fill="${preset.hairDark}"/>
      <g class="cu-hair-top">
        <path d="M 37.5 43 Q 38 26 51 22 Q 60 20 69 22 Q 82 26 82.5 43 Q 75 33 60 32 Q 45 33 37.5 43 Z" fill="url(#${ids.hair})"/>
        <path d="M 46 26 Q 60 22 74 26 Q 64 27.5 54 28 Z" fill="${preset.hairLight}" opacity="0.62"/>
      </g>
    `;
  }
  if (style === "swept") {
    return `
      <path class="cu-hair-back" d="M 33 52 Q 29 31 44 21 Q 61 13 78 22 Q 91 31 87 52 Q 80 41 60 39 Q 40 41 33 52 Z" fill="${preset.hairDark}"/>
      <g class="cu-hair-top">
        <path d="M 35 44 Q 36 22 55 17 Q 76 14 86 29 Q 90 36 85 44 Q 77 32 63 30 Q 48 28 35 44 Z" fill="url(#${ids.hair})"/>
        <path class="cu-hair-tuft" d="M 43 25 Q 58 17 76 23 Q 64 24 53 27 Z" fill="${preset.hairLight}" opacity="0.65"/>
        <path class="cu-hair-tuft" d="M 76 22 Q 88 23 94 18 Q 89 30 81 32 Z" fill="${preset.hairMid}"/>
      </g>
    `;
  }
  if (style === "tufted") {
    return `
      <path class="cu-hair-back" d="M 34 53 Q 29 30 46 20 Q 62 14 79 21 Q 92 32 86 53 Q 76 41 60 40 Q 43 41 34 53 Z" fill="${preset.hairDark}"/>
      <g class="cu-hair-top">
        <path d="M 36 45 Q 37 21 57 16 Q 76 15 85 32 Q 88 38 84 45 Q 75 32 61 30 Q 46 29 36 45 Z" fill="url(#${ids.hair})"/>
        <path class="cu-hair-tuft" d="M 52 18 Q 61 10 71 16 Q 63 19 56 22 Z" fill="${preset.hairLight}" opacity="0.7"/>
        <path class="cu-hair-tuft" d="M 36 33 Q 28 28 30 21 Q 38 25 43 30 Z" fill="${preset.hairMid}"/>
      </g>
    `;
  }
  // Default wavy tousled windsurfer hair (clean hairline — no floating forehead band)
  return `
    <path class="cu-hair-back" d="M 33 53 Q 28 31 43 20 Q 60 12 78 20 Q 92 30 87 53 Q 78 41 60 40 Q 41 41 33 53 Z" fill="${preset.hairDark}"/>
    <g class="cu-hair-top">
      <path d="M 35 45 Q 35 23 54 17 Q 74 13 85 28 Q 89 36 85 45 Q 75 32 62 30 Q 47 29 35 45 Z" fill="url(#${ids.hair})"/>
      <path class="cu-hair-tuft" d="M 46 23 Q 60 15 74 21 Q 62 23 52 26 Z" fill="${preset.hairLight}" opacity="0.72"/>
      <path class="cu-hair-tuft" d="M 73 19 Q 86 16 93 12 Q 88 25 80 29 Z" fill="${preset.hairMid}"/>
      <path class="cu-hair-tuft" d="M 40 27 Q 31 23 27 18 Q 35 28 41 33 Z" fill="${preset.hairMid}"/>
    </g>
  `;
}

function buildHeadOverlayHair(style, ids, preset) {
  // Soft top-only hair sweep rendered in front of the top crown of the face (strictly above y=36 so forehead stays completely clear)
  if (style === "short") {
    return `<path class="cu-hair-front" d="M 39.5 38 Q 46 26.5 60 26 Q 74 26.5 80.5 38 Q 73 32 60 31.5 Q 47 32 39.5 38 Z" fill="url(#${ids.hair})"/>`;
  }
  if (style === "swept") {
    return `<path class="cu-hair-front" d="M 39 39 Q 47 24 66 23 Q 79 24 83 37 Q 75 29 61 29 Q 48 29 39 39 Z" fill="url(#${ids.hair})"/>`;
  }
  if (style === "tufted") {
    return `<path class="cu-hair-front" d="M 40 38 Q 49 23 65 23 Q 77 24 82 37 Q 73 29 60 28 Q 49 29 40 38 Z" fill="url(#${ids.hair})"/>`;
  }
  return `<path class="cu-hair-front" d="M 39 39 Q 47 23 64 23 Q 78 24 82 38 Q 73 29 61 28 Q 48 29 39 39 Z" fill="url(#${ids.hair})"/>`;
}

function buildGlassesMarkup(preset) {
  if (!preset?.hasGlasses) return "";
  return `
    <g class="cu-glasses" aria-hidden="true">
      <path d="M 36.2 53.0 L 39.4 53.0 M 80.6 53.0 L 83.8 53.0" stroke="#1b222a" stroke-width="2.1" stroke-linecap="round"/>
      <ellipse cx="48.8" cy="54.2" rx="9.4" ry="8.7" fill="rgba(205, 240, 255, 0.2)" stroke="#1b222a" stroke-width="2.2"/>
      <ellipse cx="71.2" cy="54.2" rx="9.4" ry="8.7" fill="rgba(205, 240, 255, 0.2)" stroke="#1b222a" stroke-width="2.2"/>
      <path d="M 58.1 52.8 Q 60 50.6 61.9 52.8" fill="none" stroke="#1b222a" stroke-width="2.1" stroke-linecap="round"/>
      <path d="M 43.2 50.2 Q 45.2 47.9 48.2 48.3" fill="none" stroke="rgba(255, 255, 255, 0.72)" stroke-width="1.3" stroke-linecap="round"/>
      <path d="M 65.6 50.2 Q 67.6 47.9 70.6 48.3" fill="none" stroke="rgba(255, 255, 255, 0.72)" stroke-width="1.3" stroke-linecap="round"/>
    </g>
  `;
}

function buildWorkingDeskGroup(ids, preset, accent) {
  return `
        <!-- Absent-day office desk cam: stuck working at a computer while friends are sailing -->
        <g class="cu-action-working">
          <!-- Indoor office wall & cool fluorescent ceiling wash -->
          <rect x="0" y="0" width="120" height="124" fill="#2b3744"/>
          <rect x="0" y="0" width="120" height="22" fill="rgba(218, 238, 255, 0.14)"/>
          <rect x="34" y="3" width="52" height="4" rx="2" fill="#e8f5ff" opacity="0.72"/>
          <!-- Framed Puget Sound windsurfing poster on office wall behind him -->
          <g transform="translate(8 14)">
            <rect x="0" y="0" width="26" height="20" rx="1.8" fill="#18222c" stroke="#53687b" stroke-width="1.2"/>
            <rect x="2" y="2" width="22" height="9" fill="#5da6d6"/>
            <rect x="2" y="11" width="22" height="7" fill="#1b5878"/>
            <path d="M 12 13 L 12 4 Q 18 6 17 13 Z" fill="${accent}"/>
            <line x1="8" y1="14" x2="18" y2="14" stroke="#edf4f7" stroke-width="1.2" stroke-linecap="round"/>
          </g>
          <!-- Mini sticky notes on cubicle wall (right side) -->
          <rect x="92" y="17" width="11" height="11" rx="1" fill="#fde68a" opacity="0.88" transform="rotate(4 97 22)"/>
          <rect x="102" y="26" width="10" height="10" rx="1" fill="#93c5fd" opacity="0.82" transform="rotate(-5 107 31)"/>

          <!-- High-back mesh office chair behind shoulders -->
          <path d="M 30 98 Q 29 52 44 46 L 76 46 Q 91 52 90 98 Z" fill="#161f28" stroke="#0c1218" stroke-width="1.5"/>
          <path d="M 36 56 L 84 56 M 35 66 L 85 66 M 34 76 L 86 76" stroke="rgba(255,255,255,0.08)" stroke-width="1"/>

          <!-- Sailor hunched at desk -->
          <g class="cu-work-rig">
            <!-- Clothed office button-up shirt & tie (when Troy mode is OFF) -->
            <g class="cu-torso-clothed">
              <path d="M 27 104 Q 32 72 48 66 L 72 66 Q 88 72 93 104 Z" fill="#cddbe8" stroke="#182430" stroke-width="1.4"/>
              <path d="M 50 66 L 60 77 L 70 66" fill="none" stroke="#8aa0b5" stroke-width="1.2"/>
              <path d="M 58 74 L 62 74 L 63.5 96 L 60 100 L 56.5 96 Z" fill="#325270" stroke="#182430" stroke-width="0.9"/>
            </g>
            <!-- Shirtless at desk (when Troy mode is ON!) -->
            <g class="cu-torso-shirtless">
              <path d="M 27 104 Q 32 72 48 66 L 72 66 Q 88 72 93 104 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.4"/>
              <path d="M 45 74 Q 53 77 58 75 M 75 74 Q 67 77 62 75" fill="none" stroke="${preset.skinShadow}" stroke-width="1.25" opacity="0.7" stroke-linecap="round"/>
              <path d="M 41 87 Q 51 91 58 87 M 79 87 Q 69 91 62 87" fill="none" stroke="${preset.skinShadow}" stroke-width="1.2" opacity="0.58" stroke-linecap="round"/>
              <line x1="60" y1="77" x2="60" y2="94" stroke="${preset.skinShadow}" stroke-width="0.95" opacity="0.35" stroke-linecap="round"/>
            </g>

            <!-- Neck -->
            <path d="M 52 57 L 52 70 Q 60 74 68 70 L 68 57 Z" fill="${preset.skinShadow}"/>

            <!-- Expressive head looking down/forward at screen (switches between neutral & upset!) -->
            <g transform="translate(17 3) scale(0.72)">
              <g class="cu-head">
                <ellipse cx="35" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
                <ellipse cx="85" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
                ${buildHairPaths(preset.hairStyle, ids, preset)}
                <path d="M 37 52 C 37 33 46 26 60 26 C 74 26 83 33 83 52 C 83 68 74 83 60 84 C 46 83 37 68 37 52 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.2"/>
                <!-- Cool blue computer monitor glow across lower face -->
                <ellipse class="cu-work-screen-glow" cx="60" cy="60" rx="22" ry="20" fill="#7dd3fc" opacity="0.22"/>
                <path d="M 41 65 Q 60 87 79 65 Q 74 82 60 84 Q 46 82 41 65 Z" fill="#4f3728" opacity="${preset.stubbleOpacity}"/>
                <g class="cu-eyes">
                  <g class="cu-eye cu-eye-left">
                    <ellipse class="cu-sclera" cx="49.5" cy="54" rx="5.3" ry="4.4" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                    <circle class="cu-iris" cx="49.8" cy="55.0" r="2.6" fill="${preset.iris}"/>
                    <circle class="cu-pupil" cx="49.8" cy="55.0" r="1.4" fill="#10151a"/>
                    <circle cx="51.0" cy="53.6" r="1.0" fill="#ffffff"/>
                    <rect class="cu-eyelid" x="43.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
                  </g>
                  <g class="cu-eye cu-eye-right">
                    <ellipse class="cu-sclera" cx="70.5" cy="54" rx="5.3" ry="4.4" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                    <circle class="cu-iris" cx="70.2" cy="55.0" r="2.6" fill="${preset.iris}"/>
                    <circle class="cu-pupil" cx="70.2" cy="55.0" r="1.4" fill="#10151a"/>
                    <circle cx="71.4" cy="53.6" r="1.0" fill="#ffffff"/>
                    <rect class="cu-eyelid" x="64.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
                  </g>
                </g>
                <path class="cu-brow cu-brow-left" d="M 43 46.5 Q 49.5 44.2 55.5 46.2" fill="none" stroke="${preset.hairDark}" stroke-width="2.5" stroke-linecap="round"/>
                <path class="cu-brow cu-brow-right" d="M 64.5 46.2 Q 70.5 44.2 77 46.5" fill="none" stroke="${preset.hairDark}" stroke-width="2.5" stroke-linecap="round"/>
                <path d="M 60 53 L 58.6 62.2 Q 60.4 64 62.6 62.4" fill="none" stroke="${preset.skinShadow}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                ${buildGlassesMarkup(preset)}
                <g class="cu-mouth cu-mouth-chill">
                  <path d="M 53.5 72 Q 60 72.3 66.5 72" fill="none" stroke="#4a261d" stroke-width="2" stroke-linecap="round"/>
                </g>
                <g class="cu-mouth cu-mouth-annoyed">
                  <path d="M 51.5 74.2 Q 60 69.8 68.5 74.4" fill="none" stroke="#4a261d" stroke-width="2.2" stroke-linecap="round"/>
                </g>
                <g class="cu-mouth cu-mouth-frustrated">
                  <rect x="50.5" y="69.5" width="19" height="6.2" rx="2.6" fill="#ffffff" stroke="#3b1f1a" stroke-width="1.4"/>
                  <line x1="51" y1="72.6" x2="69" y2="72.6" stroke="#3b1f1a" stroke-width="1"/>
                  <line x1="56.5" y1="69.8" x2="56.5" y2="75.4" stroke="#3b1f1a" stroke-width="0.9"/>
                  <line x1="63.5" y1="69.8" x2="63.5" y2="75.4" stroke="#3b1f1a" stroke-width="0.9"/>
                </g>
                ${buildHeadOverlayHair(preset.hairStyle, ids, preset)}
                <g class="cu-puff">
                  <path d="M 78 71 Q 87 69 91 65" fill="none" stroke="rgba(255,255,255,0.78)" stroke-width="1.8" stroke-linecap="round"/>
                  <circle cx="94" cy="64" r="2.2" fill="rgba(255,255,255,0.62)"/>
                </g>
              </g>
            </g>

            <!-- Typing hands tapping keyboard behind the laptop lid -->
            <circle class="cu-work-hand-l" cx="42" cy="97" r="4.2" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
            <circle class="cu-work-hand-r" cx="78" cy="97" r="4.2" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
          </g>

          <!-- Desk surface -->
          <rect x="0" y="99" width="120" height="25" fill="#4b3a2e" stroke="#241a13" stroke-width="1.3"/>
          <line x1="0" y1="101" x2="120" y2="101" stroke="rgba(255,255,255,0.12)" stroke-width="1"/>

          <!-- Coffee mug with rising steam on right of desk -->
          <g transform="translate(94 86)">
            <path class="cu-work-steam" d="M 5 -1 Q 3 -5 6 -8 M 10 0 Q 12 -4 9 -7" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="1.1" stroke-linecap="round"/>
            <path d="M 14 5 Q 19 5 19 9 Q 19 13 14 13" fill="none" stroke="#e2e8f0" stroke-width="2" stroke-linecap="round"/>
            <rect x="2" y="2" width="12" height="14" rx="2.2" fill="#f1f5f9" stroke="#1e293b" stroke-width="1.1"/>
            <rect x="4" y="6" width="8" height="4" rx="1" fill="${accent}" opacity="0.85"/>
          </g>

          <!-- Silver laptop lid & screen glow facing Troy in foreground -->
          <path class="cu-work-screen-glow" d="M 27 84 L 93 84 L 84 62 L 36 62 Z" fill="#7dd3fc" opacity="0.16"/>
          <path d="M 26 118 L 30 85 Q 31 82 34 82 L 86 82 Q 89 82 90 85 L 94 118 Z" fill="#cbd5e1" stroke="#0f172a" stroke-width="1.5" stroke-linejoin="round"/>
          <path d="M 32 86 L 88 86 L 91 115 L 29 115 Z" fill="#94a3b8"/>
          <!-- Glowing emblem on back of laptop lid -->
          <circle cx="60" cy="100" r="4.2" fill="#e0f2fe" opacity="0.85"/>
          <rect x="18" y="117" width="84" height="5" rx="2" fill="#64748b" stroke="#0f172a" stroke-width="1.2"/>
        </g>
  `;
}

function buildPortraitSvg(rider, index) {
  const safeKey = String(rider.id).replace(/[^a-zA-Z0-9_-]/g, "_");
  const ids = {
    sky: `cu-sky-${safeKey}`,
    skin: `cu-skin-${safeKey}`,
    hair: `cu-hair-${safeKey}`,
    blush: `cu-blush-${safeKey}`,
    water: `cu-water-${safeKey}`,
    clip: `cu-clip-${safeKey}`,
  };
  const preset = getCharacterPreset(rider.id, index);
  const accent = rider.color || "#39c5f3";

  return `
    <svg class="closeup-svg" viewBox="0 0 120 124" role="img" aria-hidden="true">
      <defs>
        <clipPath id="${ids.clip}">
          <rect x="0" y="0" width="120" height="124" rx="7"/>
        </clipPath>
        <linearGradient id="${ids.sky}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--cu-sky-top)"/>
          <stop offset="68%" stop-color="var(--cu-sky-mid)"/>
          <stop offset="100%" stop-color="var(--cu-sky-horizon)"/>
        </linearGradient>
        <linearGradient id="${ids.water}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--cu-water-top)"/>
          <stop offset="100%" stop-color="var(--cu-water-deep)"/>
        </linearGradient>
        <radialGradient id="${ids.skin}" cx="46%" cy="38%" r="58%">
          <stop offset="0%" stop-color="${preset.skinLight}"/>
          <stop offset="66%" stop-color="${preset.skinMid}"/>
          <stop offset="100%" stop-color="${preset.skinShadow}"/>
        </radialGradient>
        <linearGradient id="${ids.hair}" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${preset.hairLight}"/>
          <stop offset="52%" stop-color="${preset.hairMid}"/>
          <stop offset="100%" stop-color="${preset.hairDark}"/>
        </linearGradient>
        <radialGradient id="${ids.blush}" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#ff4d4d" stop-opacity="0.82"/>
          <stop offset="65%" stop-color="#ff5e57" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="#ff5e57" stop-opacity="0"/>
        </radialGradient>
      </defs>

      <g clip-path="url(#${ids.clip})">
        <g class="cu-portrait-scene">
        <!-- Live Puget Sound sky, Olympic ridges, sail corner, and moving water -->
        <rect x="0" y="0" width="120" height="124" fill="url(#${ids.sky})"/>
        <g class="cu-horizon">
          <path d="M -8 76 Q 18 62 42 71 Q 70 57 98 69 Q 112 63 128 73 L 128 84 L -8 84 Z" fill="var(--cu-hills)" opacity="0.72"/>
          <rect x="-8" y="76" width="136" height="54" fill="url(#${ids.water})"/>
          <g class="cu-waves">
            <path d="M -20 84 Q -5 81 10 84 T 40 84 T 70 84 T 100 84 T 130 84 T 160 84" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1.4"/>
            <path d="M -15 95 Q 2 92 18 95 T 52 95 T 86 95 T 120 95 T 154 95" fill="none" stroke="rgba(255,255,255,0.2)" stroke-width="1.2"/>
          </g>
        </g>

        <!-- Subtle zen aura behind portrait during Break state -->
        <g class="cu-zen-halo-face" aria-hidden="true">
          <circle cx="60" cy="58" r="34" fill="none" stroke="rgba(165,243,252,0.52)" stroke-width="1.6" stroke-dasharray="4 4"/>
          <circle cx="60" cy="58" r="44" fill="none" stroke="rgba(253,230,138,0.34)" stroke-width="1.1"/>
        </g>

        <!-- Hint of colored windsurf sail + mast edge behind sailor -->
        <path d="M -4 -2 L 26 -2 Q 16 42 12 88 L -4 88 Z" fill="${accent}" opacity="0.28"/>
        <line x1="22" y1="-2" x2="10" y2="92" stroke="rgba(255,255,255,0.22)" stroke-width="2.2"/>

        <!-- Animated sailor rig (bobbing with swell + breathing heave from HR) -->
        <g class="cu-rig">
          <!-- Clothed neoprene wetsuit shoulders + PFD vest in sailor track color -->
          <g class="cu-torso-clothed">
            <path d="M 16 126 Q 21 95 45 89 L 75 89 Q 99 95 104 126 Z" fill="#1b2630" stroke="#0c141b" stroke-width="1.6"/>
            <path d="M 32 126 L 37 92 L 50 90 L 53 126 Z" fill="${accent}" opacity="0.92" stroke="#0c141b" stroke-width="1.2"/>
            <path d="M 88 126 L 83 92 L 70 90 L 67 126 Z" fill="${accent}" opacity="0.92" stroke="#0c141b" stroke-width="1.2"/>
            <rect x="49" y="102" width="22" height="5" rx="2" fill="#0f1820" stroke="rgba(255,255,255,0.22)" stroke-width="0.9"/>
            <rect x="57" y="101" width="6" height="7" rx="1.2" fill="#344858"/>
          </g>
          <!-- Troy mode: shirtless tanned shoulders, collarbones, and bare chest -->
          <g class="cu-torso-shirtless">
            <path d="M 16 126 Q 21 94 45 89 L 75 89 Q 99 94 104 126 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.5"/>
            <path d="M 41 96 Q 51 99 58 98 M 79 96 Q 69 99 62 98" fill="none" stroke="${preset.skinShadow}" stroke-width="1.4" stroke-linecap="round" opacity="0.72"/>
            <path d="M 31 113 Q 45 119 57 114 M 89 113 Q 75 119 63 114" fill="none" stroke="${preset.skinShadow}" stroke-width="1.45" stroke-linecap="round" opacity="0.62"/>
            <line x1="60" y1="99" x2="60" y2="117" stroke="${preset.skinShadow}" stroke-width="1.15" opacity="0.38" stroke-linecap="round"/>
            <ellipse cx="44" cy="107" rx="10" ry="5" fill="#ffffff" opacity="0.12"/>
            <ellipse cx="76" cy="107" rx="10" ry="5" fill="#ffffff" opacity="0.12"/>
          </g>

          <!-- Neck + chin shadow -->
          <path d="M 50 76 L 50 92 Q 60 97 70 92 L 70 76 Z" fill="${preset.skinShadow}"/>
          <ellipse cx="60" cy="83" rx="10" ry="5.5" fill="#7c4b30" opacity="0.34"/>

          <!-- Head & animated face group -->
          <g class="cu-head">
            <!-- Ears -->
            <ellipse cx="35" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
            <path d="M 34.4 56 Q 32.8 59 34.8 62" fill="none" stroke="${preset.skinShadow}" stroke-width="1.1" stroke-linecap="round"/>
            <ellipse cx="85" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
            <path d="M 85.6 56 Q 87.2 59 85.2 62" fill="none" stroke="${preset.skinShadow}" stroke-width="1.1" stroke-linecap="round"/>

            <!-- Back & top wind-blown hair -->
            ${buildHairPaths(preset.hairStyle, ids, preset)}

            <!-- Sculpted semi-realistic face oval -->
            <path d="M 37 52 C 37 33 46 26 60 26 C 74 26 83 33 83 52 C 83 68 74 83 60 84 C 46 83 37 68 37 52 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.15"/>
            <!-- Subtle forehead & cheekbone specular highlight -->
            <ellipse cx="56" cy="39" rx="11" ry="4.5" fill="#ffffff" opacity="0.14"/>
            <!-- Light coastal jaw stubble/shading -->
            <path d="M 41 65 Q 60 87 79 65 Q 74 82 60 84 Q 46 82 41 65 Z" fill="#4f3728" opacity="${preset.stubbleOpacity}"/>

            <!-- Dynamic HR exertion flush (cheeks + nose bridge) -->
            <g class="cu-flush" style="opacity:0">
              <ellipse cx="46" cy="63" rx="10" ry="6.5" fill="url(#${ids.blush})"/>
              <ellipse cx="74" cy="63" rx="10" ry="6.5" fill="url(#${ids.blush})"/>
              <ellipse cx="60" cy="59" rx="6" ry="3.5" fill="url(#${ids.blush})" opacity="0.55"/>
            </g>

            <!-- Eyes with iris, catchlight, and blinking eyelids -->
            <g class="cu-eyes">
              <g class="cu-eye cu-eye-left">
                <ellipse class="cu-sclera" cx="49.5" cy="54" rx="5.3" ry="4.6" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                <circle class="cu-iris" cx="49.8" cy="54.2" r="2.7" fill="${preset.iris}"/>
                <circle class="cu-pupil" cx="49.8" cy="54.2" r="1.4" fill="#10151a"/>
                <circle cx="51.1" cy="52.8" r="1.05" fill="#ffffff"/>
                <path class="cu-eye-happy-arc" d="M 44 55 Q 49.5 50 55 55" fill="none" stroke="#2d1e15" stroke-width="2.1" stroke-linecap="round"/>
                <path class="cu-eye-zen-arc" d="M 44 54 Q 49.5 58.2 55 54" fill="none" stroke="#2d1e15" stroke-width="2.1" stroke-linecap="round"/>
                <rect class="cu-eyelid" x="43.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
              </g>
              <g class="cu-eye cu-eye-right">
                <ellipse class="cu-sclera" cx="70.5" cy="54" rx="5.3" ry="4.6" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                <circle class="cu-iris" cx="70.2" cy="54.2" r="2.7" fill="${preset.iris}"/>
                <circle class="cu-pupil" cx="70.2" cy="54.2" r="1.4" fill="#10151a"/>
                <circle cx="71.5" cy="52.8" r="1.05" fill="#ffffff"/>
                <path class="cu-eye-happy-arc" d="M 65 55 Q 70.5 50 76 55" fill="none" stroke="#2d1e15" stroke-width="2.1" stroke-linecap="round"/>
                <path class="cu-eye-zen-arc" d="M 65 54 Q 70.5 58.2 76 54" fill="none" stroke="#2d1e15" stroke-width="2.1" stroke-linecap="round"/>
                <rect class="cu-eyelid" x="64.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
              </g>
            </g>

            <!-- Articulated expressive eyebrows -->
            <path class="cu-brow cu-brow-left" d="M 43 46.5 Q 49.5 44.2 55.5 46.2" fill="none" stroke="${preset.hairDark}" stroke-width="2.4" stroke-linecap="round"/>
            <path class="cu-brow cu-brow-right" d="M 64.5 46.2 Q 70.5 44.2 77 46.5" fill="none" stroke="${preset.hairDark}" stroke-width="2.4" stroke-linecap="round"/>

            <!-- Sculpted nose bridge + shadow -->
            <path d="M 60 53 L 58.6 62.2 Q 60.4 64 62.6 62.4" fill="none" stroke="${preset.skinShadow}" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
            <line x1="60.6" y1="53.5" x2="60.1" y2="60.2" stroke="#ffffff" stroke-width="1" opacity="0.28" stroke-linecap="round"/>
            ${buildGlassesMarkup(preset)}

            <!-- 5 distinct expressive mouths (toggled cleanly via card[data-mood]) -->
            <g class="cu-mouth cu-mouth-stoked">
              <path d="M 48.5 68.5 Q 60 71 71.5 68.5 Q 70.5 79 60 79.5 Q 49.5 79 48.5 68.5 Z" fill="#82232c" stroke="#3a1c19" stroke-width="1.15" stroke-linejoin="round"/>
              <path d="M 50 69.2 Q 60 71.2 70 69.2 L 69 72.8 Q 60 73.6 51 72.8 Z" fill="#ffffff"/>
              <path d="M 54 76.2 Q 60 74.5 66 76.2 Q 63 78.8 60 78.9 Q 57 78.8 54 76.2 Z" fill="#d95965"/>
            </g>
            <g class="cu-mouth cu-mouth-happy">
              <path d="M 50.5 69.8 Q 60 76.8 69.5 69.8" fill="none" stroke="#4a261d" stroke-width="2.1" stroke-linecap="round"/>
              <path d="M 53.5 71.4 Q 60 74.6 66.5 71.4" fill="#ffffff" opacity="0.88"/>
            </g>
            <g class="cu-mouth cu-mouth-chill">
              <path d="M 53.5 72 Q 60 72.3 66.5 72" fill="none" stroke="#4a261d" stroke-width="1.9" stroke-linecap="round"/>
            </g>
            <g class="cu-mouth cu-mouth-zen">
              <path d="M 52.5 71 Q 60 75.2 67.5 71" fill="none" stroke="#4a261d" stroke-width="1.95" stroke-linecap="round"/>
            </g>
            <g class="cu-mouth cu-mouth-annoyed">
              <path d="M 52 73.8 Q 60 70.2 68 74.2" fill="none" stroke="#4a261d" stroke-width="2.1" stroke-linecap="round"/>
            </g>
            <g class="cu-mouth cu-mouth-frustrated">
              <rect x="50.5" y="69.5" width="19" height="6.2" rx="2.6" fill="#ffffff" stroke="#3b1f1a" stroke-width="1.35"/>
              <line x1="51" y1="72.6" x2="69" y2="72.6" stroke="#3b1f1a" stroke-width="1"/>
              <line x1="56.5" y1="69.8" x2="56.5" y2="75.4" stroke="#3b1f1a" stroke-width="0.85"/>
              <line x1="63.5" y1="69.8" x2="63.5" y2="75.4" stroke="#3b1f1a" stroke-width="0.85"/>
            </g>

            <!-- Clean upper hairline crown (no floating forehead band) -->
            ${buildHeadOverlayHair(preset.hairStyle, ids, preset)}

            <!-- Animated Heart-Rate sweat droplets -->
            <g class="cu-sweat cu-sweat-1">
              <path d="M 79 44 Q 82.4 49 79 51.5 Q 75.6 49 79 44 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.7"/>
              <circle cx="78.2" cy="48.5" r="0.8" fill="#ffffff"/>
            </g>
            <g class="cu-sweat cu-sweat-2">
              <path d="M 41 47 Q 43.8 51.4 41 53.6 Q 38.2 51.4 41 47 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.7"/>
              <circle cx="40.3" cy="51" r="0.7" fill="#ffffff"/>
            </g>
            <g class="cu-sweat cu-sweat-3">
              <path d="M 74 37 Q 76.6 41 74 43 Q 71.4 41 74 37 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.65"/>
            </g>

            <!-- Comedic exertion / exasperation puff on redline or doldrums -->
            <g class="cu-puff">
              <path d="M 78 71 Q 87 69 91 65" fill="none" stroke="rgba(255,255,255,0.72)" stroke-width="1.8" stroke-linecap="round"/>
              <circle cx="94" cy="64" r="2.2" fill="rgba(255,255,255,0.58)"/>
              <circle cx="88" cy="73" r="1.4" fill="rgba(255,255,255,0.48)"/>
            </g>
          </g>
        </g>

        <!-- Post-finish celebration mug & sparkles in Face cam -->
        <g class="cu-face-cheers">
          <g class="cu-cheers-sparkles" fill="#ffe58f">
            <path d="M 22 30 L 24 24 L 26 30 L 32 32 L 26 34 L 24 40 L 22 34 L 16 32 Z"/>
            <path d="M 96 28 L 97.5 23 L 99 28 L 104 29.5 L 99 31 L 97.5 36 L 96 31 L 91 29.5 Z"/>
            <circle cx="102" cy="52" r="2.1"/>
            <circle cx="18" cy="58" r="1.8"/>
          </g>
          <g class="cu-cheers-mug">
            <!-- Frosty pint mug raised in lower-right foreground -->
            <path d="M 101 92 Q 112 92 112 102 Q 112 112 101 112" fill="none" stroke="#dceaf2" stroke-width="3.6" stroke-linecap="round"/>
            <path d="M 101 92 Q 112 92 112 102 Q 112 112 101 112" fill="none" stroke="#182730" stroke-width="1.2" stroke-linecap="round"/>
            <rect x="78" y="84" width="24" height="34" rx="4" fill="#e89a1c" stroke="#14222c" stroke-width="1.6"/>
            <rect x="81" y="87" width="18" height="28" rx="2.5" fill="#f7be38"/>
            <rect x="83" y="90" width="4.2" height="22" rx="2" fill="rgba(255,255,255,0.34)"/>
            <circle cx="91" cy="107" r="1.4" fill="#fff7d6" opacity="0.85"/>
            <circle cx="94" cy="99" r="1.2" fill="#fff7d6" opacity="0.85"/>
            <circle cx="88" cy="95" r="1.0" fill="#fff7d6" opacity="0.85"/>
            <!-- Fluffy frothy foam head -->
            <path d="M 76 86 Q 76 76 84 77 Q 90 71 96 77 Q 104 76 104 86 Q 101 90 95 88 Q 90 92 85 88 Q 79 90 76 86 Z" fill="#fffdf6" stroke="#14222c" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M 96 86 L 96 93 Q 98 96 100 93 L 100 86 Z" fill="#fffdf6"/>
          </g>
        </g>

        <!-- High-speed sea spray & wind streaks across lens -->
        <g class="cu-spray" style="opacity:0">
          <line x1="12" y1="22" x2="34" y2="17" stroke="rgba(255,255,255,0.68)" stroke-width="1.3" stroke-linecap="round"/>
          <line x1="84" y1="32" x2="112" y2="26" stroke="rgba(255,255,255,0.55)" stroke-width="1.1" stroke-linecap="round"/>
          <circle cx="24" cy="72" r="1.8" fill="rgba(210,246,255,0.85)"/>
          <circle cx="98" cy="62" r="1.5" fill="rgba(255,255,255,0.8)"/>
          <circle cx="106" cy="84" r="2.1" fill="rgba(210,246,255,0.75)"/>
          <circle cx="16" cy="96" r="1.4" fill="rgba(255,255,255,0.72)"/>
        </g>
        </g>

        ${buildWorkingDeskGroup(ids, preset, accent)}

        <!-- Subtle Kerbal-style cockpit cam vignette & corner reticle ticks -->
        <rect x="0" y="0" width="120" height="124" rx="7" fill="none" stroke="rgba(0,0,0,0.42)" stroke-width="6"/>
        <path d="M 6 14 L 6 6 L 14 6 M 106 6 L 114 6 L 114 14" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1.1"/>
      </g>
    </svg>
  `;
}

/**
 * Alternate "Board Bow" action-cam view: looking aft from the nose of the Windsurfer LT,
 * showing the full colored sail + mast + wishbone boom, the sailor's body angled sideways
 * hiking out on the board, and their head turned toward the front camera with full live expressions.
 */
function buildActionWindsurferSvg(rider, index) {
  const safeKey = String(rider.id).replace(/[^a-zA-Z0-9_-]/g, "_");
  const ids = {
    sky: `cu-act-sky-${safeKey}`,
    skin: `cu-act-skin-${safeKey}`,
    hair: `cu-act-hair-${safeKey}`,
    blush: `cu-act-blush-${safeKey}`,
    water: `cu-act-water-${safeKey}`,
    clip: `cu-act-clip-${safeKey}`,
  };
  const preset = getCharacterPreset(rider.id, index);
  const accent = rider.color || "#39c5f3";

  return `
    <svg class="closeup-svg" viewBox="0 0 120 124" role="img" aria-hidden="true">
      <defs>
        <clipPath id="${ids.clip}">
          <rect x="0" y="0" width="120" height="124" rx="7"/>
        </clipPath>
        <linearGradient id="${ids.sky}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--cu-sky-top)"/>
          <stop offset="68%" stop-color="var(--cu-sky-mid)"/>
          <stop offset="100%" stop-color="var(--cu-sky-horizon)"/>
        </linearGradient>
        <linearGradient id="${ids.water}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--cu-water-top)"/>
          <stop offset="100%" stop-color="var(--cu-water-deep)"/>
        </linearGradient>
        <radialGradient id="${ids.skin}" cx="45%" cy="38%" r="58%">
          <stop offset="0%" stop-color="${preset.skinLight}"/>
          <stop offset="66%" stop-color="${preset.skinMid}"/>
          <stop offset="100%" stop-color="${preset.skinShadow}"/>
        </radialGradient>
        <linearGradient id="${ids.hair}" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${preset.hairLight}"/>
          <stop offset="52%" stop-color="${preset.hairMid}"/>
          <stop offset="100%" stop-color="${preset.hairDark}"/>
        </linearGradient>
        <radialGradient id="${ids.blush}" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#ff4d4d" stop-opacity="0.82"/>
          <stop offset="65%" stop-color="#ff5e57" stop-opacity="0.34"/>
          <stop offset="100%" stop-color="#ff5e57" stop-opacity="0"/>
        </radialGradient>
      </defs>

      <g clip-path="url(#${ids.clip})">
        <!-- Live Puget Sound sky, hills, and wake -->
        <rect x="0" y="0" width="120" height="124" fill="url(#${ids.sky})"/>
        <g class="cu-horizon">
          <path d="M -8 70 Q 22 58 48 66 Q 76 53 102 64 Q 114 60 128 68 L 128 78 L -8 78 Z" fill="var(--cu-hills)" opacity="0.72"/>
          <rect x="-8" y="70" width="136" height="60" fill="url(#${ids.water})"/>
          <g class="cu-waves">
            <path d="M -20 79 Q -5 76 10 79 T 40 79 T 70 79 T 100 79 T 130 79 T 160 79" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1.4"/>
            <path d="M -15 92 Q 2 89 18 92 T 52 92 T 86 92 T 120 92 T 154 92" fill="none" stroke="rgba(255,255,255,0.2)" stroke-width="1.2"/>
          </g>
        </g>

        <!-- Sailing pose: full windsurf sail stepped on board centerline + sideways stance -->
        <g class="cu-action-sailing">
        <!-- Full windsurf sail & mast stepped DEAD-CENTER on the board's centerline (validated vs. bow-view reference photos) -->
        <g class="cu-action-sail">
          <!-- Colored sail body sweeping aft/leeward (left) from the centered mast -->
          <path d="M 48 -4 Q 24 0 6 12 Q 2 52 8 92 Q 28 96 51 98 Q 52 48 48 -4 Z" fill="${accent}" opacity="0.92" stroke="#0c1820" stroke-width="1.3" stroke-linejoin="round"/>
          <!-- Translucent monofilm window showing Puget Sound sky & hills through the sail -->
          <path d="M 10 26 L 47 30 Q 48 54 47 72 L 9 68 Q 7 48 10 26 Z" fill="rgba(228,248,255,0.42)" stroke="#11222d" stroke-width="1.1"/>
          <!-- Colored luff sleeve hugging the centered mast -->
          <path d="M 45 -4 L 51 -4 Q 54 48 53 102 L 47 102 Q 49 48 45 -4 Z" fill="${accent}" stroke="#0c1820" stroke-width="1.1"/>
          <!-- Horizontal battens spanning from centered mast across sail -->
          <line x1="9" y1="22" x2="47" y2="26" stroke="#10202b" stroke-width="1.5"/>
          <line x1="7" y1="47" x2="48" y2="51" stroke="#10202b" stroke-width="1.5"/>
          <line x1="9" y1="72" x2="48" y2="75" stroke="#10202b" stroke-width="1.5"/>
          <!-- Mast pole stepping squarely into the centerline mast base at (52, 108) -->
          <path d="M 52 108 Q 52 52 47 -4" fill="none" stroke="#1b2833" stroke-width="3.8" stroke-linecap="round"/>
          <path d="M 52 108 Q 52 52 47 -4" fill="none" stroke="rgba(255,255,255,0.34)" stroke-width="1.1" stroke-linecap="round"/>
          <!-- Leeward/aft half of wishbone boom extending across sail from centered mast -->
          <path d="M 8 60 Q 28 62 51 64" fill="none" stroke="#18252f" stroke-width="3.6" stroke-linecap="round"/>
          <path d="M 8 60 Q 28 62 51 64" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1" stroke-linecap="round"/>
          <!-- U-shaped harness loop hanging from boom -->
          <path d="M 32 62 Q 35 76 41 63" fill="none" stroke="#101b24" stroke-width="1.5" stroke-linecap="round"/>
        </g>

        <!-- Rhythmic sail-pumping air-whoosh arcs shown when pumping downwind at <=2.5 mph -->
        <g class="cu-pump-whoosh" aria-hidden="true">
          <path d="M 4 22 Q -2 34 3 46" fill="none" stroke="rgba(220,248,255,0.82)" stroke-width="1.8" stroke-linecap="round"/>
          <path d="M 8 54 Q 2 66 7 78" fill="none" stroke="rgba(220,248,255,0.72)" stroke-width="1.6" stroke-linecap="round"/>
          <path d="M 42 18 Q 52 12 60 18" fill="none" stroke="rgba(255,255,255,0.76)" stroke-width="1.6" stroke-linecap="round"/>
        </g>

        <!-- Bow-cam Windsurfer LT board deck centered at x=52 matching exact mast base centerline -->
        <path d="M 14 126 Q 24 103 52 101 Q 80 103 90 126 Z" fill="#edf4f7" stroke="#0c1922" stroke-width="1.6"/>
        <path d="M 41 126 L 45 104 L 59 104 L 63 126 Z" fill="${accent}" opacity="0.24"/>
        <!-- Centerline mast track & universal joint base directly under mast foot (52, 108) -->
        <rect x="49.5" y="105" width="5" height="9" rx="2" fill="#182630" stroke="#7d97a6" stroke-width="0.9"/>
        <circle cx="52" cy="108" r="2.6" fill="#2c3e4c" stroke="#cbdbe4" stroke-width="0.8"/>
        <!-- Bow chop spray along board rails -->
        <path d="M 6 116 Q 18 111 25 119 M 80 118 Q 91 111 102 117" fill="none" stroke="rgba(225,248,255,0.68)" stroke-width="1.6" stroke-linecap="round"/>

        <!-- Sideways-leaning windsurfer body standing behind centered mast, gripping boom, head turned forward -->
        <g class="cu-rig">
          <!-- Front foot near centerline behind mast base & back leg braced aft on deck -->
          <path d="M 59 115 L 70 86 L 86 88 L 80 115 Z" fill="#18242e" stroke="#0b1319" stroke-width="1.4" stroke-linejoin="round"/>
          <!-- Sideways angled torso leaning slightly out to starboard (right) counterbalancing sail -->
          <g class="cu-torso-clothed">
            <path d="M 68 89 Q 76 68 88 61 Q 99 66 95 89 Z" fill="#1c2a35" stroke="#0b1319" stroke-width="1.4"/>
            <!-- Side-profile PFD life vest panel in sailor's color -->
            <path d="M 71 84 L 77 63 L 91 65 L 89 85 Z" fill="${accent}" opacity="0.92" stroke="#0b1319" stroke-width="1.1"/>
          </g>
          <g class="cu-torso-shirtless">
            <path d="M 68 89 Q 76 68 88 61 Q 99 66 95 89 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.35"/>
            <path d="M 74 72 Q 82 75 88 73" fill="none" stroke="${preset.skinShadow}" stroke-width="1.2" opacity="0.62" stroke-linecap="round"/>
            <path d="M 72 80 Q 80 82 86 80" fill="none" stroke="${preset.skinShadow}" stroke-width="1" opacity="0.45" stroke-linecap="round"/>
            <!-- Waist harness belt -->
            <path d="M 69 83 L 94 84 L 94 89 L 68 89 Z" fill="#18242e" stroke="#0b1319" stroke-width="1"/>
          </g>
          <!-- Harness line hooking sailor waist to centered boom -->
          <path d="M 55 65 Q 66 79 74 85" fill="none" stroke="#dbe7ee" stroke-width="1.3" opacity="0.82"/>

          <!-- Windward boom head curving from centered mast (51,64) into sailor's grip -->
          <path d="M 50 64 Q 58 65 72 69" fill="none" stroke="#18252f" stroke-width="4" stroke-linecap="round"/>
          <path d="M 50 64 Q 58 65 72 69" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1" stroke-linecap="round"/>

          <!-- Front & back arms reaching forward from sideways torso to grip the boom -->
          <g class="cu-torso-clothed">
            <path d="M 81 67 Q 68 69 55 65" fill="none" stroke="#1c2a35" stroke-width="5" stroke-linecap="round"/>
            <path d="M 91 70 Q 81 74 68 69" fill="none" stroke="#223340" stroke-width="4.8" stroke-linecap="round"/>
          </g>
          <g class="cu-torso-shirtless">
            <path d="M 81 67 Q 68 69 55 65" fill="none" stroke="${preset.skinShadow}" stroke-width="6.1" stroke-linecap="round"/>
            <path d="M 81 67 Q 68 69 55 65" fill="none" stroke="${preset.skinMid}" stroke-width="4.4" stroke-linecap="round"/>
            <path d="M 91 70 Q 81 74 68 69" fill="none" stroke="${preset.skinShadow}" stroke-width="5.8" stroke-linecap="round"/>
            <path d="M 91 70 Q 81 74 68 69" fill="none" stroke="${preset.skinLight}" stroke-width="4.1" stroke-linecap="round"/>
          </g>
          <circle cx="55" cy="65" r="3" fill="${preset.skinMid}" stroke="#0d171f" stroke-width="1"/>
          <circle cx="68" cy="69" r="3" fill="${preset.skinMid}" stroke="#0d171f" stroke-width="1"/>

          <!-- Neck -->
          <path d="M 77 55 L 77 65 Q 83 67 88 64 L 87 54 Z" fill="${preset.skinShadow}"/>

          <!-- Head turned toward the front bow camera (outer wrapper preserves scale across CSS head animations) -->
          <g transform="translate(43 3) scale(0.64)">
            <g class="cu-head">
            <ellipse cx="35" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
            <ellipse cx="85" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
            ${buildHairPaths(preset.hairStyle, ids, preset)}
            <path d="M 37 52 C 37 33 46 26 60 26 C 74 26 83 33 83 52 C 83 68 74 83 60 84 C 46 83 37 68 37 52 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.3"/>
            <ellipse cx="56" cy="39" rx="11" ry="4.5" fill="#ffffff" opacity="0.14"/>
            <path d="M 41 65 Q 60 87 79 65 Q 74 82 60 84 Q 46 82 41 65 Z" fill="#4f3728" opacity="${preset.stubbleOpacity}"/>

            <g class="cu-flush" style="opacity:0">
              <ellipse cx="46" cy="63" rx="10" ry="6.5" fill="url(#${ids.blush})"/>
              <ellipse cx="74" cy="63" rx="10" ry="6.5" fill="url(#${ids.blush})"/>
              <ellipse cx="60" cy="59" rx="6" ry="3.5" fill="url(#${ids.blush})" opacity="0.55"/>
            </g>

            <g class="cu-eyes">
              <g class="cu-eye cu-eye-left">
                <ellipse class="cu-sclera" cx="49.5" cy="54" rx="5.3" ry="4.6" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                <circle class="cu-iris" cx="49.2" cy="54.2" r="2.7" fill="${preset.iris}"/>
                <circle class="cu-pupil" cx="49.2" cy="54.2" r="1.4" fill="#10151a"/>
                <circle cx="50.5" cy="52.8" r="1.05" fill="#ffffff"/>
                <path class="cu-eye-happy-arc" d="M 44 55 Q 49.5 50 55 55" fill="none" stroke="#2d1e15" stroke-width="2.2" stroke-linecap="round"/>
                <rect class="cu-eyelid" x="43.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
              </g>
              <g class="cu-eye cu-eye-right">
                <ellipse class="cu-sclera" cx="70.5" cy="54" rx="5.3" ry="4.6" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                <circle class="cu-iris" cx="69.8" cy="54.2" r="2.7" fill="${preset.iris}"/>
                <circle class="cu-pupil" cx="69.8" cy="54.2" r="1.4" fill="#10151a"/>
                <circle cx="71.1" cy="52.8" r="1.05" fill="#ffffff"/>
                <path class="cu-eye-happy-arc" d="M 65 55 Q 70.5 50 76 55" fill="none" stroke="#2d1e15" stroke-width="2.2" stroke-linecap="round"/>
                <rect class="cu-eyelid" x="64.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
              </g>
            </g>

            <path class="cu-brow cu-brow-left" d="M 43 46.5 Q 49.5 44.2 55.5 46.2" fill="none" stroke="${preset.hairDark}" stroke-width="2.6" stroke-linecap="round"/>
            <path class="cu-brow cu-brow-right" d="M 64.5 46.2 Q 70.5 44.2 77 46.5" fill="none" stroke="${preset.hairDark}" stroke-width="2.6" stroke-linecap="round"/>

            <path d="M 60 53 L 58.6 62.2 Q 60.4 64 62.6 62.4" fill="none" stroke="${preset.skinShadow}" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>
            ${buildGlassesMarkup(preset)}

            <g class="cu-mouth cu-mouth-stoked">
              <path d="M 48.5 68.5 Q 60 71 71.5 68.5 Q 70.5 79 60 79.5 Q 49.5 79 48.5 68.5 Z" fill="#82232c" stroke="#3a1c19" stroke-width="1.2" stroke-linejoin="round"/>
              <path d="M 50 69.2 Q 60 71.2 70 69.2 L 69 72.8 Q 60 73.6 51 72.8 Z" fill="#ffffff"/>
              <path d="M 54 76.2 Q 60 74.5 66 76.2 Q 63 78.8 60 78.9 Q 57 78.8 54 76.2 Z" fill="#d95965"/>
            </g>
            <g class="cu-mouth cu-mouth-happy">
              <path d="M 50.5 69.8 Q 60 76.8 69.5 69.8" fill="none" stroke="#4a261d" stroke-width="2.2" stroke-linecap="round"/>
              <path d="M 53.5 71.4 Q 60 74.6 66.5 71.4" fill="#ffffff" opacity="0.88"/>
            </g>
            <g class="cu-mouth cu-mouth-chill">
              <path d="M 53.5 72 Q 60 72.3 66.5 72" fill="none" stroke="#4a261d" stroke-width="2" stroke-linecap="round"/>
            </g>
            <g class="cu-mouth cu-mouth-annoyed">
              <path d="M 52 73.8 Q 60 70.2 68 74.2" fill="none" stroke="#4a261d" stroke-width="2.2" stroke-linecap="round"/>
            </g>
            <g class="cu-mouth cu-mouth-frustrated">
              <rect x="50.5" y="69.5" width="19" height="6.2" rx="2.6" fill="#ffffff" stroke="#3b1f1a" stroke-width="1.4"/>
              <line x1="51" y1="72.6" x2="69" y2="72.6" stroke="#3b1f1a" stroke-width="1"/>
              <line x1="56.5" y1="69.8" x2="56.5" y2="75.4" stroke="#3b1f1a" stroke-width="0.9"/>
              <line x1="63.5" y1="69.8" x2="63.5" y2="75.4" stroke="#3b1f1a" stroke-width="0.9"/>
            </g>

            ${buildHeadOverlayHair(preset.hairStyle, ids, preset)}

            <g class="cu-sweat cu-sweat-1">
              <path d="M 79 44 Q 82.4 49 79 51.5 Q 75.6 49 79 44 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.7"/>
              <circle cx="78.2" cy="48.5" r="0.8" fill="#ffffff"/>
            </g>
            <g class="cu-sweat cu-sweat-2">
              <path d="M 41 47 Q 43.8 51.4 41 53.6 Q 38.2 51.4 41 47 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.7"/>
              <circle cx="40.3" cy="51" r="0.7" fill="#ffffff"/>
            </g>
            <g class="cu-sweat cu-sweat-3">
              <path d="M 74 37 Q 76.6 41 74 43 Q 71.4 41 74 37 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.65"/>
            </g>
            <g class="cu-puff">
              <path d="M 78 71 Q 87 69 91 65" fill="none" stroke="rgba(255,255,255,0.72)" stroke-width="1.8" stroke-linecap="round"/>
              <circle cx="94" cy="64" r="2.2" fill="rgba(255,255,255,0.58)"/>
            </g>
            </g>
          </g>
        </g>
        </g>

        <!-- "Let's Be Real" Stand-Up Paddling (SUP) bow-cam pose shown when <= 2.5 mph -->
        <g class="cu-action-sup">
          <!-- Centered white Windsurfer LT bow deck with downed sail rolled along aft deck -->
          <path d="M 22 126 Q 32 103 60 101 Q 88 103 98 126 Z" fill="#edf4f7" stroke="#0c1922" stroke-width="1.6"/>
          <path d="M 49 126 L 53 104 L 67 104 L 71 126 Z" fill="${accent}" opacity="0.22"/>
          <!-- Rolled/downed sail resting flat across back of board -->
          <path d="M 74 102 Q 96 97 118 104 L 116 112 Q 94 108 78 110 Z" fill="${accent}" stroke="#0c1820" stroke-width="1.2"/>
          <line x1="76" y1="106" x2="117" y2="108" stroke="#1a2730" stroke-width="2"/>

          <!-- Animated upright SUP sailor standing centered on board digging paddle strokes -->
          <g class="cu-sup-rig">
            <!-- Legs planted squarely on centered deck -->
            <path d="M 46 116 L 51 87 L 69 87 L 74 116 L 64 116 L 60 97 L 56 116 Z" fill="#18242e" stroke="#0b1319" stroke-width="1.4" stroke-linejoin="round"/>
            <!-- Upright torso + PFD life vest facing forward -->
            <g class="cu-torso-clothed">
              <path d="M 44 89 Q 46 65 53 60 L 67 60 Q 74 65 76 89 Z" fill="#1c2a35" stroke="#0b1319" stroke-width="1.4"/>
              <path d="M 47 87 L 50 62 L 58 61 L 58 87 Z" fill="${accent}" opacity="0.92" stroke="#0b1319" stroke-width="1"/>
              <path d="M 73 87 L 70 62 L 62 61 L 62 87 Z" fill="${accent}" opacity="0.92" stroke="#0b1319" stroke-width="1"/>
            </g>
            <g class="cu-torso-shirtless">
              <path d="M 44 89 Q 46 65 53 60 L 67 60 Q 74 65 76 89 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.35"/>
              <path d="M 49 71 Q 54 74 59 71 M 71 71 Q 66 74 61 71" fill="none" stroke="${preset.skinShadow}" stroke-width="1.15" opacity="0.65" stroke-linecap="round"/>
              <line x1="60" y1="65" x2="60" y2="83" stroke="${preset.skinShadow}" stroke-width="0.9" opacity="0.35" stroke-linecap="round"/>
              <circle cx="60" cy="84.5" r="0.95" fill="${preset.skinShadow}" opacity="0.6"/>
            </g>
            <!-- Neck -->
            <path d="M 55 54 L 55 63 Q 60 66 65 63 L 65 54 Z" fill="${preset.skinShadow}"/>

            <!-- Centered expressive face looking straight forward -->
            <g transform="translate(22 1) scale(0.64)">
              <g class="cu-head">
                <ellipse cx="35" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
                <ellipse cx="85" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
                ${buildHairPaths(preset.hairStyle, ids, preset)}
                <path d="M 37 52 C 37 33 46 26 60 26 C 74 26 83 33 83 52 C 83 68 74 83 60 84 C 46 83 37 68 37 52 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.3"/>
                <ellipse cx="56" cy="39" rx="11" ry="4.5" fill="#ffffff" opacity="0.14"/>
                <path d="M 41 65 Q 60 87 79 65 Q 74 82 60 84 Q 46 82 41 65 Z" fill="#4f3728" opacity="${preset.stubbleOpacity}"/>
                <g class="cu-flush" style="opacity:0">
                  <ellipse cx="46" cy="63" rx="10" ry="6.5" fill="url(#${ids.blush})"/>
                  <ellipse cx="74" cy="63" rx="10" ry="6.5" fill="url(#${ids.blush})"/>
                  <ellipse cx="60" cy="59" rx="6" ry="3.5" fill="url(#${ids.blush})" opacity="0.55"/>
                </g>
                <g class="cu-eyes">
                  <g class="cu-eye cu-eye-left">
                    <ellipse class="cu-sclera" cx="49.5" cy="54" rx="5.3" ry="4.6" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                    <circle class="cu-iris" cx="49.5" cy="54.2" r="2.7" fill="${preset.iris}"/>
                    <circle class="cu-pupil" cx="49.5" cy="54.2" r="1.4" fill="#10151a"/>
                    <circle cx="50.8" cy="52.8" r="1.05" fill="#ffffff"/>
                    <path class="cu-eye-happy-arc" d="M 44 55 Q 49.5 50 55 55" fill="none" stroke="#2d1e15" stroke-width="2.2" stroke-linecap="round"/>
                    <rect class="cu-eyelid" x="43.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
                  </g>
                  <g class="cu-eye cu-eye-right">
                    <ellipse class="cu-sclera" cx="70.5" cy="54" rx="5.3" ry="4.6" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                    <circle class="cu-iris" cx="70.5" cy="54.2" r="2.7" fill="${preset.iris}"/>
                    <circle class="cu-pupil" cx="70.5" cy="54.2" r="1.4" fill="#10151a"/>
                    <circle cx="71.8" cy="52.8" r="1.05" fill="#ffffff"/>
                    <path class="cu-eye-happy-arc" d="M 65 55 Q 70.5 50 76 55" fill="none" stroke="#2d1e15" stroke-width="2.2" stroke-linecap="round"/>
                    <rect class="cu-eyelid" x="64.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
                  </g>
                </g>
                <path class="cu-brow cu-brow-left" d="M 43 46.5 Q 49.5 44.2 55.5 46.2" fill="none" stroke="${preset.hairDark}" stroke-width="2.6" stroke-linecap="round"/>
                <path class="cu-brow cu-brow-right" d="M 64.5 46.2 Q 70.5 44.2 77 46.5" fill="none" stroke="${preset.hairDark}" stroke-width="2.6" stroke-linecap="round"/>
                <path d="M 60 53 L 58.6 62.2 Q 60.4 64 62.6 62.4" fill="none" stroke="${preset.skinShadow}" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>
                ${buildGlassesMarkup(preset)}
                <g class="cu-mouth cu-mouth-stoked">
                  <path d="M 48.5 68.5 Q 60 71 71.5 68.5 Q 70.5 79 60 79.5 Q 49.5 79 48.5 68.5 Z" fill="#82232c" stroke="#3a1c19" stroke-width="1.2" stroke-linejoin="round"/>
                  <path d="M 50 69.2 Q 60 71.2 70 69.2 L 69 72.8 Q 60 73.6 51 72.8 Z" fill="#ffffff"/>
                </g>
                <g class="cu-mouth cu-mouth-happy">
                  <path d="M 50.5 69.8 Q 60 76.8 69.5 69.8" fill="none" stroke="#4a261d" stroke-width="2.2" stroke-linecap="round"/>
                </g>
                <g class="cu-mouth cu-mouth-chill">
                  <path d="M 53.5 72 Q 60 72.3 66.5 72" fill="none" stroke="#4a261d" stroke-width="2" stroke-linecap="round"/>
                </g>
                <g class="cu-mouth cu-mouth-annoyed">
                  <path d="M 52 73.8 Q 60 70.2 68 74.2" fill="none" stroke="#4a261d" stroke-width="2.2" stroke-linecap="round"/>
                </g>
                <g class="cu-mouth cu-mouth-frustrated">
                  <rect x="50.5" y="69.5" width="19" height="6.2" rx="2.6" fill="#ffffff" stroke="#3b1f1a" stroke-width="1.4"/>
                  <line x1="51" y1="72.6" x2="69" y2="72.6" stroke="#3b1f1a" stroke-width="1"/>
                  <line x1="56.5" y1="69.8" x2="56.5" y2="75.4" stroke="#3b1f1a" stroke-width="0.9"/>
                  <line x1="63.5" y1="69.8" x2="63.5" y2="75.4" stroke="#3b1f1a" stroke-width="0.9"/>
                </g>
                ${buildHeadOverlayHair(preset.hairStyle, ids, preset)}
                <g class="cu-sweat cu-sweat-1">
                  <path d="M 79 44 Q 82.4 49 79 51.5 Q 75.6 49 79 44 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.7"/>
                  <circle cx="78.2" cy="48.5" r="0.8" fill="#ffffff"/>
                </g>
                <g class="cu-sweat cu-sweat-2">
                  <path d="M 41 47 Q 43.8 51.4 41 53.6 Q 38.2 51.4 41 47 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.7"/>
                  <circle cx="40.3" cy="51" r="0.7" fill="#ffffff"/>
                </g>
                <g class="cu-sweat cu-sweat-3">
                  <path d="M 74 37 Q 76.6 41 74 43 Q 71.4 41 74 37 Z" fill="#8ce8ff" stroke="#185978" stroke-width="0.65"/>
                </g>
                <g class="cu-puff">
                  <path d="M 78 71 Q 87 69 91 65" fill="none" stroke="rgba(255,255,255,0.72)" stroke-width="1.8" stroke-linecap="round"/>
                  <circle cx="94" cy="64" r="2.2" fill="rgba(255,255,255,0.58)"/>
                </g>
              </g>
            </g>

            <!-- Animated Stand-Up Paddle (SUP) shaft, arms, and dipping blade (clears chin cleanly) -->
            <g class="cu-sup-paddle-group">
              <!-- Upper arm reaching across chest to T-grip, lower arm gripping mid-shaft -->
              <g class="cu-torso-clothed">
                <path d="M 72 67 Q 60 63 46 61" fill="none" stroke="#1c2a35" stroke-width="5" stroke-linecap="round"/>
                <path d="M 47 68 Q 37 76 32 84" fill="none" stroke="#1c2a35" stroke-width="5" stroke-linecap="round"/>
              </g>
              <g class="cu-torso-shirtless">
                <path d="M 72 67 Q 60 63 46 61" fill="none" stroke="${preset.skinShadow}" stroke-width="6" stroke-linecap="round"/>
                <path d="M 72 67 Q 60 63 46 61" fill="none" stroke="${preset.skinMid}" stroke-width="4.2" stroke-linecap="round"/>
                <path d="M 47 68 Q 37 76 32 84" fill="none" stroke="${preset.skinShadow}" stroke-width="6" stroke-linecap="round"/>
                <path d="M 47 68 Q 37 76 32 84" fill="none" stroke="${preset.skinMid}" stroke-width="4.2" stroke-linecap="round"/>
              </g>
              <!-- SUP shaft from T-grip down into water on port side -->
              <line x1="43" y1="59" x2="49" y2="62" stroke="#101b24" stroke-width="3.6" stroke-linecap="round"/>
              <line x1="46" y1="61" x2="20" y2="105" stroke="#0f1a22" stroke-width="4.2" stroke-linecap="round"/>
              <line x1="46" y1="61" x2="20" y2="105" stroke="#f1f5f9" stroke-width="2" stroke-linecap="round"/>
              <!-- Colored SUP blade plunging into water -->
              <path d="M 22 99 L 13 111 Q 9 116 15 118 Q 20 119 24 112 L 27 103 Z" fill="${accent}" stroke="#0c1820" stroke-width="1.4" stroke-linejoin="round"/>
              <!-- Hands gripping T-grip & lower shaft -->
              <circle cx="46" cy="61" r="3.1" fill="${preset.skinMid}" stroke="#0d171f" stroke-width="1"/>
              <circle cx="32" cy="84" r="3.1" fill="${preset.skinMid}" stroke="#0d171f" stroke-width="1"/>
            </g>
          </g>

          <!-- Animated water splashes flying off the dipping SUP blade -->
          <g class="cu-sup-splash">
            <circle cx="13" cy="108" r="2.2" fill="#b4f0ff"/>
            <circle cx="8" cy="102" r="1.6" fill="#ffffff"/>
            <circle cx="24" cy="115" r="1.9" fill="#9ee7ff"/>
            <path d="M 10 112 Q 17 109 22 114" fill="none" stroke="rgba(255,255,255,0.8)" stroke-width="1.5" stroke-linecap="round"/>
          </g>
        </g>

        <!-- Cross-legged Zen meditation pose on board shown during Break (inGap) state -->
        <g class="cu-action-zen">
          <!-- Calm rippling zen aura rings radiating behind sailor -->
          <g class="cu-zen-aura" aria-hidden="true">
            <circle cx="60" cy="58" r="26" fill="rgba(165,243,252,0.12)" stroke="rgba(186,247,255,0.52)" stroke-width="1.3"/>
            <circle cx="60" cy="58" r="37" fill="none" stroke="rgba(253,230,138,0.34)" stroke-width="1.1" stroke-dasharray="4 4"/>
          </g>

          <!-- Centered white Windsurfer LT deck floating calmly with furled sail stowed aft -->
          <path d="M 14 126 Q 24 98 60 95 Q 96 98 106 126 Z" fill="#edf4f7" stroke="#0c1922" stroke-width="1.6"/>
          <path d="M 46 126 L 50 98 L 70 98 L 74 126 Z" fill="${accent}" opacity="0.22"/>
          <!-- Furled sail & mast stowed peacefully along aft/port edge -->
          <path d="M 78 93 Q 99 88 118 94 L 116 102 Q 97 98 81 101 Z" fill="${accent}" stroke="#0c1820" stroke-width="1.2"/>
          <line x1="79" y1="97" x2="117" y2="98" stroke="#1a2730" stroke-width="2"/>
          <!-- Glassy resting ripples around board rails -->
          <path d="M 8 117 Q 18 114 26 118 M 94 118 Q 103 114 113 117" fill="none" stroke="rgba(225,248,255,0.52)" stroke-width="1.2" stroke-linecap="round"/>

          <!-- Meditating windsurfer sitting cross-legged (lotus pose) centered on the deck -->
          <g class="cu-zen-rig">
            <!-- Seated pelvis base connecting torso cleanly into crossed legs -->
            <path d="M 46 91 L 74 91 L 67 107 L 53 107 Z" fill="#18242e"/>
            <!-- Left & right splayed lotus thighs/knees -->
            <path d="M 49 91 Q 30 95 31 106 Q 35 114 57 111 L 60 101 Z" fill="#18242e" stroke="#0b1319" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M 71 91 Q 90 95 89 106 Q 85 114 63 111 L 60 101 Z" fill="#18242e" stroke="#0b1319" stroke-width="1.4" stroke-linejoin="round"/>
            <!-- Crossed shins & tucked feet forming unmistakable lotus pose -->
            <path d="M 35 106 Q 49 115 68 106 Q 71 112 53 116 Q 38 114 35 106 Z" fill="#223240" stroke="#0b1319" stroke-width="1.35" stroke-linejoin="round"/>
            <path d="M 85 106 Q 71 114 54 107 Q 51 112 68 115 Q 82 114 85 106 Z" fill="#1d2c38" stroke="#0b1319" stroke-width="1.35" stroke-linejoin="round"/>
            <ellipse cx="44" cy="107" rx="4.2" ry="2.4" fill="#2c3f4f" stroke="#0b1319" stroke-width="1"/>
            <ellipse cx="76" cy="107" rx="4.2" ry="2.4" fill="#2c3f4f" stroke="#0b1319" stroke-width="1"/>

            <!-- Upright relaxed wetsuit torso + colored PFD life vest -->
            <g class="cu-torso-clothed">
              <path d="M 46 95 Q 47 71 53 65 L 67 65 Q 73 71 74 95 Z" fill="#1c2a35" stroke="#0b1319" stroke-width="1.4"/>
              <path d="M 49 93 L 51 67 L 58.5 66 L 58.5 93 Z" fill="${accent}" opacity="0.92" stroke="#0b1319" stroke-width="1"/>
              <path d="M 71 93 L 69 67 L 61.5 66 L 61.5 93 Z" fill="${accent}" opacity="0.92" stroke="#0b1319" stroke-width="1"/>
              <rect x="54" y="81" width="12" height="4" rx="1.5" fill="#0f1820" stroke="rgba(255,255,255,0.2)" stroke-width="0.7"/>
            </g>
            <g class="cu-torso-shirtless">
              <path d="M 46 95 Q 47 71 53 65 L 67 65 Q 73 71 74 95 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.35"/>
              <path d="M 50 76 Q 55 79 59 76 M 70 76 Q 65 79 61 76" fill="none" stroke="${preset.skinShadow}" stroke-width="1.15" opacity="0.65" stroke-linecap="round"/>
              <line x1="60" y1="70" x2="60" y2="88" stroke="${preset.skinShadow}" stroke-width="0.9" opacity="0.35" stroke-linecap="round"/>
              <circle cx="60" cy="89.5" r="0.95" fill="${preset.skinShadow}" opacity="0.6"/>
            </g>

            <!-- Relaxed arms draping outward to knees with palm-up meditation mudra hands -->
            <g class="cu-torso-clothed">
              <path d="M 48 70 Q 35 83 37 98" fill="none" stroke="#1c2a35" stroke-width="5.2" stroke-linecap="round"/>
              <path d="M 72 70 Q 85 83 83 98" fill="none" stroke="#1c2a35" stroke-width="5.2" stroke-linecap="round"/>
            </g>
            <g class="cu-torso-shirtless">
              <path d="M 48 70 Q 35 83 37 98" fill="none" stroke="${preset.skinShadow}" stroke-width="6.2" stroke-linecap="round"/>
              <path d="M 48 70 Q 35 83 37 98" fill="none" stroke="${preset.skinMid}" stroke-width="4.4" stroke-linecap="round"/>
              <path d="M 72 70 Q 85 83 83 98" fill="none" stroke="${preset.skinShadow}" stroke-width="6.2" stroke-linecap="round"/>
              <path d="M 72 70 Q 85 83 83 98" fill="none" stroke="${preset.skinMid}" stroke-width="4.4" stroke-linecap="round"/>
            </g>
            <circle cx="37" cy="98" r="3.2" fill="${preset.skinMid}" stroke="#0d171f" stroke-width="1"/>
            <circle cx="34.2" cy="96.3" r="1.45" fill="none" stroke="${preset.skinLight}" stroke-width="1.1"/>
            <circle cx="83" cy="98" r="3.2" fill="${preset.skinMid}" stroke="#0d171f" stroke-width="1"/>
            <circle cx="85.8" cy="96.3" r="1.45" fill="none" stroke="${preset.skinLight}" stroke-width="1.1"/>

            <!-- Neck -->
            <path d="M 55 58 L 55 67 Q 60 70 65 67 L 65 58 Z" fill="${preset.skinShadow}"/>

            <!-- Centered serene meditating head with closed crescent eyes & peaceful smile -->
            <g transform="translate(22 5) scale(0.64)">
              <g class="cu-zen-head">
                <ellipse cx="35" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
                <ellipse cx="85" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
                ${buildHairPaths(preset.hairStyle, ids, preset)}
                <path d="M 37 52 C 37 33 46 26 60 26 C 74 26 83 33 83 52 C 83 68 74 83 60 84 C 46 83 37 68 37 52 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.3"/>
                <ellipse cx="56" cy="39" rx="11" ry="4.5" fill="#ffffff" opacity="0.14"/>
                <path d="M 41 65 Q 60 87 79 65 Q 74 82 60 84 Q 46 82 41 65 Z" fill="#4f3728" opacity="${preset.stubbleOpacity}"/>
                <!-- Serene closed meditation eyes -->
                <path d="M 44 54 Q 49.5 58.5 55 54" fill="none" stroke="#2d1e15" stroke-width="2.3" stroke-linecap="round"/>
                <path d="M 65 54 Q 70.5 58.5 76 54" fill="none" stroke="#2d1e15" stroke-width="2.3" stroke-linecap="round"/>
                <!-- Relaxed peaceful eyebrows -->
                <path d="M 43.5 46 Q 49.5 43.8 55.5 45.8" fill="none" stroke="${preset.hairDark}" stroke-width="2.4" stroke-linecap="round"/>
                <path d="M 64.5 45.8 Q 70.5 43.8 76.5 46" fill="none" stroke="${preset.hairDark}" stroke-width="2.4" stroke-linecap="round"/>
                <!-- Nose -->
                <path d="M 60 53 L 58.6 62.2 Q 60.4 64 62.6 62.4" fill="none" stroke="${preset.skinShadow}" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>
                ${buildGlassesMarkup(preset)}
                <!-- Peaceful zen smile -->
                <path d="M 52.5 71 Q 60 75.5 67.5 71" fill="none" stroke="#4a261d" stroke-width="2.1" stroke-linecap="round"/>
                ${buildHeadOverlayHair(preset.hairStyle, ids, preset)}
              </g>
            </g>
          </g>
        </g>

        <!-- Post-finish celebration pose: drinking a frosty beer & cheering in victory -->
        <g class="cu-action-cheers">
          <!-- Celebratory golden sparkles around raised arms -->
          <g class="cu-cheers-sparkles" fill="#ffe58f" aria-hidden="true">
            <path d="M 16 26 L 18 20 L 20 26 L 26 28 L 20 30 L 18 36 L 16 30 L 10 28 Z"/>
            <path d="M 98 22 L 99.6 17 L 101.2 22 L 106 23.6 L 101.2 25.2 L 99.6 30 L 98 25.2 L 93 23.6 Z"/>
            <circle cx="34" cy="18" r="2.0"/>
            <circle cx="88" cy="40" r="1.8"/>
            <circle cx="15" cy="52" r="1.7"/>
          </g>

          <!-- Centered white Windsurfer LT bow deck & furled sail resting after finishing -->
          <path d="M 20 126 Q 30 102 60 100 Q 90 102 100 126 Z" fill="#edf4f7" stroke="#0c1922" stroke-width="1.6"/>
          <path d="M 48 126 L 52 103 L 68 103 L 72 126 Z" fill="${accent}" opacity="0.22"/>
          <path d="M 78 101 Q 99 96 118 102 L 116 110 Q 97 106 81 109 Z" fill="${accent}" stroke="#0c1820" stroke-width="1.2"/>
          <line x1="79" y1="105" x2="117" y2="106" stroke="#1a2730" stroke-width="2"/>

          <!-- Cheering sailor standing triumphantly on board -->
          <g class="cu-cheers-rig">
            <!-- Legs -->
            <path d="M 46 116 L 51 87 L 69 87 L 74 116 L 64 116 L 60 97 L 56 116 Z" fill="#18242e" stroke="#0b1319" stroke-width="1.4" stroke-linejoin="round"/>
            <!-- Torso + colored PFD life vest -->
            <g class="cu-torso-clothed">
              <path d="M 44 89 Q 46 65 53 60 L 67 60 Q 74 65 76 89 Z" fill="#1c2a35" stroke="#0b1319" stroke-width="1.4"/>
              <path d="M 47 87 L 50 62 L 58 61 L 58 87 Z" fill="${accent}" opacity="0.92" stroke="#0b1319" stroke-width="1"/>
              <path d="M 73 87 L 70 62 L 62 61 L 62 87 Z" fill="${accent}" opacity="0.92" stroke="#0b1319" stroke-width="1"/>
              <rect x="54" y="75" width="12" height="4" rx="1.5" fill="#0f1820" stroke="rgba(255,255,255,0.2)" stroke-width="0.7"/>
            </g>
            <g class="cu-torso-shirtless">
              <path d="M 44 89 Q 46 65 53 60 L 67 60 Q 74 65 76 89 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.35"/>
              <path d="M 49 71 Q 54 74 59 71 M 71 71 Q 66 74 61 71" fill="none" stroke="${preset.skinShadow}" stroke-width="1.15" opacity="0.65" stroke-linecap="round"/>
              <line x1="60" y1="65" x2="60" y2="83" stroke="${preset.skinShadow}" stroke-width="0.9" opacity="0.35" stroke-linecap="round"/>
              <circle cx="60" cy="84.5" r="0.95" fill="${preset.skinShadow}" opacity="0.6"/>
            </g>

            <!-- Raised victory cheering arm pumping overhead (right side) -->
            <g class="cu-cheers-wave">
              <g class="cu-torso-clothed">
                <path d="M 72 66 Q 88 55 95 36" fill="none" stroke="#1c2a35" stroke-width="5.2" stroke-linecap="round"/>
              </g>
              <g class="cu-torso-shirtless">
                <path d="M 72 66 Q 88 55 95 36" fill="none" stroke="${preset.skinShadow}" stroke-width="6.2" stroke-linecap="round"/>
                <path d="M 72 66 Q 88 55 95 36" fill="none" stroke="${preset.skinMid}" stroke-width="4.4" stroke-linecap="round"/>
              </g>
              <circle cx="96" cy="34" r="3.8" fill="${preset.skinMid}" stroke="#0d171f" stroke-width="1.1"/>
            </g>

            <!-- Neck -->
            <path d="M 55 54 L 55 63 Q 60 66 65 63 L 65 54 Z" fill="${preset.skinShadow}"/>

            <!-- Joyful beaming cheering face -->
            <g transform="translate(22 1) scale(0.64)">
              <g class="cu-cheers-head">
                <ellipse cx="35" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
                <ellipse cx="85" cy="59" rx="4.4" ry="6.6" fill="${preset.skinMid}" stroke="${preset.skinShadow}" stroke-width="1"/>
                ${buildHairPaths(preset.hairStyle, ids, preset)}
                <path d="M 37 52 C 37 33 46 26 60 26 C 74 26 83 33 83 52 C 83 68 74 83 60 84 C 46 83 37 68 37 52 Z" fill="url(#${ids.skin})" stroke="${preset.skinShadow}" stroke-width="1.3"/>
                <ellipse cx="56" cy="39" rx="11" ry="4.5" fill="#ffffff" opacity="0.14"/>
                <path d="M 41 65 Q 60 87 79 65 Q 74 82 60 84 Q 46 82 41 65 Z" fill="#4f3728" opacity="${preset.stubbleOpacity}"/>
                <!-- Happy squinting celebration eyes -->
                <path d="M 44 55 Q 49.5 49.5 55 55" fill="none" stroke="#2d1e15" stroke-width="2.4" stroke-linecap="round"/>
                <path d="M 65 55 Q 70.5 49.5 76 55" fill="none" stroke="#2d1e15" stroke-width="2.4" stroke-linecap="round"/>
                <!-- Raised cheerful eyebrows -->
                <path d="M 43 43.5 Q 49.5 40.5 55.5 43.2" fill="none" stroke="${preset.hairDark}" stroke-width="2.5" stroke-linecap="round"/>
                <path d="M 64.5 43.2 Q 70.5 40.5 77 43.5" fill="none" stroke="${preset.hairDark}" stroke-width="2.5" stroke-linecap="round"/>
                <path d="M 60 53 L 58.6 62.2 Q 60.4 64 62.6 62.4" fill="none" stroke="${preset.skinShadow}" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>
                ${buildGlassesMarkup(preset)}
                <!-- Big open cheering grin -->
                <path d="M 48.5 68.5 Q 60 71 71.5 68.5 Q 70.5 79 60 79.5 Q 49.5 79 48.5 68.5 Z" fill="#82232c" stroke="#3a1c19" stroke-width="1.2" stroke-linejoin="round"/>
                <path d="M 50 69.2 Q 60 71.2 70 69.2 L 69 72.8 Q 60 73.6 51 72.8 Z" fill="#ffffff"/>
                <path d="M 54 76.2 Q 60 74.5 66 76.2 Q 63 78.8 60 78.9 Q 57 78.8 54 76.2 Z" fill="#d95965"/>
                ${buildHeadOverlayHair(preset.hairStyle, ids, preset)}
              </g>
            </g>

            <!-- Toasting arm & frosty golden beer pint mug raised up to drink & cheer (left side) -->
            <g class="cu-cheers-mug">
              <g class="cu-torso-clothed">
                <path d="M 48 67 Q 36 72 34 61" fill="none" stroke="#1c2a35" stroke-width="5.2" stroke-linecap="round"/>
              </g>
              <g class="cu-torso-shirtless">
                <path d="M 48 67 Q 36 72 34 61" fill="none" stroke="${preset.skinShadow}" stroke-width="6.2" stroke-linecap="round"/>
                <path d="M 48 67 Q 36 72 34 61" fill="none" stroke="${preset.skinMid}" stroke-width="4.4" stroke-linecap="round"/>
              </g>
              <!-- Mug handle -->
              <path d="M 21 51 Q 13 51 13 59 Q 13 67 21 67" fill="none" stroke="#dceaf2" stroke-width="3" stroke-linecap="round"/>
              <path d="M 21 51 Q 13 51 13 59 Q 13 67 21 67" fill="none" stroke="#14222c" stroke-width="1" stroke-linecap="round"/>
              <!-- Golden beer pint glass -->
              <rect x="20" y="45" width="17" height="26" rx="3.2" fill="#e59618" stroke="#101d26" stroke-width="1.4"/>
              <rect x="22.2" y="47.5" width="12.6" height="21.2" rx="2" fill="#f9c23c"/>
              <rect x="23.8" y="50" width="3.2" height="16" rx="1.4" fill="rgba(255,255,255,0.36)"/>
              <circle cx="30" cy="63" r="1.2" fill="#fff7d6"/>
              <circle cx="32" cy="56" r="1.0" fill="#fff7d6"/>
              <!-- Fluffy frothy foam head -->
              <path d="M 18.5 47 Q 18.5 39 24.5 40 Q 28.5 35.5 33 40 Q 38.5 39 38.5 47 Q 36 50 31.5 48.5 Q 28.5 51 25 48.5 Q 21 50 18.5 47 Z" fill="#fffdf6" stroke="#101d26" stroke-width="1.2" stroke-linejoin="round"/>
              <path d="M 33.2 47 L 33.2 52.5 Q 34.8 54.5 36.2 52.5 L 36.2 47 Z" fill="#fffdf6"/>
              <!-- Hand gripping the frosty pint -->
              <circle cx="35.5" cy="60" r="3.4" fill="${preset.skinMid}" stroke="#0d171f" stroke-width="1.05"/>
            </g>
          </g>
        </g>

        <!-- High-speed sea spray & wind streaks across lens -->
        <g class="cu-spray" style="opacity:0">
          <line x1="38" y1="18" x2="64" y2="12" stroke="rgba(255,255,255,0.68)" stroke-width="1.3" stroke-linecap="round"/>
          <line x1="88" y1="26" x2="114" y2="20" stroke="rgba(255,255,255,0.55)" stroke-width="1.1" stroke-linecap="round"/>
          <circle cx="24" cy="94" r="1.8" fill="rgba(210,246,255,0.85)"/>
          <circle cx="102" cy="84" r="1.8" fill="rgba(255,255,255,0.82)"/>
          <circle cx="108" cy="102" r="2.1" fill="rgba(210,246,255,0.78)"/>
        </g>

        ${buildWorkingDeskGroup(ids, preset, accent)}

        <rect x="0" y="0" width="120" height="124" rx="7" fill="none" stroke="rgba(0,0,0,0.42)" stroke-width="6"/>
        <path d="M 6 14 L 6 6 L 14 6 M 106 6 L 114 6 L 114 14" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1.1"/>
      </g>
    </svg>
  `;
}

/**
 * Render and update KSP-style Windsurfer Closeup crew portrait cards without DOM thrashing.
 */
export function renderWindsurferCloseups(
  containerEl,
  entries,
  { skyPhase = "morning", style = "portrait", troyMode = true } = {},
) {
  if (!containerEl) return;
  if (!entries || entries.length === 0) {
    containerEl.hidden = true;
    if (containerEl.childElementCount > 0) containerEl.replaceChildren();
    return;
  }

  const normalizedStyle =
    style === "action" || style === "action-real" ? style : "portrait";
  const svgKind = normalizedStyle === "portrait" ? "portrait" : "action";
  containerEl.hidden = false;
  const countStr = String(entries.length);
  if (containerEl.dataset.count !== countStr) {
    containerEl.dataset.count = countStr;
  }
  if (containerEl.dataset.phase !== skyPhase) {
    containerEl.dataset.phase = skyPhase;
  }
  if (containerEl.dataset.style !== normalizedStyle) {
    containerEl.dataset.style = normalizedStyle;
  }
  if (containerEl.dataset.svgKind !== svgKind) {
    containerEl.dataset.svgKind = svgKind;
    containerEl.replaceChildren();
  }

  const activeIds = new Set(entries.map((e) => e.rider.id));
  for (const child of [...containerEl.children]) {
    if (!activeIds.has(child.dataset.riderId)) child.remove();
  }

  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    let card = containerEl.querySelector(
      `.closeup-card[data-rider-id="${CSS.escape(item.rider.id)}"]`,
    );
    if (!card) {
      card = document.createElement("div");
      card.className = "closeup-card";
      card.dataset.riderId = item.rider.id;
      const svgMarkup =
        svgKind === "action"
          ? buildActionWindsurferSvg(item.rider, i)
          : buildPortraitSvg(item.rider, i);
      card.innerHTML = `
        <div class="closeup-frame">
          ${svgMarkup}
          <span class="closeup-telemetry"></span>
        </div>
        <div class="closeup-nameplate">
          <span class="closeup-dot"></span>
          <span class="closeup-name"></span>
        </div>
      `;
      card.querySelector(".closeup-dot").style.background = item.rider.color;
      card.querySelector(".closeup-name").textContent = item.rider.name;
      containerEl.append(card);
    }

    const moodState = computeCloseupState({
      speedKt: item.speedKt,
      hrBpm: item.hrBpm,
      active: item.active,
      inGap: item.inGap,
      gapDurationSec: item.gapDurationSec,
      paddlingDurationSec: item.paddlingDurationSec,
      finished: item.finished,
      working: Boolean(item.working),
      workMood: item.workMood,
      bearingDeg: item.bearingDeg,
      windFlowDeg: item.windFlowDeg,
    });

    const isWorking = Boolean(moodState.working);
    const isZen = !isWorking && moodState.zen;
    const isCelebrating = !isWorking && !isZen && moodState.celebrating;
    const isPaddling = !isWorking && !isZen && !isCelebrating && normalizedStyle === "action-real" && moodState.paddling;
    const isPumping = !isWorking && !isZen && !isCelebrating && normalizedStyle === "action-real" && moodState.pumping;
    const isShirtless = Boolean(troyMode && item.rider.id === "Troy_V");
    if (card.dataset.shirtless !== (isShirtless ? "1" : "0")) {
      card.dataset.shirtless = isShirtless ? "1" : "0";
    }
    if (card.dataset.working !== (isWorking ? "1" : "0")) {
      card.dataset.working = isWorking ? "1" : "0";
    }
    if (card.dataset.style !== normalizedStyle) card.dataset.style = normalizedStyle;
    if (card.dataset.zen !== (isZen ? "1" : "0")) {
      card.dataset.zen = isZen ? "1" : "0";
    }
    if (card.dataset.celebrating !== (isCelebrating ? "1" : "0")) {
      card.dataset.celebrating = isCelebrating ? "1" : "0";
    }
    if (card.dataset.paddling !== (isPaddling ? "1" : "0")) {
      card.dataset.paddling = isPaddling ? "1" : "0";
    }
    if (card.dataset.pumping !== (isPumping ? "1" : "0")) {
      card.dataset.pumping = isPumping ? "1" : "0";
    }
    if (card.dataset.mood !== moodState.mood) card.dataset.mood = moodState.mood;
    if (card.dataset.exertion !== moodState.exertion) card.dataset.exertion = moodState.exertion;
    if (card.dataset.sweat !== String(moodState.sweatDrops)) {
      card.dataset.sweat = String(moodState.sweatDrops);
    }

    card.style.setProperty("--cu-breath-sec", `${moodState.breathSec}s`);
    card.style.setProperty("--cu-hair-sec", `${moodState.hairFlutterSec}s`);
    card.style.setProperty("--cu-wave-sec", `${moodState.waveSpeedSec}s`);

    for (const flushEl of card.querySelectorAll(".cu-flush")) {
      flushEl.style.opacity = String(moodState.flushOpacity);
    }
    for (const sprayEl of card.querySelectorAll(".cu-spray")) {
      sprayEl.style.opacity = String(isZen || isCelebrating || isPaddling ? 0 : moodState.sprayOpacity);
    }

    const telEl = card.querySelector(".closeup-telemetry");
    if (telEl) {
      const parts = [];
      if (item.active && !item.inGap) parts.push(`${Math.round(moodState.speedKt)}kt`);
      else parts.push(moodState.moodLabel);
      if (moodState.hrBpm !== null && item.active && !item.inGap) {
        parts.push(`♥${moodState.hrBpm}`);
      }
      const telText = parts.join(" · ");
      if (telEl.textContent !== telText) telEl.textContent = telText;
    }
  }
}
