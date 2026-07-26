import type { HttpRequest, HttpResponse, TemplatedApp } from "uWebSockets.js";
import { version } from "../../package.json";
import { MapDefs } from "../../shared/defs/mapDefs";
import {
    Config,
    saveAnnouncementConfig,
    saveBotAutoFillConfig,
    saveDuelConfig,
    saveModeConfig,
} from "./config";
import {
    getDuelThrowableCatalog,
    isDuelAiDifficulty,
    isDuelArmorLevel,
    isDuelBoost,
    isDuelThrowables,
    normalizeDuelThrowables,
    type DuelAiDifficulty,
} from "./duelLoadout";
import { getDuelWeaponCatalog, isDuelWeapon } from "./duelWeapons";
import type { DuelLobbyMatchData } from "./duelLobby";
import type {
    GameData,
    GameManager,
    ServerGameConfig,
} from "./game/gameManager";
import { createServerGameConfig } from "./game/gameManager";
import { AdminAuthError, AdminAuthManager } from "./adminAuth";
import { getBotAutoFillModeKey, getBotAutoFillPolicy } from "./botAutoFill";
import { GIT_VERSION } from "./utils/gitRevision";
import { HTTPRateLimit, cors, getIp, readPostedJSON } from "./utils/serverHelpers";

export interface AdminGameManager {
    getPlayerCount(): number;
    listGames(): GameData[];
    createGame(config: ServerGameConfig): Promise<GameData>;
    stopGame(id: string): boolean;
}

export interface AdminGameActions {
    createSpectatorMatch(gameId: string): Promise<DuelLobbyMatchData>;
    addAiToGame(
        gameId: string,
        difficulty: DuelAiDifficulty,
    ): Promise<{ gameId: string; difficulty: DuelAiDifficulty }>;
    onBotAutoFillConfigChanged?(): void;
}

export class AdminService {
    constructor(
        private readonly manager: AdminGameManager,
        private readonly regionId: string,
        private readonly regionAddress: string,
        private readonly persistModes: () => void = saveModeConfig,
        private readonly persistDuel: () => void = saveDuelConfig,
        private readonly persistAnnouncement: () => void = saveAnnouncementConfig,
        private readonly gameActions?: AdminGameActions,
        private readonly persistBotAutoFill: () => void = saveBotAutoFillConfig,
    ) {}

    getStatus() {
        const games = this.manager
            .listGames()
            .map(toGameSnapshot)
            .sort((a, b) => b.startedTime - a.startedTime);
        const memory = process.memoryUsage();
        const humanPlayerCount = games.reduce((sum, game) => sum + game.humanPlayerCount, 0);
        const aiPlayerCount = games.reduce((sum, game) => sum + game.aiPlayerCount, 0);
        const spectatorCount = games.reduce((sum, game) => sum + game.spectatorCount, 0);

        return {
            server: {
                version,
                gitVersion: GIT_VERSION,
                regionId: this.regionId,
                address: this.regionAddress,
                processMode: Config.processMode,
                uptimeSeconds: process.uptime(),
                memoryRssBytes: memory.rss,
                heapUsedBytes: memory.heapUsed,
                now: new Date().toISOString(),
            },
            summary: {
                playerCount: humanPlayerCount + aiPlayerCount,
                humanPlayerCount,
                aiPlayerCount,
                spectatorCount,
                gameCount: games.length,
                joinableGameCount: games.filter((game) => game.canJoin).length,
            },
            modes: Config.modes.map(toModeSnapshot),
            duel: toDuelSnapshot(),
            announcement: { ...Config.announcement },
            botAutoFill: toBotAutoFillSnapshot(),
            games,
        };
    }

    setModeEnabled(modeIndex: unknown, enabled: unknown) {
        if (!Number.isInteger(modeIndex)) {
            throw new AdminInputError("模式编号无效");
        }
        if (typeof enabled !== "boolean") {
            throw new AdminInputError("模式状态无效");
        }

        const index = modeIndex as number;
        const mode = Config.modes[index];
        if (!mode) {
            throw new AdminInputError("找不到这个模式");
        }

        const previous = mode.enabled;
        mode.enabled = enabled;
        try {
            this.persistModes();
        } catch (error) {
            mode.enabled = previous;
            throw error;
        }

        return { mode: toModeSnapshot(mode, index) };
    }

    setDuelConfig(
        weapons: unknown,
        adrenalineEnabled: unknown,
        boost: unknown,
        helmetLevel: unknown,
        chestLevel: unknown,
        throwables: unknown,
        aiEnabled: unknown,
        aiDifficulty: unknown,
    ) {
        if (
            !Array.isArray(weapons) ||
            weapons.length !== 2 ||
            !weapons.every(isDuelWeapon)
        ) {
            throw new AdminInputError("1v1 武器配置无效");
        }
        if (typeof adrenalineEnabled !== "boolean") {
            throw new AdminInputError("1v1 激素开关配置无效");
        }
        if (!isDuelBoost(boost)) {
            throw new AdminInputError("1v1 初始肾上腺素必须是 0 到 100 的整数");
        }
        if (!isDuelArmorLevel(helmetLevel)) {
            throw new AdminInputError("1v1 头盔等级必须是 0 到 3");
        }
        if (!isDuelArmorLevel(chestLevel)) {
            throw new AdminInputError("1v1 防弹衣等级必须是 0 到 3");
        }
        if (!isDuelThrowables(throwables)) {
            throw new AdminInputError("1v1 投掷物配置无效");
        }
        if (typeof aiEnabled !== "boolean") {
            throw new AdminInputError("1v1 AI 开关配置无效");
        }
        if (!isDuelAiDifficulty(aiDifficulty)) {
            throw new AdminInputError("1v1 AI 难度配置无效");
        }

        const previous = {
            weapons: [...Config.duel.weapons] as [string, string],
            adrenalineEnabled: Config.duel.adrenalineEnabled,
            boost: Config.duel.boost,
            helmetLevel: Config.duel.helmetLevel,
            chestLevel: Config.duel.chestLevel,
            throwables: { ...Config.duel.throwables },
            aiEnabled: Config.duel.aiEnabled,
            aiDifficulty: Config.duel.aiDifficulty,
        };
        Config.duel.weapons = [weapons[0], weapons[1]] as [string, string];
        Config.duel.adrenalineEnabled = adrenalineEnabled;
        Config.duel.boost = boost;
        Config.duel.helmetLevel = helmetLevel;
        Config.duel.chestLevel = chestLevel;
        Config.duel.throwables = normalizeDuelThrowables(throwables);
        Config.duel.aiEnabled = aiEnabled;
        Config.duel.aiDifficulty = aiDifficulty;
        try {
            this.persistDuel();
        } catch (error) {
            Config.duel.weapons = previous.weapons;
            Config.duel.adrenalineEnabled = previous.adrenalineEnabled;
            Config.duel.boost = previous.boost;
            Config.duel.helmetLevel = previous.helmetLevel;
            Config.duel.chestLevel = previous.chestLevel;
            Config.duel.throwables = previous.throwables;
            Config.duel.aiEnabled = previous.aiEnabled;
            Config.duel.aiDifficulty = previous.aiDifficulty;
            throw error;
        }

        return { duel: toDuelSnapshot() };
    }

    setDuelWeapons(weapons: unknown) {
        return this.setDuelConfig(
            weapons,
            Config.duel.adrenalineEnabled,
            Config.duel.boost,
            Config.duel.helmetLevel,
            Config.duel.chestLevel,
            Config.duel.throwables,
            Config.duel.aiEnabled,
            Config.duel.aiDifficulty,
        );
    }

    setAnnouncement(
        heading: unknown,
        date: unknown,
        title: unknown,
        body: unknown,
    ) {
        const next = {
            heading: validateAnnouncementText(heading, "公告栏标题", 60),
            date: validateAnnouncementText(date, "公告日期", 60, true),
            title: validateAnnouncementText(title, "公告标题", 100),
            body: validateAnnouncementText(body, "公告正文", 5000),
            updatedAt: new Date().toISOString(),
        };
        const previous = { ...Config.announcement };
        Config.announcement = next;
        try {
            this.persistAnnouncement();
        } catch (error) {
            Config.announcement = previous;
            throw error;
        }
        return { announcement: { ...Config.announcement } };
    }

    setBotAutoFillConfig(
        defaultJoinIntervalMs: unknown,
        ordinaryBotLimit: unknown,
        modes: unknown,
    ) {
        const defaultInterval = validateInteger(
            defaultJoinIntervalMs,
            "默认AI加入间隔",
            500,
            60000,
        );
        const ordinaryLimit = validateInteger(
            ordinaryBotLimit,
            "单排、双排和四排统一AI上限",
            0,
            Math.max(
                1,
                ...Config.modes.map((mode) =>
                    Number(MapDefs[mode.mapName]?.gameMode.maxPlayers ?? 0),
                ),
            ),
        );
        if (!Array.isArray(modes) || modes.length !== Config.modes.length) {
            throw new AdminInputError("AI补人模式配置不完整");
        }

        const nextOverrides: typeof Config.botAutoFill.modeOverrides = {};
        const seen = new Set<number>();
        for (const entry of modes) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                throw new AdminInputError("AI补人模式配置无效");
            }
            const record = entry as Record<string, unknown>;
            const modeIndex = validateInteger(
                record.modeIndex,
                "模式编号",
                0,
                Config.modes.length - 1,
            );
            if (seen.has(modeIndex)) throw new AdminInputError("AI补人模式配置重复");
            seen.add(modeIndex);
            const mode = Config.modes[modeIndex];
            const policy = getBotAutoFillPolicy(mode.mapName, mode.teamMode);
            if (!policy) throw new AdminInputError("找不到模式地图定义");
            const joinIntervalMs = validateInteger(
                record.joinIntervalMs,
                `${mode.title} AI加入间隔`,
                500,
                60000,
            );
            const override: {
                joinIntervalMs: number;
                botLimit?: number;
                targetPlayerCount?: number;
            } = { joinIntervalMs };
            if (policy.factionMode) {
                const botLimit = validateInteger(
                    record.botLimit,
                    `${mode.title} AI人数上限`,
                    0,
                    policy.maxPlayers,
                );
                if (botLimit % 2 !== 0) {
                    throw new AdminInputError("50v50 AI总上限必须是偶数");
                }
                override.botLimit = botLimit;
            } else {
                override.targetPlayerCount = validateInteger(
                    record.targetPlayerCount,
                    `${mode.title} 房间补齐目标`,
                    1,
                    policy.maxPlayers,
                );
            }
            nextOverrides[getBotAutoFillModeKey(mode.mapName, mode.teamMode)] = override;
        }

        const previous = JSON.parse(JSON.stringify(Config.botAutoFill)) as typeof Config.botAutoFill;
        Config.botAutoFill.defaultJoinIntervalMs = defaultInterval;
        Config.botAutoFill.ordinaryBotLimit = ordinaryLimit;
        Config.botAutoFill.modeOverrides = nextOverrides;
        try {
            this.persistBotAutoFill();
        } catch (error) {
            Config.botAutoFill.defaultJoinIntervalMs = previous.defaultJoinIntervalMs;
            Config.botAutoFill.ordinaryBotLimit = previous.ordinaryBotLimit;
            Config.botAutoFill.modeOverrides = previous.modeOverrides;
            throw error;
        }
        this.gameActions?.onBotAutoFillConfigChanged?.();
        return { botAutoFill: toBotAutoFillSnapshot() };
    }

    async createGame(modeIndex: unknown) {
        if (!Number.isInteger(modeIndex)) {
            throw new AdminInputError("模式编号无效");
        }
        const mode = Config.modes[modeIndex as number];
        if (!mode) {
            throw new AdminInputError("找不到这个模式");
        }
        const game = await this.manager.createGame(createServerGameConfig(mode));
        return { game: toGameSnapshot(game) };
    }

    async createSpectatorMatch(gameId: unknown) {
        const id = this.requireGameId(gameId);
        if (!this.gameActions) throw new AdminInputError("观战功能未启用");
        return { matchData: await this.gameActions.createSpectatorMatch(id) };
    }

    async addAiToGame(gameId: unknown, difficulty: unknown) {
        const id = this.requireGameId(gameId);
        if (!isDuelAiDifficulty(difficulty)) {
            throw new AdminInputError("AI 难度无效");
        }
        if (!this.gameActions) throw new AdminInputError("AI 功能未启用");
        return this.gameActions.addAiToGame(id, difficulty);
    }

    private requireGameId(gameId: unknown): string {
        if (typeof gameId !== "string" || !/^[a-f0-9]{40}$/.test(gameId)) {
            throw new AdminInputError("房间 ID 无效");
        }
        return gameId;
    }

    stopGame(gameId: unknown) {
        const id = this.requireGameId(gameId);
        if (!this.manager.stopGame(id)) {
            throw new AdminNotFoundError("房间不存在或已经结束");
        }
        return { stopped: true, gameId: id };
    }
}

function toBotAutoFillSnapshot() {
    return {
        enabled: Config.botAutoFill.enabled,
        defaultJoinIntervalMs: Config.botAutoFill.defaultJoinIntervalMs,
        ordinaryBotLimit: Config.botAutoFill.ordinaryBotLimit,
        modes: Config.modes.map((mode, index) => {
            const policy = getBotAutoFillPolicy(mode.mapName, mode.teamMode);
            if (!policy) throw new Error(`Missing map definition: ${mode.mapName}`);
            return {
                modeIndex: index,
                mapName: mode.mapName,
                displayName: toModeSnapshot(mode, index).displayName,
                teamMode: mode.teamMode,
                factionMode: policy.factionMode,
                maxPlayers: policy.maxPlayers,
                joinIntervalMs:
                    policy.joinIntervalMs ?? Config.botAutoFill.defaultJoinIntervalMs,
                botLimit: policy.factionMode
                    ? policy.factionBotCapTotal ?? 0
                    : policy.maxBotCount ?? 0,
                targetPlayerCount: policy.factionMode
                    ? undefined
                    : policy.targetPlayerCount,
            };
        }),
    };
}

function validateInteger(
    value: unknown,
    label: string,
    min: number,
    max: number,
): number {
    if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) {
        throw new AdminInputError(`${label}必须是 ${min} 到 ${max} 的整数`);
    }
    return Number(value);
}

function toDuelSnapshot() {
    return {
        weapons: [...Config.duel.weapons],
        adrenalineEnabled: Config.duel.adrenalineEnabled,
        boost: Config.duel.boost,
        helmetLevel: Config.duel.helmetLevel,
        chestLevel: Config.duel.chestLevel,
        throwables: { ...Config.duel.throwables },
        aiEnabled: Config.duel.aiEnabled,
        aiDifficulty: Config.duel.aiDifficulty,
        catalog: getDuelWeaponCatalog(),
        throwableCatalog: getDuelThrowableCatalog(),
    };
}

function toModeSnapshot(mode: (typeof Config.modes)[number], index: number) {
    const map = MapDefs[mode.mapName];
    const teamNames: Record<number, string> = {
        1: "单人",
        2: "双人",
        4: "四人",
    };
    const isFactionMode = Boolean(map.gameMode.factionMode);
    const hasFixedDisplayName = isFactionMode || mode.mapName === "duel";
    const teamName = isFactionMode
        ? "两大阵营"
        : teamNames[mode.teamMode] ?? `${mode.teamMode}人`;
    return {
        index,
        mapName: mode.mapName,
        title: mode.title,
        displayName: hasFixedDisplayName ? mode.title : `${mode.title} ${teamName}`,
        teamName,
        teamMode: mode.teamMode,
        enabled: mode.enabled,
        maxPlayers: map.gameMode.maxPlayers,
    };
}

function toGameSnapshot(game: GameData): GameData {
    return {
        id: game.id,
        teamMode: game.teamMode,
        mapName: game.mapName,
        canJoin: game.canJoin,
        aliveCount: game.aliveCount,
        connectedCount: game.connectedCount,
        humanPlayerCount: game.humanPlayerCount,
        aiPlayerCount: game.aiPlayerCount,
        spectatorCount: game.spectatorCount,
        serverBotCount: game.serverBotCount,
        serverBotTeamCounts: [...game.serverBotTeamCounts],
        reservedHumanCount: game.reservedHumanCount,
        startedTime: game.startedTime,
        stopped: game.stopped,
        privateGame: game.privateGame,
    };
}

export class AdminInputError extends Error {}
export class AdminNotFoundError extends Error {}

function validateAnnouncementText(
    value: unknown,
    label: string,
    maxLength: number,
    allowEmpty = false,
): string {
    if (typeof value !== "string") {
        throw new AdminInputError(`${label}无效`);
    }
    const normalized = value.replace(/\r\n/g, "\n").trim();
    if (!allowEmpty && !normalized) {
        throw new AdminInputError(`${label}不能为空`);
    }
    if (normalized.length > maxLength) {
        throw new AdminInputError(`${label}不能超过 ${maxLength} 个字符`);
    }
    return normalized;
}

function getSessionToken(req: HttpRequest): string {
    const authorization = req.getHeader("authorization");
    if (authorization.toLowerCase().startsWith("bearer ")) {
        return authorization.slice(7).trim();
    }
    return req.getHeader("x-admin-session").trim();
}

function authorize(
    res: HttpResponse,
    req: HttpRequest,
    auth: AdminAuthManager,
): boolean {
    if (!Config.admin.enabled) {
        returnAdminStatus(res, "404 Not Found", "Not Found");
        return false;
    }
    if (!auth.authorize(getSessionToken(req))) {
        returnAdminStatus(res, "401 Unauthorized", "Unauthorized");
        return false;
    }
    return true;
}

function returnAdminStatus(
    res: HttpResponse,
    status: string,
    body: string,
    contentType = "text/plain; charset=utf-8",
): void {
    if (res.aborted) return;
    res.cork(() => {
        res.writeStatus(status);
        cors(res);
        res.writeHeader("Content-Type", contentType).end(body);
    });
}

function returnAdminJson(
    res: HttpResponse,
    data: Record<string, unknown>,
): void {
    if (res.aborted) return;
    res.cork(() => {
        res.writeStatus("200 OK");
        cors(res);
        res.writeHeader("Content-Type", "application/json").end(JSON.stringify(data));
    });
}

function returnError(res: HttpResponse, error: unknown): void {
    if (res.aborted) return;
    const status =
        error instanceof AdminAuthError
            ? "401 Unauthorized"
            : error instanceof AdminInputError
            ? "400 Bad Request"
            : error instanceof AdminNotFoundError
              ? "404 Not Found"
              : "500 Internal Server Error";
    const message = error instanceof Error ? error.message : "服务器内部错误";
    res.cork(() => {
        res.writeStatus(status);
        cors(res);
        res.writeHeader("Content-Type", "application/json").end(
            JSON.stringify({ error: message }),
        );
    });
}

export function mountAdminApi(
    app: TemplatedApp,
    manager: GameManager,
    regionId: string,
    regionAddress: string,
    gameActions?: AdminGameActions,
): void {
    const service = new AdminService(
        manager,
        regionId,
        regionAddress,
        saveModeConfig,
        saveDuelConfig,
        saveAnnouncementConfig,
        gameActions,
        saveBotAutoFillConfig,
    );
    const auth = new AdminAuthManager();
    const loginRateLimit = new HTTPRateLimit(5, 60_000, true);

    app.options("/admin-api/*", (res) => {
        cors(res);
        res.end();
    });

    app.post("/admin-api/auth/login", (res) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!Config.admin.enabled) {
            returnAdminStatus(res, "404 Not Found", "Not Found");
            return;
        }
        const ip = getIp(res);
        if (loginRateLimit.isRateLimited(ip)) {
            returnAdminStatus(
                res,
                "429 Too Many Requests",
                JSON.stringify({ error: "登录尝试过于频繁，请稍后再试" }),
                "application/json",
            );
            return;
        }
        readPostedJSON<{ password: unknown }>(
            res,
            (body) => {
                try {
                    returnAdminJson(res, auth.login(body.password) as unknown as Record<string, unknown>);
                } catch (error) {
                    returnError(res, error);
                }
            },
            () => {},
        );
    });

    app.post("/admin-api/auth/logout", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        const token = getSessionToken(req);
        if (!authorize(res, req, auth)) return;
        auth.logout(token);
        returnAdminJson(res, { loggedOut: true });
    });

    app.post("/admin-api/auth/change-password", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!authorize(res, req, auth)) return;
        readPostedJSON<{ currentPassword: unknown; newPassword: unknown }>(
            res,
            (body) => {
                try {
                    auth.changePassword(body.currentPassword, body.newPassword);
                    returnAdminJson(res, { passwordChanged: true });
                } catch (error) {
                    returnError(res, error);
                }
            },
            () => {},
        );
    });

    app.get("/admin-api/status", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!authorize(res, req, auth)) return;
        returnAdminJson(res, service.getStatus());
    });

    app.post("/admin-api/games", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!authorize(res, req, auth)) return;
        readPostedJSON<{ modeIndex: unknown }>(
            res,
            async (body) => {
                try {
                    const result = await service.createGame(body.modeIndex);
                    returnAdminJson(res, result);
                } catch (error) {
                    returnError(res, error);
                }
            },
            () => {},
        );
    });

    app.post("/admin-api/mode-action", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!authorize(res, req, auth)) return;
        readPostedJSON<{ modeIndex: unknown; enabled: unknown }>(
            res,
            (body) => {
                try {
                    returnAdminJson(
                        res,
                        service.setModeEnabled(body.modeIndex, body.enabled),
                    );
                } catch (error) {
                    returnError(res, error);
                }
            },
            () => {},
        );
    });

    app.post("/admin-api/duel-config", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!authorize(res, req, auth)) return;
        readPostedJSON<{
            weapons: unknown;
            adrenalineEnabled: unknown;
            boost: unknown;
            helmetLevel: unknown;
            chestLevel: unknown;
            throwables: unknown;
            aiEnabled: unknown;
            aiDifficulty: unknown;
        }>(
            res,
            (body) => {
                try {
                    returnAdminJson(
                        res,
                        service.setDuelConfig(
                            body.weapons,
                            body.adrenalineEnabled,
                            body.boost,
                            body.helmetLevel,
                            body.chestLevel,
                            body.throwables,
                            body.aiEnabled,
                            body.aiDifficulty,
                        ),
                    );
                } catch (error) {
                    returnError(res, error);
                }
            },
            () => {},
        );
    });

    app.post("/admin-api/bot-autofill", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!authorize(res, req, auth)) return;
        readPostedJSON<{
            defaultJoinIntervalMs: unknown;
            ordinaryBotLimit: unknown;
            modes: unknown;
        }>(
            res,
            (body) => {
                try {
                    returnAdminJson(
                        res,
                        service.setBotAutoFillConfig(
                            body.defaultJoinIntervalMs,
                            body.ordinaryBotLimit,
                            body.modes,
                        ),
                    );
                } catch (error) {
                    returnError(res, error);
                }
            },
            () => {},
        );
    });

    app.post("/admin-api/announcement", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!authorize(res, req, auth)) return;
        readPostedJSON<{
            heading: unknown;
            date: unknown;
            title: unknown;
            body: unknown;
        }>(
            res,
            (body) => {
                try {
                    returnAdminJson(
                        res,
                        service.setAnnouncement(
                            body.heading,
                            body.date,
                            body.title,
                            body.body,
                        ),
                    );
                } catch (error) {
                    returnError(res, error);
                }
            },
            () => {},
        );
    });

    app.post("/admin-api/game-action", (res, req) => {
        res.onAborted(() => {
            res.aborted = true;
        });
        if (!authorize(res, req, auth)) return;
        readPostedJSON<{
            action: unknown;
            gameId: unknown;
            difficulty?: unknown;
        }>(
            res,
            async (body) => {
                try {
                    let result: unknown;
                    switch (body.action) {
                        case "stop":
                            result = service.stopGame(body.gameId);
                            break;
                        case "spectate":
                            result = await service.createSpectatorMatch(body.gameId);
                            break;
                        case "add-ai":
                            result = await service.addAiToGame(
                                body.gameId,
                                body.difficulty ?? "normal",
                            );
                            break;
                        default:
                            throw new AdminInputError("不支持的房间操作");
                    }
                    if (!res.aborted) returnAdminJson(res, result as Record<string, unknown>);
                } catch (error) {
                    if (!res.aborted) returnError(res, error);
                }
            },
            () => {},
        );
    });
}
