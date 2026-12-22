/**
 * Kerbal Space Program-inspired "Windsurfer Closeup" cockpit portrait cam.
 *
 * Pure mood/exertion telemetry mapper + zero-churn painterly SVG renderer:
 * - Speed controls emotional valence (stoked grin when planing -> happy -> annoyed -> frustrated doldrums).
 * - Heart rate (when recorded) controls physical exertion (calm -> rosy warm -> sweaty flustered -> redline).
 * - Sky backdrop syncs live with the Sun Dial phase (dawn, morning, midday, afternoon, golden, dusk, night).
 */

export const CLOSEUP_SPEED_THRESHOLDS = Object.freeze({
  frustratedMax: 1.5,
  annoyedMax: 3.5,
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
  },
  {
    skinLight: "#fae0c8",
    skinMid: "#eab994",
    skinShadow: "#c78d66",
    hairDark: "#6a341e",
    hairMid: "#9c5231",
    hairLight: "#c87a4e",
    iris: "#3b7652",
    stubbleOpacity: 0.08,
    hairStyle: "tufted",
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
  const slot = Number.isInteger(index) ? index : hashString(String(riderId || ""));
  return CHARACTER_PRESETS[slot % CHARACTER_PRESETS.length];
}

/**
 * Pure telemetry -> facial mood & physical exertion state mapper.
 */
export function computeCloseupState({
  speedKt = 0,
  hrBpm = null,
  active = false,
  inGap = false,
} = {}) {
  const safeSpeed = Number.isFinite(speedKt) && speedKt > 0 ? speedKt : 0;
  const hasHr = Number.isFinite(hrBpm) && hrBpm > 0;
  const safeHr = hasHr ? hrBpm : null;

  let mood = "chill";
  let moodLabel = "Ready";
  if (active && !inGap) {
    if (safeSpeed >= CLOSEUP_SPEED_THRESHOLDS.happyMax) {
      mood = "stoked";
      moodLabel = "Ripping!";
    } else if (safeSpeed >= CLOSEUP_SPEED_THRESHOLDS.annoyedMax) {
      mood = "happy";
      moodLabel = "Sailing";
    } else if (safeSpeed >= CLOSEUP_SPEED_THRESHOLDS.frustratedMax) {
      mood = "annoyed";
      moodLabel = "Light air";
    } else {
      mood = "frustrated";
      moodLabel = "Doldrums";
    }
  } else if (inGap) {
    mood = "chill";
    moodLabel = "Break";
  }

  let exertion = "calm";
  let sweatDrops = 0;
  let flushOpacity = 0;
  let breathSec = 2.6;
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
  if (style === "swept") {
    return `
      <path class="cu-hair-back" d="M 33 52 Q 29 31 44 22 Q 61 14 78 23 Q 91 32 87 52 Q 80 42 60 40 Q 40 42 33 52 Z" fill="${preset.hairDark}"/>
      <g class="cu-hair-top">
        <path d="M 34 45 Q 35 23 55 18 Q 76 15 87 30 Q 92 38 87 46 Q 79 34 65 31 Q 49 28 34 45 Z" fill="url(#${ids.hair})"/>
        <path class="cu-hair-tuft" d="M 42 26 Q 58 17 77 24 Q 65 25 53 29 Z" fill="${preset.hairLight}" opacity="0.65"/>
        <path class="cu-hair-tuft" d="M 76 23 Q 88 24 94 19 Q 89 31 81 33 Z" fill="${preset.hairMid}"/>
      </g>
    `;
  }
  if (style === "tufted") {
    return `
      <path class="cu-hair-back" d="M 34 54 Q 29 30 46 21 Q 62 15 79 22 Q 92 33 86 54 Q 76 42 60 41 Q 43 42 34 54 Z" fill="${preset.hairDark}"/>
      <g class="cu-hair-top">
        <path d="M 35 46 Q 36 22 57 17 Q 76 16 86 33 Q 89 40 85 47 Q 76 33 61 32 Q 46 31 35 46 Z" fill="url(#${ids.hair})"/>
        <path class="cu-hair-tuft" d="M 52 19 Q 61 11 71 17 Q 63 20 56 23 Z" fill="${preset.hairLight}" opacity="0.7"/>
        <path class="cu-hair-tuft" d="M 35 34 Q 27 29 29 22 Q 37 26 42 31 Z" fill="${preset.hairMid}"/>
      </g>
    `;
  }
  // Default wavy tousled windsurfer hair
  return `
    <path class="cu-hair-back" d="M 33 54 Q 28 32 43 21 Q 60 13 78 21 Q 92 31 87 54 Q 78 42 60 41 Q 41 42 33 54 Z" fill="${preset.hairDark}"/>
    <g class="cu-hair-top">
      <path d="M 34 47 Q 34 24 54 18 Q 74 14 86 29 Q 90 38 86 47 Q 76 34 62 32 Q 47 31 34 47 Z" fill="url(#${ids.hair})"/>
      <path class="cu-hair-tuft" d="M 45 24 Q 60 16 74 22 Q 62 24 51 28 Z" fill="${preset.hairLight}" opacity="0.72"/>
      <path class="cu-hair-tuft" d="M 73 20 Q 86 17 93 13 Q 88 26 80 30 Z" fill="${preset.hairMid}"/>
      <path class="cu-hair-tuft" d="M 40 28 Q 31 24 27 19 Q 35 29 41 34 Z" fill="${preset.hairMid}"/>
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

        <!-- Hint of colored windsurf sail + mast edge behind sailor -->
        <path d="M -4 -2 L 26 -2 Q 16 42 12 88 L -4 88 Z" fill="${accent}" opacity="0.28"/>
        <line x1="22" y1="-2" x2="10" y2="92" stroke="rgba(255,255,255,0.22)" stroke-width="2.2"/>

        <!-- Animated sailor rig (bobbing with swell + breathing heave from HR) -->
        <g class="cu-rig">
          <!-- Neoprene wetsuit shoulders + PFD vest in sailor track color -->
          <path d="M 16 126 Q 21 95 45 89 L 75 89 Q 99 95 104 126 Z" fill="#1b2630" stroke="#0c141b" stroke-width="1.6"/>
          <path d="M 32 126 L 37 92 L 50 90 L 53 126 Z" fill="${accent}" opacity="0.92" stroke="#0c141b" stroke-width="1.2"/>
          <path d="M 88 126 L 83 92 L 70 90 L 67 126 Z" fill="${accent}" opacity="0.92" stroke="#0c141b" stroke-width="1.2"/>
          <rect x="49" y="102" width="22" height="5" rx="2" fill="#0f1820" stroke="rgba(255,255,255,0.22)" stroke-width="0.9"/>
          <rect x="57" y="101" width="6" height="7" rx="1.2" fill="#344858"/>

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
                <rect class="cu-eyelid" x="43.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
              </g>
              <g class="cu-eye cu-eye-right">
                <ellipse class="cu-sclera" cx="70.5" cy="54" rx="5.3" ry="4.6" fill="#ffffff" stroke="#3a271c" stroke-width="1"/>
                <circle class="cu-iris" cx="70.2" cy="54.2" r="2.7" fill="${preset.iris}"/>
                <circle class="cu-pupil" cx="70.2" cy="54.2" r="1.4" fill="#10151a"/>
                <circle cx="71.5" cy="52.8" r="1.05" fill="#ffffff"/>
                <path class="cu-eye-happy-arc" d="M 65 55 Q 70.5 50 76 55" fill="none" stroke="#2d1e15" stroke-width="2.1" stroke-linecap="round"/>
                <rect class="cu-eyelid" x="64.5" y="48.5" width="12" height="11" rx="5" fill="${preset.skinMid}"/>
              </g>
            </g>

            <!-- Articulated expressive eyebrows -->
            <path class="cu-brow cu-brow-left" d="M 43 46.5 Q 49.5 44.2 55.5 46.2" fill="none" stroke="${preset.hairDark}" stroke-width="2.4" stroke-linecap="round"/>
            <path class="cu-brow cu-brow-right" d="M 64.5 46.2 Q 70.5 44.2 77 46.5" fill="none" stroke="${preset.hairDark}" stroke-width="2.4" stroke-linecap="round"/>

            <!-- Sculpted nose bridge + shadow -->
            <path d="M 60 53 L 58.6 62.2 Q 60.4 64 62.6 62.4" fill="none" stroke="${preset.skinShadow}" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>
            <line x1="60.6" y1="53.5" x2="60.1" y2="60.2" stroke="#ffffff" stroke-width="1" opacity="0.28" stroke-linecap="round"/>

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
              <path d="M 53 71.5 Q 60.5 73.6 67 71" fill="none" stroke="#4a261d" stroke-width="1.9" stroke-linecap="round"/>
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

            <!-- Front wispy wind-blown bangs over forehead -->
            <path class="cu-bangs" d="M 38 41 Q 49 32 62 34 Q 73 35 82 41 Q 72 30 58 29 Q 45 29 38 41 Z" fill="url(#${ids.hair})"/>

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

        <!-- High-speed sea spray & wind streaks across lens -->
        <g class="cu-spray" style="opacity:0">
          <line x1="12" y1="22" x2="34" y2="17" stroke="rgba(255,255,255,0.68)" stroke-width="1.3" stroke-linecap="round"/>
          <line x1="84" y1="32" x2="112" y2="26" stroke="rgba(255,255,255,0.55)" stroke-width="1.1" stroke-linecap="round"/>
          <circle cx="24" cy="72" r="1.8" fill="rgba(210,246,255,0.85)"/>
          <circle cx="98" cy="62" r="1.5" fill="rgba(255,255,255,0.8)"/>
          <circle cx="106" cy="84" r="2.1" fill="rgba(210,246,255,0.75)"/>
          <circle cx="16" cy="96" r="1.4" fill="rgba(255,255,255,0.72)"/>
        </g>

        <!-- Subtle Kerbal-style cockpit cam vignette & corner reticle ticks -->
        <rect x="0" y="0" width="120" height="124" rx="7" fill="none" stroke="rgba(0,0,0,0.42)" stroke-width="6"/>
        <path d="M 6 14 L 6 6 L 14 6 M 106 6 L 114 6 L 114 14" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1.1"/>
      </g>
    </svg>
  `;
}

/**
 * Render and update KSP-style Windsurfer Closeup crew portrait cards without DOM thrashing.
 */
export function renderWindsurferCloseups(containerEl, entries, { skyPhase = "morning" } = {}) {
  if (!containerEl) return;
  if (!entries || entries.length === 0) {
    containerEl.hidden = true;
    if (containerEl.childElementCount > 0) containerEl.replaceChildren();
    return;
  }

  containerEl.hidden = false;
  if (containerEl.dataset.phase !== skyPhase) {
    containerEl.dataset.phase = skyPhase;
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
      card.innerHTML = `
        <div class="closeup-frame">
          ${buildPortraitSvg(item.rider, i)}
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
    });

    if (card.dataset.mood !== moodState.mood) card.dataset.mood = moodState.mood;
    if (card.dataset.exertion !== moodState.exertion) card.dataset.exertion = moodState.exertion;
    if (card.dataset.sweat !== String(moodState.sweatDrops)) {
      card.dataset.sweat = String(moodState.sweatDrops);
    }

    card.style.setProperty("--cu-breath-sec", `${moodState.breathSec}s`);
    card.style.setProperty("--cu-hair-sec", `${moodState.hairFlutterSec}s`);
    card.style.setProperty("--cu-wave-sec", `${moodState.waveSpeedSec}s`);

    const flushEl = card.querySelector(".cu-flush");
    if (flushEl) flushEl.style.opacity = String(moodState.flushOpacity);
    const sprayEl = card.querySelector(".cu-spray");
    if (sprayEl) sprayEl.style.opacity = String(moodState.sprayOpacity);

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
