import assert from "assert/strict";

import { InputMsg, MsgStream, MsgType } from "../../shared/net/net";
import { sanitizeMouseDistance } from "./bot/inputSafety";
import { movementInputFromDirection } from "./bot/movementInput";

const cases: Array<[unknown, number]> = [
    [255, 64],
    [120, 64],
    [64, 64],
    [50, 50],
    [-5, 0],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 0],
    [undefined, 0],
];

for (const [input, expected] of cases) {
    assert.equal(sanitizeMouseDistance(input), expected);

    const msg = new InputMsg();
    msg.toMouseLen = sanitizeMouseDistance(input);
    const stream = new MsgStream(new ArrayBuffer(256));
    stream.serializeMsg(MsgType.Input, msg);
    assert.ok(stream.stream.byteIndex > 0);
}

assert.deepEqual(movementInputFromDirection({ x: 0, y: 1 }), {
    up: true,
    down: false,
    left: false,
    right: false,
});
assert.deepEqual(movementInputFromDirection({ x: 0, y: -1 }), {
    up: false,
    down: true,
    left: false,
    right: false,
});
assert.deepEqual(movementInputFromDirection({ x: 1, y: 0 }), {
    up: false,
    down: false,
    left: false,
    right: true,
});

console.log("SmartBot input safety smoke test passed: mouse distance and world-space movement mapping are valid.");
