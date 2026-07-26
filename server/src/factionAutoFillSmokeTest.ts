import assert from "assert/strict";
import { TeamMode } from "../../shared/gameConfig";
import * as net from "../../shared/net/net";
import {
    getBotAutoFillPolicy,
    planFactionBotTeamIds,
    shouldAutoFillRoom,
} from "./botAutoFill";
import { Game } from "./game/game";

async function testForcedFactionToken(): Promise<void> {
    const game = new Game(
        "faction-autofill-forced-team",
        { mapName: "faction", teamMode: TeamMode.Squad },
        () => {},
        () => {},
    );
    await game.init();

    const token = "forced-faction-bots";
    game.addJoinToken(token, true, 2, 60_000, false, true, [1, 2]);

    const addBot = (socketId: string, name: string) => {
        const join = new net.JoinMsg();
        join.protocol = 111;
        join.matchPriv = token;
        join.name = name;
        const player = game.playerBarn.addPlayer(socketId, join);
        assert(player);
        return player;
    };

    const blueBot = addBot("faction-bot-blue", "Blue Bot");
    const redBot = addBot("faction-bot-red", "Red Bot");

    assert.equal(blueBot.teamId, 1);
    assert.equal(redBot.teamId, 2);
    assert.deepEqual(game.serverBotTeamCounts, [1, 1]);
}

async function main(): Promise<void> {
    assert.equal(
        shouldAutoFillRoom({ stopped: false, privateGame: true, alreadyCompleted: false }),
        true,
        "private/invite rooms must use the same auto-fill scheduler",
    );
    assert.equal(
        shouldAutoFillRoom({ stopped: true, privateGame: true, alreadyCompleted: false }),
        false,
        "stopped private rooms must not be filled",
    );

    const policy = getBotAutoFillPolicy("faction", TeamMode.Squad);
    assert(policy, "50v50 policy should exist");
    assert.equal(policy.factionMode, true);
    assert.equal(policy.spawnPerSecond, 1, "50v50 must reserve one bot per scheduler tick");
    assert.equal(
        policy.factionBotCapPerTeam,
        20,
        "each 50v50 faction must be capped at 20 server bots",
    );
    assert.equal(
        policy.processBatchSize,
        8,
        "50v50 should reserve eight sequential joins in one worker process",
    );
    assert.equal(
        policy.joinIntervalMs,
        2000,
        "batched workers must preserve the one bot every two seconds entry rate",
    );

    const soloPolicy = getBotAutoFillPolicy("main", TeamMode.Solo);
    assert(soloPolicy, "ordinary solo policy should exist");
    assert.equal(
        soloPolicy.joinIntervalMs,
        2000,
        "all public rooms must use the same two-second AI join cadence",
    );

    assert.deepEqual(
        planFactionBotTeamIds({
            connectedBotTeamCounts: [0, 0],
            pendingBotTeamCounts: [0, 0],
            connectedPlayerCount: 0,
            reservedHumanCount: 0,
            maxPlayers: 100,
            spawnPerSecond: policy.processBatchSize ?? 1,
            botCapPerTeam: 20,
        }),
        [1, 2, 1, 2, 1, 2, 1, 2],
        "one worker batch should stay balanced while reserving eight future joins",
    );

    assert.deepEqual(
        planFactionBotTeamIds({
            connectedBotTeamCounts: [0, 0],
            pendingBotTeamCounts: [0, 0],
            connectedPlayerCount: 0,
            reservedHumanCount: 0,
            maxPlayers: 100,
            spawnPerSecond: 1,
            botCapPerTeam: 20,
        }),
        [1],
        "an empty room should receive only one bot on the first tick",
    );

    assert.deepEqual(
        planFactionBotTeamIds({
            connectedBotTeamCounts: [1, 0],
            pendingBotTeamCounts: [0, 0],
            connectedPlayerCount: 1,
            reservedHumanCount: 0,
            maxPlayers: 100,
            spawnPerSecond: 1,
            botCapPerTeam: 20,
        }),
        [2],
        "the next tick should fill the smaller faction",
    );

    assert.deepEqual(
        planFactionBotTeamIds({
            connectedBotTeamCounts: [20, 18],
            pendingBotTeamCounts: [0, 0],
            connectedPlayerCount: 38,
            reservedHumanCount: 0,
            maxPlayers: 100,
            spawnPerSecond: 1,
            botCapPerTeam: 20,
        }),
        [2],
        "a capped faction must not receive more bots",
    );

    assert.deepEqual(
        planFactionBotTeamIds({
            connectedBotTeamCounts: [19, 19],
            pendingBotTeamCounts: [1, 1],
            connectedPlayerCount: 38,
            reservedHumanCount: 0,
            maxPlayers: 100,
            spawnPerSecond: 1,
            botCapPerTeam: 20,
        }),
        [],
        "pending joins must count toward the 20+20 cap",
    );

    assert.deepEqual(
        planFactionBotTeamIds({
            connectedBotTeamCounts: [10, 10],
            pendingBotTeamCounts: [0, 0],
            connectedPlayerCount: 98,
            reservedHumanCount: 1,
            maxPlayers: 100,
            spawnPerSecond: 1,
            botCapPerTeam: 20,
        }),
        [1],
        "one remaining non-reserved room slot may receive one bot",
    );

    assert.deepEqual(
        planFactionBotTeamIds({
            connectedBotTeamCounts: [10, 10],
            pendingBotTeamCounts: [0, 0],
            connectedPlayerCount: 99,
            reservedHumanCount: 1,
            maxPlayers: 100,
            spawnPerSecond: 1,
            botCapPerTeam: 20,
        }),
        [],
        "reserved human slots must block the last room slot",
    );

    assert.deepEqual(
        planFactionBotTeamIds({
            connectedBotTeamCounts: [20, 20],
            pendingBotTeamCounts: [0, 0],
            connectedPlayerCount: 40,
            reservedHumanCount: 0,
            maxPlayers: 100,
            spawnPerSecond: 1,
            botCapPerTeam: 20,
        }),
        [],
        "20+20 bots is a hard maximum even when the room has spare slots",
    );

    await testForcedFactionToken();

    console.log(
        "Faction auto-fill smoke test passed: one bot every two seconds, eight-bot worker batching, balanced assignment, pending reservations, room capacity, and 20+20 hard cap.",
    );
}

void main();
