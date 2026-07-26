import assert from "assert";
import { planStuckRecovery, type NavigationBlocker } from "./bot/navigationController";

const bounds = { minX: 0, minY: 0, maxX: 100, maxY: 100 };

const frontBlocker: NavigationBlocker[] = [
    { id: 1, pos: { x: 4, y: 0 }, radius: 2.2 },
];
const first = planStuckRecovery(
    { x: 0, y: 0 },
    frontBlocker,
    {
        desiredDirection: { x: 1, y: 0 },
        attempt: 1,
        clearance: 0.9,
        bounds,
    },
);
assert.ok(Math.abs(first.direction.y) > 0.35, "a frontal blocker should produce a sidestep");
assert.ok(first.clearance > 2, "the selected sidestep must have usable clearance");

const corner: NavigationBlocker[] = [
    { id: 1, pos: { x: 53.2, y: 50 }, radius: 2.1 },
    { id: 2, pos: { x: 50, y: 53.1 }, radius: 2.1 },
];
const cornerPlan = planStuckRecovery(
    { x: 50, y: 50 },
    corner,
    {
        desiredDirection: { x: 1, y: 0 },
        attempt: 3,
        previousDirection: first.direction,
        clearance: 0.9,
        bounds,
    },
);
assert.ok(
    cornerPlan.direction.y < -0.15 || cornerPlan.direction.x < -0.15,
    "repeated recovery should escape the blocked corner rather than repeat the same push",
);

const repeated = planStuckRecovery(
    { x: 50, y: 50 },
    frontBlocker.map((blocker) => ({ ...blocker, pos: { x: blocker.pos.x + 50, y: blocker.pos.y + 50 } })),
    {
        desiredDirection: { x: 1, y: 0 },
        attempt: 4,
        previousDirection: first.direction,
        clearance: 0.9,
        bounds,
    },
);
assert.ok(
    repeated.direction.x < 0.8 || Math.sign(repeated.direction.y) !== Math.sign(first.direction.y),
    "later attempts should not select the exact same failed direction",
);

console.log("Navigation recovery smoke test passed");
