import assert from "assert";

import {
    angularDistance,
    normalizeDirection,
    predictTrackedAimDirection,
    rotateDirectionTowards,
    shortestAngleDelta,
    shouldDelayGunfire,
} from "./bot/aimControl";

const deg = (value: number): number => (value * Math.PI) / 180;

const invalid = normalizeDirection({ x: Number.NaN, y: 0 }, { x: 0, y: 2 });
assert.ok(Math.abs(invalid.x) < 1e-9);
assert.ok(Math.abs(invalid.y - 1) < 1e-9);

assert.ok(Math.abs(shortestAngleDelta(deg(179), deg(-179)) - deg(2)) < 1e-9);
assert.ok(Math.abs(shortestAngleDelta(deg(-179), deg(179)) + deg(2)) < 1e-9);

const start = { x: 1, y: 0 };
const opposite = { x: -1, y: 0 };
const firstFrame = rotateDirectionTowards(start, opposite, deg(500), 16);
const firstFrameTurn = angularDistance(start, firstFrame);
assert.ok(firstFrameTurn > deg(7.9) && firstFrameTurn < deg(8.1));
assert.ok(angularDistance(firstFrame, opposite) > deg(170));

// A stalled event loop must not turn the delayed packet into an instant snap.
const delayedFrame = rotateDirectionTowards(start, opposite, deg(500), 1000);
const delayedTurn = angularDistance(start, delayedFrame);
assert.ok(delayedTurn > deg(49.9) && delayedTurn < deg(50.1));

let direction = start;
for (let index = 0; index < 30; index += 1) {
    direction = rotateDirectionTowards(direction, opposite, deg(500), 16);
}
assert.ok(angularDistance(direction, opposite) < 1e-6);


const tracked = predictTrackedAimDirection(
    { x: 10, y: 10 },
    { x: 20, y: 10 },
    { x: 0, y: 10 },
    0.1,
);
assert.ok(tracked.x > 0.99);
assert.ok(tracked.y > 0.09 && tracked.y < 0.11);
assert.equal(shouldDelayGunfire(deg(30), true), true);
assert.equal(shouldDelayGunfire(deg(5), false), false);

const smallTarget = { x: Math.cos(deg(5)), y: Math.sin(deg(5)) };
const noOvershoot = rotateDirectionTowards(start, smallTarget, deg(500), 16);
assert.ok(angularDistance(noOvershoot, smallTarget) < 1e-9);

console.log("Aim control smoke test passed: reload tracking can turn smoothly without one-frame snapping.");
