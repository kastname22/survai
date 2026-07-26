import assert from "assert";
import { isInsideGasCircle, selectGasEscapeTarget } from "./bot/gasEscape";

const current = { center: { x: 100, y: 100 }, radius: 60 };
const future = { center: { x: 125, y: 100 }, radius: 34 };
const myPos = { x: 166, y: 100 };

const target = selectGasEscapeTarget({
    myPos,
    current,
    future,
    phase: "mid",
    urgent: false,
    mapWidth: 220,
    mapHeight: 220,
    pathPenalty: (point) => (point.y < 98 ? 2 : 0),
});
assert.equal(isInsideGasCircle(target, current, "mid"), true);
assert.equal(isInsideGasCircle(target, future, "mid", 3), true);
assert(target.y >= 98, "blocked lower route must not be selected");

const urgent = selectGasEscapeTarget({
    myPos,
    current,
    future,
    phase: "late",
    urgent: true,
    mapWidth: 220,
    mapHeight: 220,
    pathPenalty: () => 0,
});
assert.equal(isInsideGasCircle(urgent, current, "late"), true);
assert(distance(myPos, urgent) < distance(myPos, current.center));

console.log("Gas escape smoke test passed: current/future-circle targeting, obstacle alternatives and urgent shortest-route selection.");

function distance(a: { x: number; y: number }, b: { x: number; y: number }): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
}
