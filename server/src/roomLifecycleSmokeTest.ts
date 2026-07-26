import assert from "assert";
import { shouldCloseUnwatchedBotRoom } from "./game/roomLifecycle";

assert.equal(
    shouldCloseUnwatchedBotRoom({
        mapName: "main",
        hadConnectedHuman: false,
        connectedHumanCount: 0,
        connectedServerBotCount: 12,
    }),
    false,
    "a room must not close before any human has connected",
);

assert.equal(
    shouldCloseUnwatchedBotRoom({
        mapName: "main",
        hadConnectedHuman: true,
        connectedHumanCount: 1,
        connectedServerBotCount: 12,
    }),
    false,
    "a dead viewer or spectator still counts as a connected human",
);

assert.equal(
    shouldCloseUnwatchedBotRoom({
        mapName: "main",
        hadConnectedHuman: true,
        connectedHumanCount: 0,
        connectedServerBotCount: 12,
    }),
    true,
    "a previously watched bot-only room should close",
);

assert.equal(
    shouldCloseUnwatchedBotRoom({
        mapName: "duel",
        hadConnectedHuman: true,
        connectedHumanCount: 0,
        connectedServerBotCount: 1,
    }),
    false,
    "1v1 rooms are exempt",
);

assert.equal(
    shouldCloseUnwatchedBotRoom({
        mapName: "main",
        hadConnectedHuman: true,
        connectedHumanCount: 0,
        connectedServerBotCount: 0,
    }),
    false,
    "the bot-only shutdown rule requires at least one connected server bot",
);

console.log("Room lifecycle smoke test passed");
