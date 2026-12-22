import test from "node:test";
import assert from "node:assert/strict";
import { computeCloseupState } from "../public/js/windsurfer-closeup.js";

// Intent: verify Windsurfer Closeup mood responds monotonically to sailing speed (frustrated -> annoyed -> happy -> stoked).
test("computeCloseupState maps sailing speed cleanly to facial mood and spray intensity", () => {
  const idle = computeCloseupState({ speedKt: 0, active: false });
  assert.equal(idle.mood, "chill");
  assert.equal(idle.sprayOpacity, 0);

  const doldrums = computeCloseupState({ speedKt: 0.9, active: true });
  assert.equal(doldrums.mood, "frustrated");
  assert.equal(doldrums.sprayOpacity, 0);

  const lightAir = computeCloseupState({ speedKt: 2.6, active: true });
  assert.equal(lightAir.mood, "annoyed");

  const sailing = computeCloseupState({ speedKt: 4.8, active: true });
  assert.equal(sailing.mood, "happy");
  assert.ok(sailing.sprayOpacity > 0 && sailing.sprayOpacity < 1);

  const ripping = computeCloseupState({ speedKt: 8.2, active: true });
  assert.equal(ripping.mood, "stoked");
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
