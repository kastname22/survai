import { spawn, type ChildProcess } from "child_process";
import { randomBytes } from "crypto";
import os from "os";
import path from "path";
import { App, SSLApp, type TemplatedApp, type WebSocket } from "uWebSockets.js";
import { version } from "../../package.json";
import { MapDefs } from "../../shared/defs/mapDefs";
import { TeamMode } from "../../shared/gameConfig";
import { math } from "../../shared/utils/math";
import { formatHostPort } from "../../shared/utils/networkAddress";
import { mountAdminApi } from "./adminServer";
import {
    getBotAutoFillPolicy,
    planFactionBotTeamIds,
    shouldAutoFillRoom,
} from "./botAutoFill";
import { Config } from "./config";
import { planMixedBotDifficulties } from "./botDifficulty";
import type { DuelAiDifficulty } from "./duelLoadout";
import {
    DuelLobbyError,
    DuelLobbyService,
    type DuelLobbyLoadout,
    type DuelLobbyMatchData,
} from "./duelLobby";
import { SingleThreadGameManager } from "./game/gameManager";
import { GameProcessManager } from "./game/gameProcessManager";
import { GIT_VERSION } from "./utils/gitRevision";
import { Logger } from "./utils/logger";
import { getListenHosts, listenOnHosts } from "./utils/listen";
import {
    SystemCpuMonitor,
    adaptiveBotJoinDelay,
    normalizeCpuLimits,
} from "./utils/systemCpu";
import {
    HTTPRateLimit,
    WebSocketRateLimit,
    cors,
    forbidden,
    getIp,
    readPostedJSON,
    returnJson,
} from "./utils/serverHelpers";

export interface FindGameBody {
    region: string;
    zones: string[];
    version: number;
    playerCount: number;
    autoFill: boolean;
    gameModeIdx: number;
}

export type FindGameResponse = {
    res: Array<
        | {
              zone: string;
              gameId: string;
              useHttps: boolean;
              hosts: string[];
              addrs: string[];
              data: string;
          }
        | { err: string }
    >;
};

export interface GameSocketData {
    gameId: string;
    id: string;
    closed: boolean;
    rateLimit: Record<symbol, number>;
    ip: string;
}

interface BotProcessReservation {
    count: number;
    factionTeamCounts: number[];
    /** Stop reserving missing joins after every delayed bot had time to connect. */
    pendingUntil: number;
}

export class GameServer {
    readonly logger = new Logger("GameServer");

    readonly region = Config.regions[Config.thisRegion];
    readonly regionId = Config.thisRegion;

    readonly manager =
        Config.processMode === "single"
            ? new SingleThreadGameManager()
            : new GameProcessManager();

    readonly duelLobbies = new DuelLobbyService(
        (loadout) => this.createPrivateDuelMatch(loadout),
        (gameId) => this.manager.getById(gameId),
        (gameId) => this.manager.stopGame(gameId),
    );

    private readonly botProcesses = new Map<
        string,
        Map<ChildProcess, BotProcessReservation>
    >();
    private readonly autoFilledGames = new Set<string>();
    private readonly nextAutoFillAt = new Map<string, number>();
    private autoFillTickRunning = false;
    private botDifficultyCursor = 0;
    private readonly cpuMonitor = new SystemCpuMonitor();
    private readonly cpuLimits = normalizeCpuLimits(
        Number(process.env.SURVIV_CPU_SOFT_LIMIT ?? 70),
        Number(process.env.SURVIV_CPU_HARD_LIMIT ?? 80),
    );
    private systemCpuPercent = 0;
    private cpuThrottleState = "normal";

    constructor() {}

    init(app: TemplatedApp): void {
        mountAdminApi(
            app,
            this.manager,
            this.regionId,
            this.region.address,
            {
                createSpectatorMatch: (gameId) =>
                    this.createAdminSpectatorMatch(gameId),
                addAiToGame: (gameId, difficulty) =>
                    this.addAiToGame(gameId, difficulty),
                onBotAutoFillConfigChanged: () => {
                    this.autoFilledGames.clear();
                    this.nextAutoFillAt.clear();
                },
            },
        );

        this.mountDuelLobbyApi(app);

        setInterval(() => {
            this.systemCpuPercent = this.cpuMonitor.sample();
            const nextState =
                this.systemCpuPercent >= this.cpuLimits.hardLimit
                    ? "hard"
                    : this.systemCpuPercent >= this.cpuLimits.softLimit
                      ? "soft"
                      : "normal";
            if (nextState !== this.cpuThrottleState) {
                this.cpuThrottleState = nextState;
                this.logger.log(
                    `CPU control: ${nextState}; system ${this.systemCpuPercent.toFixed(1)}% ` +
                        `(soft ${this.cpuLimits.softLimit}%, target ${this.cpuLimits.hardLimit}%)`,
                );
            }
        }, 1000).unref?.();

        setInterval(() => {
            const memoryUsage = process.memoryUsage().rss;
            const perfString =
                `Memory usage: ${Math.round((memoryUsage / 1024 / 1024) * 100) / 100} MB | ` +
                `System CPU: ${this.systemCpuPercent.toFixed(1)}%`;
            this.logger.log(perfString);
        }, 60000);

        // Poll frequently; each room keeps its own next-join timestamp so the
        // dashboard can change AI cadence at runtime without restarting the server.
        setInterval(() => {
            void this.runBotAutoFillTick();
        }, 250);

        const server = this;

        const gameHTTPRateLimit = new HTTPRateLimit(5, 1000);
        const gameWsRateLimit = new WebSocketRateLimit(500, 1000, 10);

        app.ws<GameSocketData>("/play", {
            idleTimeout: 30,
            /**
             * Upgrade the connection to WebSocket.
             */
            upgrade(res, req, context) {
                res.onAborted((): void => {});

                const ip = getIp(res);
                if (
                    gameHTTPRateLimit.isRateLimited(ip) ||
                    gameWsRateLimit.isIpRateLimited(ip)
                ) {
                    res.writeStatus("429 Too Many Requests");
                    res.write("429 Too Many Requests");
                    res.end();
                    return;
                }

                const searchParams = new URLSearchParams(req.getQuery());
                const gameId = searchParams.get("gameId");

                if (!gameId || !server.manager.getById(gameId)) {
                    forbidden(res);
                    return;
                }
                gameWsRateLimit.ipConnected(ip);

                const socketId = randomBytes(20).toString("hex");
                res.upgrade(
                    {
                        gameId,
                        id: socketId,
                        closed: false,
                        rateLimit: {},
                        ip,
                    },
                    req.getHeader("sec-websocket-key"),
                    req.getHeader("sec-websocket-protocol"),
                    req.getHeader("sec-websocket-extensions"),
                    context,
                );
            },

            /**
             * Handle opening of the socket.
             * @param socket The socket being opened.
             */
            open(socket: WebSocket<GameSocketData>) {
                server.manager.onOpen(socket.getUserData().id, socket);
            },

            /**
             * Handle messages coming from the socket.
             * @param socket The socket in question.
             * @param message The message to handle.
             */
            message(socket: WebSocket<GameSocketData>, message) {
                if (gameWsRateLimit.isRateLimited(socket.getUserData().rateLimit)) {
                    socket.close();
                    return;
                }
                server.manager.onMsg(socket.getUserData().id, message);
            },

            /**
             * Handle closing of the socket.
             * @param socket The socket being closed.
             */
            close(socket: WebSocket<GameSocketData>) {
                const data = socket.getUserData();
                data.closed = true;
                server.manager.onClose(data.id);
                gameWsRateLimit.ipDisconnected(data.ip);
            },
        });

        const pingHTTPRateLimit = new HTTPRateLimit(1, 3000);
        const pingWsRateLimit = new WebSocketRateLimit(50, 1000, 10);

        interface pingSocketData {
            rateLimit: Record<symbol, number>;
            ip: string;
        }

        // ping test
        app.ws<pingSocketData>("/ptc", {
            idleTimeout: 10,
            maxPayloadLength: 2,

            upgrade(res, req, context) {
                res.onAborted((): void => {});

                const ip = getIp(res);

                if (
                    pingHTTPRateLimit.isRateLimited(ip) ||
                    pingWsRateLimit.isIpRateLimited(ip)
                ) {
                    res.writeStatus("429 Too Many Requests");
                    res.write("429 Too Many Requests");
                    res.end();
                    return;
                }
                pingWsRateLimit.ipConnected(ip);

                res.upgrade(
                    {
                        rateLimit: {},
                        ip,
                    },
                    req.getHeader("sec-websocket-key"),
                    req.getHeader("sec-websocket-protocol"),
                    req.getHeader("sec-websocket-extensions"),
                    context,
                );
            },

            message(socket: WebSocket<pingSocketData>, message) {
                if (pingWsRateLimit.isRateLimited(socket.getUserData().rateLimit)) {
                    socket.close();
                    return;
                }
                socket.send(message, true, false);
            },
            close(ws) {
                pingWsRateLimit.ipDisconnected(ws.getUserData().ip);
            },
        });
    }

    async findGame(body: FindGameBody): Promise<FindGameResponse> {
        if (body.region !== this.regionId) {
            this.logger.warn("/api/find_game: Invalid region");
            return {
                res: [
                    {
                        err: "Invalid Region",
                    },
                ],
            };
        }

        // sanitize the body
        if (typeof body.gameModeIdx !== "number") {
            body.gameModeIdx = 0;
        }
        if (typeof body.autoFill !== "boolean") {
            body.autoFill = true;
        }

        const mode = Config.modes[body.gameModeIdx];

        if (!mode || !mode.enabled) {
            return {
                res: [
                    {
                        err: "Invalid game mode index",
                    },
                ],
            };
        }

        if (typeof body.playerCount !== "number") {
            body.playerCount = 1;
        } else {
            body.playerCount = math.clamp(body.playerCount ?? 1, 1, mode.teamMode);
        }

        const data = await this.manager.findGame(body);

        let response: FindGameResponse["res"][0] = {
            zone: "",
            data: data.data,
            gameId: data.gameId,
            useHttps: this.region.https,
            hosts: [this.region.address],
            addrs: [this.region.address],
        };

        return { res: [response] };
    }

    private async createPrivateDuelMatch(loadout: DuelLobbyLoadout) {
        const joins = await this.manager.createGameWithJoinTokens(
            {
                mapName: "duel",
                teamMode: TeamMode.Solo,
                privateGame: true,
                duelWeapons: [...loadout.weapons],
                duelAdrenalineEnabled: loadout.adrenalineEnabled,
                duelBoost: loadout.adrenalineEnabled ? loadout.boost : 0,
                duelHelmetLevel: loadout.helmetLevel,
                duelChestLevel: loadout.chestLevel,
                duelThrowables: { ...loadout.throwables },
            },
            2,
            5 * 60 * 1000,
        );

        if (loadout.aiEnabled) {
            this.spawnGameBot({
                gameId: joins[0].gameId,
                token: joins[1].data,
                difficulty: loadout.aiDifficulty,
                mapName: "duel",
                teamMode: TeamMode.Solo,
                gameModeIdx: Config.modes.findIndex((mode) => mode.mapName === "duel"),
                adrenalineEnabled: loadout.adrenalineEnabled,
            });
        }

        const humanJoins = loadout.aiEnabled ? joins.slice(0, 1) : joins;
        return {
            gameId: joins[0].gameId,
            matches: humanJoins.map((join): DuelLobbyMatchData =>
                this.toMatchData(join.gameId, join.data),
            ),
        };
    }

    private toMatchData(gameId: string, data: string): DuelLobbyMatchData {
        return {
            zone: "",
            data,
            gameId,
            useHttps: this.region.https,
            hosts: [this.region.address],
            addrs: [this.region.address],
        };
    }

    private async createAdminSpectatorMatch(gameId: string): Promise<DuelLobbyMatchData> {
        const game = this.manager.getById(gameId);
        if (!game || game.stopped) throw new Error("房间不存在或已经结束");
        if (game.aliveCount <= 0) throw new Error("房间内还没有可观战的玩家");
        const join = await this.manager.createJoinToken(gameId, 60_000, true);
        return this.toMatchData(join.gameId, join.data);
    }

    private async addAiToGame(
        gameId: string,
        difficulty: DuelAiDifficulty,
    ): Promise<{
        gameId: string;
        difficulty: DuelAiDifficulty;
        mapName: string;
        teamMode: TeamMode;
    }> {
        const game = this.manager.getById(gameId);
        if (!game || game.stopped) throw new Error("房间不存在或已经结束");

        const mapDef = MapDefs[game.mapName as keyof typeof MapDefs];
        if (!mapDef) throw new Error("房间地图定义不存在");
        const maxPlayers = Number(mapDef.gameMode.maxPlayers ?? 80);
        if (!game.canJoin || game.aliveCount >= maxPlayers) {
            throw new Error("这个房间已经满员或不再允许加入");
        }
        if (game.mapName === "duel" && (this.botProcesses.get(gameId)?.size ?? 0) > 0) {
            throw new Error("这个1v1房间已经有 AI 对手");
        }

        const factionMode = Boolean(mapDef.gameMode.factionMode);
        let botTeamIds: number[] = [];
        if (factionMode) {
            const policy = getBotAutoFillPolicy(game.mapName, game.teamMode);
            const factionCount = Math.max(2, game.serverBotTeamCounts.length);
            const reservationState = this.getBotReservationState(
                game.id,
                game.serverBotTeamCounts,
                factionCount,
            );
            botTeamIds = planFactionBotTeamIds({
                connectedBotTeamCounts: game.serverBotTeamCounts,
                pendingBotTeamCounts: reservationState.pendingBotTeamCounts,
                connectedPlayerCount: game.connectedCount,
                reservedHumanCount: game.reservedHumanCount,
                maxPlayers,
                spawnPerSecond: 1,
                botCapPerTeam: policy?.factionBotCapPerTeam ?? 20,
                factionCount,
            });
            if (botTeamIds.length === 0) {
                throw new Error("50v50 两个阵营的 AI 均已达到上限，或房间没有可用位置");
            }
        }

        const gameModeIdx = Config.modes.findIndex(
            (mode) => mode.mapName === game.mapName && mode.teamMode === game.teamMode,
        );
        if (gameModeIdx < 0) throw new Error("找不到该房间对应的模式配置");

        const join = await this.manager.createJoinToken(
            gameId,
            60_000,
            false,
            1,
            game.teamMode !== TeamMode.Solo,
            true,
            botTeamIds,
        );
        this.spawnGameBot({
            gameId: join.gameId,
            token: join.data,
            difficulty,
            mapName: game.mapName,
            teamMode: game.teamMode,
            gameModeIdx,
            adrenalineEnabled: game.duelAdrenalineEnabled !== false,
            botTeamIds,
        });
        return {
            gameId: join.gameId,
            difficulty,
            mapName: game.mapName,
            teamMode: game.teamMode,
        };
    }

    private getBotReservationState(
        gameId: string,
        connectedBotTeamCounts: readonly number[],
        factionCount: number,
    ): {
        launchedBotSlots: number;
        pendingBotTeamCounts: number[];
    } {
        const runningBotProcesses = this.botProcesses.get(gameId);
        const launchedBotTeamCounts = Array.from(
            { length: factionCount },
            () => 0,
        );
        let launchedBotSlots = 0;

        const timestamp = Date.now();
        for (const reservation of runningBotProcesses?.values() ?? []) {
            if (timestamp > reservation.pendingUntil) continue;
            launchedBotSlots += reservation.count;
            for (let index = 0; index < factionCount; index++) {
                launchedBotTeamCounts[index] +=
                    reservation.factionTeamCounts[index] ?? 0;
            }
        }

        return {
            launchedBotSlots,
            pendingBotTeamCounts: Array.from(
                { length: factionCount },
                (_, index) =>
                    Math.max(
                        0,
                        launchedBotTeamCounts[index] -
                            (connectedBotTeamCounts[index] ?? 0),
                    ),
            ),
        };
    }

    private nextMixedBotDifficulties(count: number): DuelAiDifficulty[] {
        const planned = planMixedBotDifficulties(count, this.botDifficultyCursor);
        this.botDifficultyCursor = planned.nextCursor;
        return planned.difficulties;
    }

    private async runBotAutoFillTick(): Promise<void> {
        if (this.autoFillTickRunning) return;
        this.autoFillTickRunning = true;

        try {
            const games = this.manager.listGames();
            const activeGameIds = new Set(games.map((game) => game.id));
            for (const gameId of this.autoFilledGames) {
                if (!activeGameIds.has(gameId)) this.autoFilledGames.delete(gameId);
            }
            for (const gameId of this.nextAutoFillAt.keys()) {
                if (!activeGameIds.has(gameId)) this.nextAutoFillAt.delete(gameId);
            }

            for (const game of games) {
                if (
                    !shouldAutoFillRoom({
                        stopped: game.stopped,
                        privateGame: game.privateGame,
                        alreadyCompleted: this.autoFilledGames.has(game.id),
                    })
                ) {
                    continue;
                }

                const policy = getBotAutoFillPolicy(game.mapName, game.teamMode);
                if (!policy) continue;
                const adaptiveJoin = adaptiveBotJoinDelay(
                    policy.joinIntervalMs ?? 2000,
                    this.systemCpuPercent,
                    this.cpuLimits.softLimit,
                    this.cpuLimits.hardLimit,
                );

                const completed = policy.factionMode
                    ? Array.from(
                          { length: 2 },
                          (_, index) => game.serverBotTeamCounts[index] ?? 0,
                      ).every(
                          (count) => count >= (policy.factionBotCapPerTeam ?? 0),
                      )
                    : game.connectedCount >= (policy.targetPlayerCount ?? 0) ||
                      game.serverBotCount >= (policy.maxBotCount ?? 0);
                if (completed) {
                    if (!this.autoFilledGames.has(game.id)) {
                        this.autoFilledGames.add(game.id);
                        this.logger.log(
                            policy.factionMode
                                ? `Auto-fill completed for ${game.mapName}/${game.teamMode}: AI ${game.serverBotTeamCounts.join("+")}`
                                : `Auto-fill completed for ${game.mapName}/${game.teamMode}: players ${game.connectedCount}/${policy.targetPlayerCount}, AI ${game.serverBotCount}/${policy.maxBotCount}`,
                        );
                    }
                    continue;
                }
                this.autoFilledGames.delete(game.id);
                if (!game.canJoin) continue;
                if (Date.now() < (this.nextAutoFillAt.get(game.id) ?? 0)) continue;
                if (adaptiveJoin.pause) {
                    this.nextAutoFillAt.set(game.id, Date.now() + adaptiveJoin.delayMs);
                    continue;
                }

                const factionCount = Math.max(
                    2,
                    game.serverBotTeamCounts.length,
                );
                const reservationState = this.getBotReservationState(
                    game.id,
                    game.serverBotTeamCounts,
                    factionCount,
                );
                const launchedBotSlots = reservationState.launchedBotSlots;
                const pendingBots = Math.max(
                    0,
                    launchedBotSlots - game.serverBotCount,
                );
                let botTeamIds: number[] = [];
                let spawnCount = 0;

                if (policy.factionMode) {
                    // Reserve several future faction bots in one worker process,
                    // but let that worker connect them at the configured one-per-
                    // two-second pace. Waiting for the current reservation to drain
                    // prevents overlapping batches and keeps connection bursts flat.
                    if (pendingBots > 0) continue;
                    const processBatchSize = Math.max(
                        1,
                        policy.processBatchSize ?? policy.spawnPerSecond,
                    );
                    botTeamIds = planFactionBotTeamIds({
                        connectedBotTeamCounts: game.serverBotTeamCounts,
                        pendingBotTeamCounts:
                            reservationState.pendingBotTeamCounts,
                        connectedPlayerCount: game.connectedCount,
                        reservedHumanCount: game.reservedHumanCount,
                        maxPlayers: policy.maxPlayers,
                        spawnPerSecond: processBatchSize,
                        botCapPerTeam: policy.factionBotCapPerTeam ?? 20,
                        factionCount,
                    });
                    spawnCount = botTeamIds.length;
                } else {
                    // Reserve a delayed group in one worker process. This keeps the
                    // configured one-at-a-time join cadence while avoiding one
                    // ts-node process per AI, which was the largest CPU spike during
                    // room creation.
                    if (pendingBots > 0) continue;
                    const effectiveCount =
                        game.connectedCount + game.reservedHumanCount + pendingBots;
                    const effectiveBotCount = game.serverBotCount + pendingBots;
                    const processBatchSize = Math.max(
                        1,
                        policy.processBatchSize ?? policy.spawnPerSecond,
                    );
                    spawnCount = Math.min(
                        processBatchSize,
                        Math.max(
                            0,
                            (policy.targetPlayerCount ?? 0) - effectiveCount,
                        ),
                        Math.max(0, (policy.maxBotCount ?? 0) - effectiveBotCount),
                    );
                }

                if (spawnCount <= 0) continue;

                const currentGame = this.manager.getById(game.id);
                if (!currentGame || currentGame.stopped || !currentGame.canJoin) continue;

                try {
                    const joinDelayMs = adaptiveJoin.delayMs;
                    const tokenLifetimeMs = Math.max(
                        60_000,
                        Math.max(0, spawnCount - 1) * joinDelayMs + 30_000,
                    );
                    const join = await this.manager.createJoinToken(
                        game.id,
                        tokenLifetimeMs,
                        false,
                        spawnCount,
                        game.teamMode !== TeamMode.Solo,
                        true,
                        botTeamIds,
                    );
                    const gameModeIdx = Config.modes.findIndex(
                        (mode) =>
                            mode.mapName === game.mapName &&
                            mode.teamMode === game.teamMode,
                    );
                    if (gameModeIdx < 0) continue;

                    this.spawnGameBot({
                        gameId: join.gameId,
                        token: join.data,
                        difficulty: "normal",
                        difficulties: this.nextMixedBotDifficulties(spawnCount),
                        mapName: game.mapName,
                        teamMode: game.teamMode,
                        gameModeIdx,
                        adrenalineEnabled: game.duelAdrenalineEnabled !== false,
                        botCount: spawnCount,
                        botTeamIds,
                        joinDelayMs,
                    });
                    this.nextAutoFillAt.set(
                        game.id,
                        Date.now() + adaptiveJoin.delayMs,
                    );
                } catch (error) {
                    this.logger.warn(
                        `Auto-fill failed for ${game.mapName}/${game.teamMode}: ${
                            error instanceof Error ? error.message : String(error)
                        }`,
                    );
                }
            }
        } finally {
            this.autoFillTickRunning = false;
        }
    }

    private spawnGameBot(options: {
        gameId: string;
        token: string;
        difficulty: DuelAiDifficulty;
        difficulties?: readonly DuelAiDifficulty[];
        mapName: string;
        teamMode: TeamMode;
        gameModeIdx: number;
        adrenalineEnabled: boolean;
        botCount?: number;
        botTeamIds?: readonly number[];
        joinDelayMs?: number;
    }): void {
        const {
            gameId,
            token,
            difficulty,
            difficulties,
            mapName,
            teamMode,
            gameModeIdx,
            adrenalineEnabled,
            botCount = 1,
            botTeamIds = [],
            joinDelayMs = 120,
        } = options;
        const production = process.env.NODE_ENV === "production";
        const script = path.join(__dirname, production ? "smartBot.js" : "smartBot.ts");
        const args = production
            ? ["--enable-source-maps", script]
            : ["-r", "ts-node/register/transpile-only", script];
        const localAddress = formatHostPort("127.0.0.1", Config.gameServer.port);
        const matchData: DuelLobbyMatchData = {
            zone: "",
            gameId,
            data: token,
            useHttps: false,
            hosts: [localAddress],
            addrs: [localAddress],
        };
        const isDuel = mapName === "duel";
        const isFaction = Boolean(
            MapDefs[mapName as keyof typeof MapDefs]?.gameMode.factionMode,
        );
        const resolvedDifficulties = Array.from(
            { length: botCount },
            (_, index) => difficulties?.[index] ?? difficulty,
        );
        const child = spawn(process.execPath, args, {
            cwd: process.cwd(),
            env: {
                ...process.env,
                BOT_DIRECT_MATCH_JSON: JSON.stringify(matchData),
                BOT_COUNT: String(botCount),
                BOT_JOIN_DELAY: String(Math.max(0, Math.round(joinDelayMs))),
                BOT_FORCED_TEAM_IDS: JSON.stringify(botTeamIds),
                BOT_TEAM_SIZE: String(teamMode),
                BOT_GAME_MODE: String(gameModeIdx),
                BOT_DIFFICULTY: difficulty,
                BOT_DIFFICULTIES: JSON.stringify(resolvedDifficulties),
                BOT_NAME: isDuel ? `AI-${difficulty}` : "",
                BOT_DUEL_MODE: isDuel ? "force" : "off",
                BOT_DUEL_ADRENALINE_POLICY: isDuel
                    ? adrenalineEnabled
                        ? "inherit"
                        : "prohibited"
                    : "build",
                BOT_DUEL_THROWABLES: "1",
                BOT_FACTION_FORCE: isFaction ? "1" : "0",
                BOT_MAP_AI: "1",
                BOT_DEBUG: "0",
                BOT_CPU_SOFT_LIMIT: String(this.cpuLimits.softLimit),
                BOT_CPU_HARD_LIMIT: String(this.cpuLimits.hardLimit),
                TS_NODE_TRANSPILE_ONLY: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
        });

        try {
            if (child.pid) {
                os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
            }
        } catch {
            // Priority changes are best-effort and may be denied by the host.
        }

        let processes = this.botProcesses.get(gameId);
        if (!processes) {
            processes = new Map();
            this.botProcesses.set(gameId, processes);
        }
        const factionCount = Math.max(2, ...botTeamIds, 0);
        const factionTeamCounts = Array.from({ length: factionCount }, () => 0);
        for (const teamId of botTeamIds) {
            if (teamId >= 1 && teamId <= factionTeamCounts.length) {
                factionTeamCounts[teamId - 1] += 1;
            }
        }
        processes.set(child, {
            count: botCount,
            factionTeamCounts,
            pendingUntil:
                Date.now() +
                Math.max(8000, Math.max(0, botCount - 1) * joinDelayMs + 8000),
        });

        const prefix = isDuel ? "duel-ai" : "mode-ai";
        const logLines = (chunk: Buffer, error = false) => {
            for (const line of chunk.toString().split(/\r?\n/)) {
                if (!line.trim()) continue;
                const text = `[${prefix} ${gameId.slice(0, 8)} ${mapName}] ${line}`;
                if (error) this.logger.warn(text);
                else this.logger.log(text);
            }
        };
        child.stdout?.on("data", (chunk: Buffer) => logLines(chunk));
        child.stderr?.on("data", (chunk: Buffer) => logLines(chunk, true));
        child.on("error", (error) => {
            this.logger.warn(`Failed to start ${mapName} AI: ${error.message}`);
        });
        child.on("exit", () => {
            const set = this.botProcesses.get(gameId);
            set?.delete(child);
            if (set?.size === 0) this.botProcesses.delete(gameId);
        });
    }

    private mountDuelLobbyApi(app: TemplatedApp): void {
        app.options("/api/duel-lobby", (res) => {
            cors(res);
            res.end();
        });

        const rateLimit = new HTTPRateLimit(20, 1000);
        app.post("/api/duel-lobby", (res) => {
            res.onAborted(() => {
                res.aborted = true;
            });
            cors(res);
            if (rateLimit.isRateLimited(getIp(res))) {
                returnJson(res, { err: "操作太频繁，请稍后再试" });
                return;
            }
            readPostedJSON<Record<string, unknown>>(
                res,
                async (body) => {
                    try {
                        let result: Record<string, unknown>;
                        switch (body.action) {
                            case "create":
                                result = this.duelLobbies.create(body.name);
                                break;
                            case "join":
                                result = this.duelLobbies.join(body.code, body.name);
                                break;
                            case "status":
                                result = this.duelLobbies.status(
                                    body.code,
                                    body.memberToken,
                                );
                                break;
                            case "update":
                                result = this.duelLobbies.updateLoadout(
                                    body.code,
                                    body.memberToken,
                                    body.loadout,
                                );
                                break;
                            case "start":
                                result = await this.duelLobbies.start(
                                    body.code,
                                    body.memberToken,
                                );
                                break;
                            case "leave":
                                result = this.duelLobbies.leave(
                                    body.code,
                                    body.memberToken,
                                );
                                break;
                            default:
                                throw new DuelLobbyError("不支持的大厅操作");
                        }
                        if (!res.aborted) returnJson(res, result);
                    } catch (error) {
                        if (res.aborted) return;
                        returnJson(res, {
                            err:
                                error instanceof DuelLobbyError
                                    ? error.message
                                    : "1v1大厅暂时不可用",
                        });
                    }
                },
                () => {},
            );
        });
    }

    async fetchApiServer(route: string, body: object) {
        const url = `${Config.gameServer.apiServerUrl}/${route}`;
        fetch(url, {
            body: JSON.stringify({
                ...body,
                apiKey: Config.apiKey,
            }),
            method: "post",
            headers: {
                "Content-type": "application/json",
            },
            signal: AbortSignal.timeout(5000),
        }).catch((error) => {
            this.logger.warn(`Failed to fetch "${url}" error:`, error);
        });
    }

    sendData() {
        this.fetchApiServer("api/update_region", {
            data: {
                playerCount: this.manager.getPlayerCount(),
            },
            regionId: Config.thisRegion,
        });
    }
}

if (process.argv.includes("--game-server")) {
    const server = new GameServer();

    const app = Config.gameServer.ssl
        ? SSLApp({
              key_file_name: Config.gameServer.ssl.keyFile,
              cert_file_name: Config.gameServer.ssl.certFile,
          })
        : App();

    app.options("/api/find_game", (res) => {
        cors(res);
        res.end();
    });
    app.post("/api/find_game", async (res) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        cors(res);

        readPostedJSON(
            res,
            async (body: FindGameBody & { apiKey: string }) => {
                try {
                    if (res.aborted) return;
                    if (body.apiKey !== Config.apiKey) {
                        forbidden(res);
                        return;
                    }
                    returnJson(res, await server.findGame(body));
                } catch (error) {
                    server.logger.warn("API find_game error: ", error);
                }
            },
            () => {
                server.logger.warn("/api/find_game: Error retrieving body");
            },
        );
    });

    server.init(app);
    setInterval(() => {
        server.sendData();
    }, 10 * 3000);

    let announced = false;
    listenOnHosts(
        app,
        getListenHosts(
            Config.gameServer.host,
            Config.network.ipv6,
            Config.network.ipv6Host,
        ),
        Config.gameServer.port,
        (host) => {
            if (!announced) {
                announced = true;
                server.logger.log(
                    `Survev Game Server v${version} - GIT ${GIT_VERSION}`,
                );
                server.logger.log("Press Ctrl+C to exit.");
            }
            server.logger.log(
                `Listening on ${formatHostPort(host, Config.gameServer.port)}`,
            );
        },
        () => server.logger.warn(`Unable to listen on port ${Config.gameServer.port}`),
    );
}
