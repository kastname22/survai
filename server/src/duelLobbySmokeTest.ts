import assert from "assert/strict";
import { TeamMode } from "../../shared/gameConfig";
import { Config } from "./config";
import {
    DuelLobbyError,
    DuelLobbyService,
    type DuelLobbyLoadout,
} from "./duelLobby";
import type { GameData } from "./game/gameManager";

async function main(): Promise<void> {
    const games = new Map<string, GameData>();
    let createdLoadout: DuelLobbyLoadout | undefined;
    let createdCount = 0;
    const service = new DuelLobbyService(
        async (loadout) => {
            createdLoadout = loadout;
            const gameId = `private-duel-${++createdCount}`;
            games.set(gameId, {
                id: gameId,
                teamMode: TeamMode.Solo,
                mapName: "duel",
                canJoin: true,
                aliveCount: 0,
                connectedCount: 0,
                humanPlayerCount: 0,
                aiPlayerCount: 0,
                spectatorCount: 0,
                serverBotCount: 0,
                serverBotTeamCounts: [],
                reservedHumanCount: 0,
                startedTime: 0,
                stopped: false,
                privateGame: true,
            });
            return {
                gameId,
                matches: Array.from({ length: loadout.aiEnabled ? 1 : 2 }, (_, index) => ({
                    zone: "",
                    gameId,
                    useHttps: false,
                    hosts: ["127.0.0.1:8001"],
                    addrs: ["127.0.0.1:8001"],
                    data: `join-token-${index}`,
                })),
            };
        },
        (gameId) => games.get(gameId),
        (gameId) => games.delete(gameId),
    );

    const created = service.create("房主");
    assert.match(created.lobby.code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.equal(created.lobby.isHost, true);
    assert.equal(created.lobby.players.length, 1);
    assert.deepEqual(created.lobby.loadout.weapons, Config.duel.weapons);
    assert.equal(created.lobby.catalog.length, 65);
    assert.equal(created.lobby.throwableCatalog.length, 6);
    await assert.rejects(
        () => service.start(created.lobby.code, created.memberToken),
        DuelLobbyError,
    );

    const joined = service.join(created.lobby.code.toLowerCase(), "好友");
    assert.equal(joined.lobby.players.length, 2);
    assert.equal(joined.lobby.isHost, false);
    assert.throws(
        () =>
            service.updateLoadout(
                joined.lobby.code,
                joined.memberToken,
                joined.lobby.loadout,
            ),
        DuelLobbyError,
    );
    assert.throws(() => service.join(created.lobby.code, "第三人"), DuelLobbyError);

    const customLoadout: DuelLobbyLoadout = {
        weapons: ["ak47", "mosin"],
        adrenalineEnabled: true,
        boost: 55,
        aiEnabled: false,
        aiDifficulty: "normal",
        helmetLevel: 3,
        chestLevel: 1,
        throwables: {
            frag: 2,
            mirv: 0,
            smoke: 1,
            strobe: 0,
            snowball: 0,
            potato: 3,
        },
    };
    const updated = service.updateLoadout(
        created.lobby.code,
        created.memberToken,
        customLoadout,
    );
    assert.deepEqual(updated.lobby.loadout, customLoadout);

    const started = await service.start(created.lobby.code, created.memberToken);
    assert.equal(started.lobby.status, "playing");
    assert.equal(started.lobby.matchData?.data, "join-token-0");
    assert.deepEqual(createdLoadout, customLoadout);
    const guestPlaying = service.status(created.lobby.code, joined.memberToken);
    assert.equal(guestPlaying.lobby.matchData?.data, "join-token-1");
    assert.equal(guestPlaying.lobby.matchId, started.lobby.matchId);

    const game = games.get(started.lobby.matchId!);
    assert(game);
    game.stopped = true;
    const returned = service.status(created.lobby.code, created.memberToken);
    assert.equal(returned.lobby.status, "waiting");
    assert.equal(returned.lobby.players.length, 2);
    assert.equal(returned.lobby.matchData, null);
    assert.equal(returned.lobby.awaitingReturns, true);
    assert.equal(returned.lobby.returnedCount, 1);
    assert.equal(returned.lobby.canStart, false);
    assert.throws(
        () => service.updateLoadout(created.lobby.code, created.memberToken, customLoadout),
        DuelLobbyError,
    );
    const guestReturned = service.status(created.lobby.code, joined.memberToken);
    assert.equal(guestReturned.lobby.awaitingReturns, false);
    assert.equal(guestReturned.lobby.returnedCount, 2);
    assert.equal(service.status(created.lobby.code, created.memberToken).lobby.canStart, true);

    assert.deepEqual(service.leave(created.lobby.code, joined.memberToken), {
        closed: false,
    });
    assert.equal(service.status(created.lobby.code, created.memberToken).lobby.players.length, 1);
    assert.deepEqual(service.leave(created.lobby.code, created.memberToken), {
        closed: true,
    });
    assert.throws(
        () => service.status(created.lobby.code, created.memberToken),
        DuelLobbyError,
    );

    const aiLobby = service.create("单人房主");
    const aiLoadout: DuelLobbyLoadout = {
        ...aiLobby.lobby.loadout,
        adrenalineEnabled: false,
        boost: 80,
        aiEnabled: true,
        aiDifficulty: "pro",
    };
    const aiUpdated = service.updateLoadout(
        aiLobby.lobby.code,
        aiLobby.memberToken,
        aiLoadout,
    );
    assert.equal(aiUpdated.lobby.players.length, 2);
    assert.equal(aiUpdated.lobby.players[1].ai, true);
    assert.equal(aiUpdated.lobby.canStart, true);
    assert.throws(() => service.join(aiLobby.lobby.code, "真人二号"), DuelLobbyError);
    const aiStarted = await service.start(aiLobby.lobby.code, aiLobby.memberToken);
    assert.equal(aiStarted.lobby.status, "playing");
    assert.equal(aiStarted.lobby.matchData?.data, "join-token-0");
    assert.equal(createdLoadout?.aiDifficulty, "pro");
    assert.equal(createdLoadout?.adrenalineEnabled, false);

    console.log(
        "Duel lobby smoke test passed: human invite, AI opponent, customization, start and return flow.",
    );
}

void main();
