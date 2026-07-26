import assert from "assert";
import { TeamMode } from "../../shared/gameConfig";
import { getBotAutoFillModeKey, getBotAutoFillPolicy } from "./botAutoFill";
import { Config } from "./config";

const previous = JSON.parse(JSON.stringify(Config.botAutoFill)) as typeof Config.botAutoFill;
try {
    Config.botAutoFill.defaultJoinIntervalMs = 3500;
    Config.botAutoFill.ordinaryBotLimit = 7;
    Config.botAutoFill.modeOverrides = {
        [getBotAutoFillModeKey("main", TeamMode.Solo)]: {
            joinIntervalMs: 1250,
            targetPlayerCount: 11,
        },
        [getBotAutoFillModeKey("faction", TeamMode.Squad)]: {
            joinIntervalMs: 5000,
            botLimit: 24,
        },
    };

    const solo = getBotAutoFillPolicy("main", TeamMode.Solo);
    assert.ok(solo);
    assert.equal(solo.joinIntervalMs, 1250);
    assert.equal(solo.maxBotCount, 7);
    assert.equal(solo.targetPlayerCount, 11);

    const duo = getBotAutoFillPolicy("main", TeamMode.Duo);
    assert.ok(duo);
    assert.equal(duo.joinIntervalMs, 3500);
    assert.equal(duo.maxBotCount, 7);
    assert.equal(duo.targetPlayerCount, 20);

    const faction = getBotAutoFillPolicy("faction", TeamMode.Squad);
    assert.ok(faction);
    assert.equal(faction.joinIntervalMs, 5000);
    assert.equal(faction.factionBotCapTotal, 24);
    assert.equal(faction.factionBotCapPerTeam, 12);

    Config.botAutoFill.modeOverrides[getBotAutoFillModeKey("faction", TeamMode.Squad)] = {
        joinIntervalMs: 800,
        botLimit: 25,
    };
    const normalizedFaction = getBotAutoFillPolicy("faction", TeamMode.Squad);
    assert.equal(normalizedFaction?.factionBotCapTotal, 24);
    assert.equal(normalizedFaction?.factionBotCapPerTeam, 12);
    console.log("Bot auto-fill config smoke test passed: live per-mode cadence, one shared Solo/Duo/Squad AI cap, per-mode targets, and balanced faction total limits.");
} finally {
    Config.botAutoFill.defaultJoinIntervalMs = previous.defaultJoinIntervalMs;
    Config.botAutoFill.ordinaryBotLimit = previous.ordinaryBotLimit;
    Config.botAutoFill.modeOverrides = previous.modeOverrides;
}
