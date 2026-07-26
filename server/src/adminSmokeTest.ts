import assert from "assert";
import type { TeamMode } from "../../shared/gameConfig";
import {
    AdminInputError,
    AdminNotFoundError,
    AdminService,
    type AdminGameManager,
} from "./adminServer";
import type { GameData, ServerGameConfig } from "./game/gameManager";

const gameId = "a".repeat(40);
const games: GameData[] = [];
let lastCreatedConfig: ServerGameConfig | undefined;

const manager: AdminGameManager = {
    getPlayerCount: () => games.reduce((sum, game) => sum + game.aliveCount, 0),
    listGames: () => games,
    async createGame(config: ServerGameConfig) {
        lastCreatedConfig = config;
        const game: GameData = {
            id: gameId,
            mapName: config.mapName,
            teamMode: config.teamMode as TeamMode,
            aliveCount: 0,
            connectedCount: 0,
            humanPlayerCount: 0,
            aiPlayerCount: 0,
            spectatorCount: 0,
            serverBotCount: 0,
            serverBotTeamCounts: [],
            reservedHumanCount: 0,
            canJoin: true,
            startedTime: 0,
            stopped: false,
            privateGame: Boolean(config.privateGame),
        };
        games.push(game);
        return game;
    },
    stopGame(id: string) {
        const index = games.findIndex((game) => game.id === id);
        if (index === -1) return false;
        games.splice(index, 1);
        return true;
    },
};

async function run(): Promise<void> {
    let persistCount = 0;
    let persistDuelCount = 0;
    let persistAnnouncementCount = 0;
    let persistBotAutoFillCount = 0;
    let botConfigChangedCount = 0;
    const service = new AdminService(
        manager,
        "local",
        "127.0.0.1:8001",
        () => {
            persistCount++;
        },
        () => {
            persistDuelCount++;
        },
        () => {
            persistAnnouncementCount++;
        },
        {
            async createSpectatorMatch() {
                throw new Error("unused");
            },
            async addAiToGame() {
                throw new Error("unused");
            },
            onBotAutoFillConfigChanged() {
                botConfigChangedCount++;
            },
        },
        () => {
            persistBotAutoFillCount++;
        },
    );
    const initial = service.getStatus();
    assert.equal(initial.summary.gameCount, 0);
    assert.equal(initial.summary.humanPlayerCount, 0);
    assert.equal(initial.summary.aiPlayerCount, 0);
    assert.equal(initial.summary.spectatorCount, 0);
    assert.ok(initial.announcement.heading.length > 0);
    assert.equal(initial.botAutoFill.defaultJoinIntervalMs, 2000);
    assert.equal(initial.botAutoFill.ordinaryBotLimit, 20);
    assert.equal(initial.botAutoFill.modes.length, initial.modes.length);
    const configuredBotModes = initial.botAutoFill.modes.map((mode) => ({
        modeIndex: mode.modeIndex,
        joinIntervalMs: mode.modeIndex === 0 ? 1500 : mode.joinIntervalMs,
        ...(mode.factionMode ? { botLimit: 30 } : {}),
        ...(mode.factionMode
            ? {}
            : { targetPlayerCount: Math.min(mode.maxPlayers, mode.targetPlayerCount ?? 1) }),
    }));
    const botConfigResult = service.setBotAutoFillConfig(1500, 12, configuredBotModes);
    assert.equal(botConfigResult.botAutoFill.defaultJoinIntervalMs, 1500);
    assert.equal(botConfigResult.botAutoFill.ordinaryBotLimit, 12);
    assert.equal(botConfigResult.botAutoFill.modes[0].joinIntervalMs, 1500);
    assert.equal(
        botConfigResult.botAutoFill.modes.find((mode) => mode.factionMode)?.botLimit,
        30,
    );
    assert.equal(persistBotAutoFillCount, 1);
    assert.equal(botConfigChangedCount, 1);
    assert.throws(
        () => service.setBotAutoFillConfig(100, 12, configuredBotModes),
        AdminInputError,
    );
    const previousAnnouncement = { ...initial.announcement };
    const announcement = service.setAnnouncement(
        "服务器公告",
        "2026-07-23",
        "欢迎参加1v1",
        "可以使用邀请码邀请好友。\n\n祝游戏愉快！",
    );
    assert.equal(announcement.announcement.title, "欢迎参加1v1");
    assert.equal(announcement.announcement.body.includes("邀请码"), true);
    assert.equal(persistAnnouncementCount, 1);
    assert.throws(
        () => service.setAnnouncement("服务器公告", "", "", "正文"),
        AdminInputError,
    );
    assert.equal(initial.duel.weapons.length, 2);
    assert.equal(initial.duel.throwableCatalog.length, 6);
    assert.equal(initial.duel.boost >= 0 && initial.duel.boost <= 100, true);
    assert.equal(initial.duel.helmetLevel >= 0 && initial.duel.helmetLevel <= 3, true);
    assert.equal(initial.duel.chestLevel >= 0 && initial.duel.chestLevel <= 3, true);
    assert.equal(initial.duel.catalog.length, 65);
    assert.equal(new Set(initial.duel.catalog.map((weapon) => weapon.category)).size, 8);
    const tierOrder = new Map<string | null, number>([
        ["S+", 0],
        ["S", 1],
        ["A", 2],
        ["B", 3],
        ["C", 4],
        ["D", 5],
        [null, 6],
    ]);
    for (let index = 1; index < initial.duel.catalog.length; index++) {
        const previous = initial.duel.catalog[index - 1];
        const current = initial.duel.catalog[index];
        if (previous.category === current.category) {
            assert.ok(tierOrder.get(previous.tier)! <= tierOrder.get(current.tier)!);
        }
    }
    assert.equal(
        initial.duel.catalog.every(
            (weapon) => weapon.image.startsWith("/img/loot/") && weapon.image.endsWith(".svg"),
        ),
        true,
    );
    const catalogById = new Map(initial.duel.catalog.map((weapon) => [weapon.id, weapon]));
    assert.equal(catalogById.get("awc")?.tier, "S+");
    assert.equal(catalogById.get("m1014")?.name, "Super 90");
    assert.equal(catalogById.get("m1014")?.tier, "S+");
    assert.equal(catalogById.get("scarssr")?.name, "Mk 20 SSR");
    assert.equal(catalogById.get("scarssr")?.tier, "S");
    assert.equal(catalogById.get("vector")?.tier, "A");
    assert.equal(catalogById.get("vector45")?.tier, "A");
    assert.equal(catalogById.get("glock_dual")?.tier, "C");
    assert.equal(catalogById.get("m9_dual")?.tier, "D");
    assert.deepEqual(
        initial.duel.catalog.filter((weapon) => !weapon.tier).map((weapon) => weapon.id).sort(),
        ["bugle", "flare_gun", "flare_gun_dual"],
    );
    assert.equal(
        initial.duel.catalog.find((weapon) => weapon.id === "flare_gun")?.note,
        "1v1中不会召唤空投",
    );
    assert.equal(
        initial.duel.catalog.find((weapon) => weapon.id === "flare_gun_dual")?.note,
        "1v1中不会召唤空投",
    );
    assert.ok(initial.modes.some((mode) => mode.mapName === "duel"));
    assert.equal(
        initial.modes.find((mode) => mode.mapName === "duel")?.displayName,
        "1v1",
    );
    assert.deepEqual(
        initial.modes
            .filter((mode) => mode.mapName === "main")
            .map((mode) => mode.displayName),
        ["Normal 单人", "Normal 双人", "Normal 四人"],
    );
    const potatoModes = initial.modes.filter((mode) => mode.mapName === "potato");
    assert.deepEqual(
        potatoModes.map((mode) => mode.teamMode),
        [1, 2, 4],
    );
    assert.equal(initial.modes.length, 47);
    assert.deepEqual(
        new Set(initial.modes.map((mode) => mode.mapName)),
        new Set([
            "main",
            "main_spring",
            "main_summer",
            "desert",
            "faction",
            "halloween",
            "potato",
            "potato_spring",
            "snow",
            "woods",
            "woods_snow",
            "woods_spring",
            "woods_summer",
            "savannah",
            "cobalt",
            "turkey",
            "duel",
        ]),
    );
    const faction = initial.modes.find((mode) => mode.mapName === "faction");
    assert.equal(faction?.displayName, "50v50");
    assert.equal(faction?.teamName, "两大阵营");
    assert.equal(faction?.teamMode, 4);
    const potato = potatoModes[0];
    const potatoWasEnabled = potato.enabled;

    const enabledPotato = service.setModeEnabled(potato.index, !potatoWasEnabled);
    assert.equal(enabledPotato.mode.enabled, !potatoWasEnabled);
    assert.equal(service.getStatus().modes[potato.index].enabled, !potatoWasEnabled);
    assert.equal(persistCount, 1);
    service.setModeEnabled(potato.index, potatoWasEnabled);
    assert.equal(persistCount, 2);
    assert.throws(() => service.setModeEnabled("4", true), AdminInputError);
    assert.throws(() => service.setModeEnabled(potato.index, "yes"), AdminInputError);

    const previousDuelConfig = {
        weapons: [...initial.duel.weapons] as [string, string],
        adrenalineEnabled: initial.duel.adrenalineEnabled,
        boost: initial.duel.boost,
        helmetLevel: initial.duel.helmetLevel,
        chestLevel: initial.duel.chestLevel,
        throwables: { ...initial.duel.throwables },
        aiEnabled: initial.duel.aiEnabled,
        aiDifficulty: initial.duel.aiDifficulty,
    };
    const configuredThrowables = {
        frag: 4,
        mirv: 1,
        smoke: 2,
        strobe: 0,
        snowball: 6,
        potato: 3,
    };
    const configuredDuel = service.setDuelConfig(
        ["ak47", "mosin"],
        true,
        75,
        3,
        1,
        configuredThrowables,
        true,
        "hard",
    );
    assert.deepEqual(configuredDuel.duel.weapons, ["ak47", "mosin"]);
    assert.equal(configuredDuel.duel.boost, 75);
    assert.equal(configuredDuel.duel.helmetLevel, 3);
    assert.equal(configuredDuel.duel.chestLevel, 1);
    assert.deepEqual(configuredDuel.duel.throwables, configuredThrowables);
    assert.equal(persistDuelCount, 1);
    assert.throws(
        () => service.setDuelConfig(["fists", "mosin"], true, 75, 3, 1, configuredThrowables, false, "normal"),
        AdminInputError,
    );
    assert.throws(
        () => service.setDuelConfig(["ak47", "mosin"], true, 101, 3, 1, configuredThrowables, false, "normal"),
        AdminInputError,
    );
    assert.throws(
        () => service.setDuelConfig(["ak47", "mosin"], true, 75, 4, 1, configuredThrowables, false, "normal"),
        AdminInputError,
    );
    assert.throws(
        () => service.setDuelConfig(["ak47", "mosin"], true, 75, 3, 4, configuredThrowables, false, "normal"),
        AdminInputError,
    );
    assert.throws(
        () => service.setDuelConfig(["ak47", "mosin"], true, 75, 3, 1, { frag: 100 }, false, "normal"),
        AdminInputError,
    );

    const created = await service.createGame(3);
    assert.equal(created.game.mapName, "duel");
    assert.deepEqual(lastCreatedConfig?.duelWeapons, ["ak47", "mosin"]);
    assert.equal(lastCreatedConfig?.duelBoost, 75);
    assert.equal(lastCreatedConfig?.duelHelmetLevel, 3);
    assert.equal(lastCreatedConfig?.duelChestLevel, 1);
    assert.deepEqual(lastCreatedConfig?.duelThrowables, configuredThrowables);
    games[0].humanPlayerCount = 2;
    games[0].aiPlayerCount = 5;
    games[0].spectatorCount = 1;
    games[0].connectedCount = 7;
    games[0].serverBotCount = 5;
    const populatedStatus = service.getStatus();
    assert.equal(populatedStatus.summary.gameCount, 1);
    assert.equal(populatedStatus.summary.humanPlayerCount, 2);
    assert.equal(populatedStatus.summary.aiPlayerCount, 5);
    assert.equal(populatedStatus.summary.spectatorCount, 1);
    assert.equal(populatedStatus.summary.playerCount, 7);
    assert.equal(populatedStatus.games[0].humanPlayerCount, 2);
    assert.equal(populatedStatus.games[0].aiPlayerCount, 5);
    assert.equal(populatedStatus.games[0].spectatorCount, 1);
    const statusJson = JSON.stringify(populatedStatus);
    assert.ok(statusJson.includes(gameId));
    assert.ok(!statusJson.includes("pluginManager"));

    await assert.rejects(() => service.createGame("3"), AdminInputError);
    assert.deepEqual(service.stopGame(gameId), { stopped: true, gameId });
    assert.throws(() => service.stopGame(gameId), AdminNotFoundError);

    service.setDuelConfig(
        previousDuelConfig.weapons,
        previousDuelConfig.adrenalineEnabled,
        previousDuelConfig.boost,
        previousDuelConfig.helmetLevel,
        previousDuelConfig.chestLevel,
        previousDuelConfig.throwables,
        previousDuelConfig.aiEnabled,
        previousDuelConfig.aiDifficulty,
    );
    assert.equal(persistDuelCount, 2);

    service.setAnnouncement(
        previousAnnouncement.heading,
        previousAnnouncement.date,
        previousAnnouncement.title,
        previousAnnouncement.body,
    );
    assert.equal(persistAnnouncementCount, 2);

    console.log("Admin smoke test passed: password-protected dashboard data, bot auto-fill settings, modes, announcement, duel weapons, rooms and actions.");
}

void run();
