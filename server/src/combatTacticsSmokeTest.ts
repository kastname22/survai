import assert from "assert";

import {
    closeRangeCombatDirection,
    coverGeometry,
    nextPeekPhase,
    obstacleBlocksBody,
    predictInterceptPoint,
} from "./bot/combatTactics";

const intercept = predictInterceptPoint({
    shooterPos: { x: 0, y: 0 },
    targetPos: { x: 50, y: 0 },
    targetVelocity: { x: 0, y: 6 },
    targetAcceleration: { x: 0, y: 0 },
    projectileSpeed: 100,
    leadFactor: 1,
});
assert(intercept.point.y > 2, "moving target must be led instead of aimed at current position");
assert(intercept.interceptSeconds > 0 && intercept.interceptSeconds < 0.9);

const close = closeRangeCombatDirection({
    myPos: { x: 0, y: 0 },
    enemyPos: { x: 4, y: 0 },
    enemyVelocity: { x: 0, y: 3 },
    enemyFacing: { x: -1, y: 0 },
    desiredDistance: 7,
    strafeSign: 1,
    health: 25,
    recentlyDamaged: true,
    targetDistance: 4,
});
assert(close.x < 0, "a hurt bot inside its desired range must create distance");
assert(Math.abs(close.y) > 0.25, "close combat must retain a lateral dodge component");

const cover = coverGeometry({
    obstaclePos: { x: 10, y: 0 },
    obstacleRadius: 2,
    enemyPos: { x: 0, y: 0 },
    playerRadius: 0.72,
});
assert(cover.anchor.x > 12.5, "hidden anchor must sit fully behind the obstacle");
assert(cover.leftPeek.y * cover.rightPeek.y < 0, "peek points must exist on opposite sides");
assert(
    obstacleBlocksBody({ x: 0, y: 0 }, cover.anchor, { x: 10, y: 0 }, 2, 0.72),
    "the hidden anchor must keep the whole player collider behind cover",
);

const peek = nextPeekPhase({
    phase: "hide",
    timestamp: 1000,
    phaseUntil: 900,
    alignedForShot: false,
    firedDuringPeek: false,
    automatic: false,
    fireDelayMs: 500,
});
assert.equal(peek.phase, "peek");
const retreat = nextPeekPhase({
    phase: "peek",
    timestamp: 1200,
    phaseUntil: 1500,
    alignedForShot: true,
    firedDuringPeek: true,
    automatic: false,
    fireDelayMs: 500,
});
assert.equal(retreat.phase, "return");

console.log("Combat tactics smoke test passed: intercept tracking, close-range orbiting, full-body cover, and Pro peek cycle.");
