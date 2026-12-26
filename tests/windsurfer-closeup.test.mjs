import test from "node:test";
import assert from "node:assert/strict";
import { computeCloseupState, pickWorkMood } from "../public/js/windsurfer-closeup.js";

// Intent: verify Windsurfer Closeup maps <=2.5 mph to paddling/unhappy, 3 knots to neutral (neither happy nor unhappy), and fast speeds to happy/stoked.
test("computeCloseupState maps sailing speed cleanly to facial mood, paddling flag, and spray intensity", () => {
  const idle = computeCloseupState({ speedKt: 0, active: false });
  assert.equal(idle.mood, "chill");
  assert.equal(idle.paddling, false);
  assert.equal(idle.sprayOpacity, 0);

  const doldrums = computeCloseupState({ speedKt: 0.9, active: true });
  assert.equal(doldrums.mood, "frustrated");
  assert.equal(doldrums.paddling, true);
  assert.equal(doldrums.sprayOpacity, 0);

  // 2.0 kt (~2.30 mph <= 2.5 mph) -> annoyed + paddling
  const lightAir = computeCloseupState({ speedKt: 2.0, active: true });
  assert.equal(lightAir.mood, "annoyed");
  assert.equal(lightAir.paddling, true);

  // 3.0 kt (~3.45 mph > 2.5 mph) -> neutral (chill: neither happy nor unhappy) + NOT paddling
  const threeKnots = computeCloseupState({ speedKt: 3.0, active: true });
  assert.equal(threeKnots.mood, "chill");
  assert.equal(threeKnots.paddling, false);

  const sailing = computeCloseupState({ speedKt: 4.8, active: true });
  assert.equal(sailing.mood, "happy");
  assert.equal(sailing.paddling, false);
  assert.ok(sailing.sprayOpacity > 0 && sailing.sprayOpacity < 1);

  const ripping = computeCloseupState({ speedKt: 8.2, active: true });
  assert.equal(ripping.mood, "stoked");
  assert.equal(ripping.paddling, false);
  assert.equal(ripping.sprayOpacity, 1);
  assert.ok(
    ripping.hairFlutterSec < doldrums.hairFlutterSec,
    `expected faster hair flutter at 8.2kt (${ripping.hairFlutterSec}s) than 0.9kt (${doldrums.hairFlutterSec}s)`,
  );
});

// Intent: verify heart rate drives flush opacity, sweat droplets, and breathing pace cleanly without faking exertion when HR is absent.
test("computeCloseupState maps heart rate BPM to calm, warm, flustered, and redline exertion", () => {
  const noHr = computeCloseupState({ speedKt: 5.0, hrBpm: null, active: true });
  assert.equal(noHr.exertion, "calm");
  assert.equal(noHr.sweatDrops, 0);
  assert.equal(noHr.flushOpacity, 0);

  const calm = computeCloseupState({ speedKt: 4.0, hrBpm: 92, active: true });
  assert.equal(calm.exertion, "calm");
  assert.equal(calm.sweatDrops, 0);

  const warm = computeCloseupState({ speedKt: 4.5, hrBpm: 118, active: true });
  assert.equal(warm.exertion, "warm");
  assert.equal(warm.sweatDrops, 1);
  assert.ok(warm.flushOpacity > 0.2);

  const flustered = computeCloseupState({ speedKt: 2.0, hrBpm: 138, active: true });
  assert.equal(flustered.mood, "annoyed");
  assert.equal(flustered.paddling, true);
  assert.equal(flustered.exertion, "flustered");
  assert.equal(flustered.sweatDrops, 2);
  assert.ok(flustered.flushOpacity > warm.flushOpacity);

  const redline = computeCloseupState({ speedKt: 7.4, hrBpm: 162, active: true });
  assert.equal(redline.mood, "stoked");
  assert.equal(redline.exertion, "redline");
  assert.equal(redline.sweatDrops, 3);
  assert.ok(redline.flushOpacity >= 0.85);
  assert.ok(redline.breathSec < calm.breathSec);
});

// Intent: verify sailing downwind (within 100° total arc / ±50° of wind flow) at <=2.5 mph activates sail pumping instead of paddling.
test("computeCloseupState pumps the sail downwind at <=2.5 mph and paddles outside ±50°", () => {
  // Wind flowing North (0°); sailor drifting 1.6 kt heading NNE (25°) -> pumping sail, NOT paddling
  const downwindDrift = computeCloseupState({
    speedKt: 1.6,
    active: true,
    bearingDeg: 25,
    windFlowDeg: 0,
  });
  assert.equal(downwindDrift.paddling, false);
  assert.equal(downwindDrift.pumping, true);
  assert.equal(downwindDrift.moodLabel, "Pumping");
  assert.equal(downwindDrift.mood, "annoyed");

  // Same wind flowing North (0°); sailor on a beam reach (80°, outside ±50°) at 1.6 kt -> paddling!
  const beamSlow = computeCloseupState({
    speedKt: 1.6,
    active: true,
    bearingDeg: 80,
    windFlowDeg: 0,
  });
  assert.equal(beamSlow.paddling, true);
  assert.equal(beamSlow.pumping, false);
  assert.equal(beamSlow.zen, false);
  assert.equal(beamSlow.mood, "annoyed");
});

// Intent: verify Break state (inGap === true) activates cross-legged Zen meditation pose with calm breathing and no paddling.
test("computeCloseupState activates zen pose during Break (inGap) state", () => {
  const onBreak = computeCloseupState({
    speedKt: 0,
    hrBpm: 145,
    active: true,
    inGap: true,
  });
  assert.equal(onBreak.zen, true);
  assert.equal(onBreak.paddling, false);
  assert.equal(onBreak.mood, "chill");
  assert.equal(onBreak.moodLabel, "Break");
  assert.equal(onBreak.exertion, "calm");
  assert.equal(onBreak.sweatDrops, 0);
  assert.equal(onBreak.sprayOpacity, 0);
  assert.ok(onBreak.breathSec >= 3.2, `expected slow meditative breath, got ${onBreak.breathSec}s`);

  // Short (<5 min) gap suppresses Zen pose; >=5 min enables it
  const shortBreak = computeCloseupState({ speedKt: 0, active: true, inGap: true, gapDurationSec: 240 });
  assert.equal(shortBreak.zen, false);
  const longBreak = computeCloseupState({ speedKt: 0, active: true, inGap: true, gapDurationSec: 300 });
  assert.equal(longBreak.zen, true);

  // Short (<5 min) slow spell suppresses paddling pose; >=5 min enables it
  const shortPad = computeCloseupState({
    speedKt: 1.5,
    active: true,
    bearingDeg: 80,
    windFlowDeg: 0,
    paddlingDurationSec: 240,
  });
  assert.equal(shortPad.paddling, false);
  const longPad = computeCloseupState({
    speedKt: 1.5,
    active: true,
    bearingDeg: 80,
    windFlowDeg: 0,
    paddlingDurationSec: 300,
  });
  assert.equal(longPad.paddling, true);
});

// Intent: verify Finished state activates post-leg beer drinking & cheering celebration instead of blank "Ready".
test("computeCloseupState activates beer-cheering celebration when a sailor finishes", () => {
  const preStart = computeCloseupState({ speedKt: 0, active: false, finished: false });
  assert.equal(preStart.celebrating, false);
  assert.equal(preStart.moodLabel, "Ready");

  const done = computeCloseupState({ speedKt: 0, active: false, finished: true });
  assert.equal(done.celebrating, true);
  assert.equal(done.zen, false);
  assert.equal(done.paddling, false);
  assert.equal(done.mood, "stoked");
  assert.equal(done.moodLabel, "Cheers!");
  assert.equal(done.sprayOpacity, 0);
});

// Intent: verify absent-day desk-working state maps cleanly to "At work" with neutral or upset moods only.
test("computeCloseupState and pickWorkMood model working-at-computer absent-day state", () => {
  const neutralDesk = computeCloseupState({ working: true, workMood: "chill" });
  assert.equal(neutralDesk.working, true);
  assert.equal(neutralDesk.mood, "chill");
  assert.equal(neutralDesk.moodLabel, "At work");
  assert.equal(neutralDesk.zen, false);
  assert.equal(neutralDesk.celebrating, false);
  assert.equal(neutralDesk.paddling, false);
  assert.equal(neutralDesk.sprayOpacity, 0);

  const upsetDesk = computeCloseupState({ working: true, workMood: "frustrated" });
  assert.equal(upsetDesk.working, true);
  assert.equal(upsetDesk.mood, "frustrated");
  assert.equal(upsetDesk.moodLabel, "At work");

  // pickWorkMood yields only neutral (chill) or upset (annoyed / frustrated) across [0, 1)
  const samples = [0.05, 0.4, 0.5, 0.75, 0.95].map((v) => pickWorkMood(() => v));
  assert.deepEqual(samples, ["chill", "chill", "annoyed", "annoyed", "frustrated"]);
});

// Intent: verify forcedPaddling puts the closeup cam into SUP paddling mode regardless of speed or downwind angle (while yielding to >=5 min Zen breaks).
test("computeCloseupState honors forcedPaddling override cleanly", () => {
  const forcedFast = computeCloseupState({
    speedKt: 3.4,
    active: true,
    bearingDeg: 180,
    windFlowDeg: 180,
    forcedPaddling: true,
  });
  assert.equal(forcedFast.paddling, true);
  assert.equal(forcedFast.pumping, false);
  assert.equal(forcedFast.moodLabel, "Paddling");

  const forcedShortGap = computeCloseupState({
    speedKt: 0,
    active: true,
    inGap: true,
    gapDurationSec: 222,
    forcedPaddling: true,
  });
  assert.equal(forcedShortGap.paddling, true);
  assert.equal(forcedShortGap.zen, false);
  assert.equal(forcedShortGap.moodLabel, "Paddling");

  const longBreak = computeCloseupState({
    speedKt: 0,
    active: true,
    inGap: true,
    gapDurationSec: 1975,
    forcedPaddling: true,
  });
  assert.equal(longBreak.zen, true);
  assert.equal(longBreak.paddling, false);
});
