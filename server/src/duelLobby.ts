import { randomBytes } from "crypto";
import { Config } from "./config";
import {
    getDuelThrowableCatalog,
    isDuelAiDifficulty,
    isDuelArmorLevel,
    isDuelBoost,
    isDuelThrowables,
    normalizeDuelThrowables,
    type DuelAiDifficulty,
    type DuelArmorLevel,
    type DuelThrowables,
} from "./duelLoadout";
import { getDuelWeaponCatalog, isDuelWeapon } from "./duelWeapons";
import type { GameData } from "./game/gameManager";

const LOBBY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LOBBY_CODE_LENGTH = 6;
const WAITING_LOBBY_TTL = 30 * 60 * 1000;
const ACTIVE_LOBBY_TTL = 2 * 60 * 60 * 1000;

export interface DuelLobbyMatchData {
    zone: string;
    gameId: string;
    useHttps: boolean;
    hosts: string[];
    addrs: string[];
    data: string;
}

export interface DuelLobbyLoadout {
    weapons: [string, string];
    adrenalineEnabled: boolean;
    boost: number;
    helmetLevel: DuelArmorLevel;
    chestLevel: DuelArmorLevel;
    throwables: DuelThrowables;
    aiEnabled: boolean;
    aiDifficulty: DuelAiDifficulty;
}

type DuelLobbyStatus = "waiting" | "starting" | "playing";

interface DuelLobbyMember {
    token: string;
    name: string;
    host: boolean;
    joinedAt: number;
    lastSeenAt: number;
}

interface DuelLobby {
    code: string;
    status: DuelLobbyStatus;
    members: DuelLobbyMember[];
    loadout: DuelLobbyLoadout;
    createdAt: number;
    updatedAt: number;
    matchGameId?: string;
    matchDataByMember: Map<string, DuelLobbyMatchData>;
    awaitingReturns: boolean;
    returnedMemberTokens: Set<string>;
}

export class DuelLobbyError extends Error {}

export interface CreatedDuelLobbyMatch {
    gameId: string;
    matches: DuelLobbyMatchData[];
}

export class DuelLobbyService {
    private readonly lobbies = new Map<string, DuelLobby>();

    constructor(
        private readonly createMatch: (
            loadout: DuelLobbyLoadout,
        ) => Promise<CreatedDuelLobbyMatch>,
        private readonly getGame: (gameId: string) => GameData | undefined,
        private readonly stopGame?: (gameId: string) => boolean,
    ) {}

    create(name: unknown) {
        this.cleanup();
        const now = Date.now();
        const member: DuelLobbyMember = {
            token: randomBytes(24).toString("hex"),
            name: this.normalizeName(name),
            host: true,
            joinedAt: now,
            lastSeenAt: now,
        };
        const lobby: DuelLobby = {
            code: this.createCode(),
            status: "waiting",
            members: [member],
            loadout: this.defaultLoadout(),
            createdAt: now,
            updatedAt: now,
            matchDataByMember: new Map(),
            awaitingReturns: false,
            returnedMemberTokens: new Set(),
        };
        this.lobbies.set(lobby.code, lobby);
        return {
            memberToken: member.token,
            lobby: this.snapshot(lobby, member),
        };
    }

    join(code: unknown, name: unknown) {
        this.cleanup();
        const lobby = this.requireLobby(code);
        this.refreshMatchState(lobby);
        if (lobby.status !== "waiting") {
            throw new DuelLobbyError("这间1v1大厅正在对局中");
        }
        if (lobby.loadout.aiEnabled) {
            throw new DuelLobbyError("房主已启用 AI 对手，不能再加入真人玩家");
        }
        if (lobby.members.length >= 2) {
            throw new DuelLobbyError("这间1v1大厅已经满员");
        }
        const now = Date.now();
        const member: DuelLobbyMember = {
            token: randomBytes(24).toString("hex"),
            name: this.normalizeName(name),
            host: false,
            joinedAt: now,
            lastSeenAt: now,
        };
        lobby.members.push(member);
        lobby.updatedAt = now;
        return {
            memberToken: member.token,
            lobby: this.snapshot(lobby, member),
        };
    }

    status(code: unknown, memberToken: unknown) {
        this.cleanup();
        const { lobby, member } = this.requireMember(code, memberToken);
        this.refreshMatchState(lobby);
        if (lobby.awaitingReturns) {
            lobby.returnedMemberTokens.add(member.token);
            if (
                lobby.members.every((candidate) =>
                    lobby.returnedMemberTokens.has(candidate.token)
                )
            ) {
                lobby.awaitingReturns = false;
            }
        }
        member.lastSeenAt = Date.now();
        lobby.updatedAt = member.lastSeenAt;
        return { lobby: this.snapshot(lobby, member) };
    }

    updateLoadout(code: unknown, memberToken: unknown, loadout: unknown) {
        const { lobby, member } = this.requireMember(code, memberToken);
        this.refreshMatchState(lobby);
        if (!member.host) throw new DuelLobbyError("只有房主可以修改装备");
        if (lobby.status !== "waiting" || lobby.awaitingReturns) {
            throw new DuelLobbyError("等待双方确认返回后再修改装备");
        }
        const validated = this.validateLoadout(loadout);
        if (validated.aiEnabled && lobby.members.length > 1) {
            throw new DuelLobbyError("已有真人玩家加入，不能启用 AI 对手");
        }
        lobby.loadout = validated;
        lobby.updatedAt = Date.now();
        return { lobby: this.snapshot(lobby, member) };
    }

    async start(code: unknown, memberToken: unknown) {
        const { lobby, member } = this.requireMember(code, memberToken);
        this.refreshMatchState(lobby);
        if (!member.host) throw new DuelLobbyError("只有房主可以开始对局");
        if (lobby.status !== "waiting") {
            throw new DuelLobbyError("这间大厅已经开始对局");
        }
        const requiredHumans = lobby.loadout.aiEnabled ? 1 : 2;
        if (lobby.members.length !== requiredHumans) {
            throw new DuelLobbyError(
                lobby.loadout.aiEnabled
                    ? "AI 对局只需要房主一名真人玩家"
                    : "需要两名玩家到齐后才能开始",
            );
        }
        if (lobby.awaitingReturns) {
            throw new DuelLobbyError("需要双方确认返回大厅后才能再开一局");
        }

        lobby.status = "starting";
        lobby.returnedMemberTokens.clear();
        lobby.updatedAt = Date.now();
        try {
            const created = await this.createMatch(this.cloneLoadout(lobby.loadout));
            if (created.matches.length !== lobby.members.length) {
                throw new Error("Private duel did not return enough join credentials");
            }
            lobby.matchGameId = created.gameId;
            lobby.matchDataByMember.clear();
            for (let i = 0; i < lobby.members.length; i++) {
                lobby.matchDataByMember.set(
                    lobby.members[i].token,
                    created.matches[i],
                );
            }
            lobby.status = "playing";
            lobby.updatedAt = Date.now();
            return { lobby: this.snapshot(lobby, member) };
        } catch (error) {
            lobby.status = "waiting";
            lobby.matchGameId = undefined;
            lobby.matchDataByMember.clear();
            lobby.updatedAt = Date.now();
            throw error;
        }
    }

    leave(code: unknown, memberToken: unknown) {
        const { lobby, member } = this.requireMember(code, memberToken);
        if (lobby.matchGameId) this.stopGame?.(lobby.matchGameId);
        if (member.host) {
            this.lobbies.delete(lobby.code);
            return { closed: true };
        }
        lobby.members = lobby.members.filter((candidate) => candidate !== member);
        lobby.status = "waiting";
        lobby.matchGameId = undefined;
        lobby.matchDataByMember.clear();
        lobby.awaitingReturns = false;
        lobby.returnedMemberTokens.clear();
        lobby.updatedAt = Date.now();
        return { closed: false };
    }

    private snapshot(lobby: DuelLobby, member: DuelLobbyMember) {
        return {
            code: lobby.code,
            status: lobby.status,
            isHost: member.host,
            players: [
                ...lobby.members.map((player) => ({
                    name: player.name,
                    host: player.host,
                    ai: false,
                })),
                ...(lobby.loadout.aiEnabled
                    ? [{
                          name: `AI 对手（${this.aiDifficultyName(lobby.loadout.aiDifficulty)}）`,
                          host: false,
                          ai: true,
                      }]
                    : []),
            ],
            loadout: this.cloneLoadout(lobby.loadout),
            canStart:
                member.host &&
                lobby.status === "waiting" &&
                !lobby.awaitingReturns &&
                lobby.members.length === (lobby.loadout.aiEnabled ? 1 : 2),
            awaitingReturns: lobby.awaitingReturns,
            returnedCount: lobby.returnedMemberTokens.size,
            matchId: lobby.matchGameId ?? null,
            matchData: lobby.matchDataByMember.get(member.token) ?? null,
            catalog: getDuelWeaponCatalog(),
            throwableCatalog: getDuelThrowableCatalog(),
            updatedAt: lobby.updatedAt,
        };
    }

    private refreshMatchState(lobby: DuelLobby): void {
        if (lobby.status !== "playing" || !lobby.matchGameId) return;
        const game = this.getGame(lobby.matchGameId);
        if (game && !game.stopped) return;
        lobby.status = "waiting";
        lobby.matchGameId = undefined;
        lobby.matchDataByMember.clear();
        lobby.awaitingReturns = true;
        lobby.returnedMemberTokens.clear();
        lobby.updatedAt = Date.now();
    }

    private validateLoadout(value: unknown): DuelLobbyLoadout {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
            throw new DuelLobbyError("1v1装备配置无效");
        }
        const loadout = value as Partial<Record<keyof DuelLobbyLoadout, unknown>>;
        if (
            !Array.isArray(loadout.weapons) ||
            loadout.weapons.length !== 2 ||
            !loadout.weapons.every(isDuelWeapon)
        ) {
            throw new DuelLobbyError("请选择两把有效武器");
        }
        if (typeof loadout.adrenalineEnabled !== "boolean") {
            throw new DuelLobbyError("激素开关配置无效");
        }
        if (!isDuelBoost(loadout.boost)) {
            throw new DuelLobbyError("初始肾上腺素必须是0到100的整数");
        }
        if (!isDuelArmorLevel(loadout.helmetLevel)) {
            throw new DuelLobbyError("头盔等级必须是0到3");
        }
        if (!isDuelArmorLevel(loadout.chestLevel)) {
            throw new DuelLobbyError("防弹衣等级必须是0到3");
        }
        if (!isDuelThrowables(loadout.throwables)) {
            throw new DuelLobbyError("投掷物配置无效");
        }
        if (typeof loadout.aiEnabled !== "boolean") {
            throw new DuelLobbyError("AI 对手开关配置无效");
        }
        if (!isDuelAiDifficulty(loadout.aiDifficulty)) {
            throw new DuelLobbyError("AI 难度配置无效");
        }
        return {
            weapons: [loadout.weapons[0], loadout.weapons[1]],
            adrenalineEnabled: loadout.adrenalineEnabled,
            boost: loadout.boost,
            helmetLevel: loadout.helmetLevel,
            chestLevel: loadout.chestLevel,
            throwables: normalizeDuelThrowables(loadout.throwables),
            aiEnabled: loadout.aiEnabled,
            aiDifficulty: loadout.aiDifficulty,
        };
    }

    private defaultLoadout(): DuelLobbyLoadout {
        return {
            weapons: [...Config.duel.weapons],
            adrenalineEnabled: Config.duel.adrenalineEnabled,
            boost: Config.duel.boost,
            helmetLevel: Config.duel.helmetLevel,
            chestLevel: Config.duel.chestLevel,
            throwables: { ...Config.duel.throwables },
            aiEnabled: Config.duel.aiEnabled,
            aiDifficulty: Config.duel.aiDifficulty,
        };
    }

    private cloneLoadout(loadout: DuelLobbyLoadout): DuelLobbyLoadout {
        return {
            weapons: [...loadout.weapons],
            adrenalineEnabled: loadout.adrenalineEnabled,
            boost: loadout.boost,
            helmetLevel: loadout.helmetLevel,
            chestLevel: loadout.chestLevel,
            throwables: { ...loadout.throwables },
            aiEnabled: loadout.aiEnabled,
            aiDifficulty: loadout.aiDifficulty,
        };
    }

    private aiDifficultyName(value: DuelAiDifficulty): string {
        switch (value) {
            case "hard":
                return "困难";
            case "pro":
                return "职业";
            default:
                return "普通";
        }
    }

    private requireLobby(code: unknown): DuelLobby {
        const normalized = typeof code === "string" ? code.trim().toUpperCase() : "";
        const lobby = this.lobbies.get(normalized);
        if (!lobby) throw new DuelLobbyError("找不到这个1v1大厅");
        return lobby;
    }

    private requireMember(code: unknown, memberToken: unknown) {
        const lobby = this.requireLobby(code);
        if (typeof memberToken !== "string") {
            throw new DuelLobbyError("大厅身份已失效");
        }
        const member = lobby.members.find((candidate) => candidate.token === memberToken);
        if (!member) throw new DuelLobbyError("大厅身份已失效");
        return { lobby, member };
    }

    private normalizeName(value: unknown): string {
        if (typeof value !== "string") return "玩家";
        const name = value.trim().slice(0, 16);
        return name || "玩家";
    }

    private createCode(): string {
        for (let attempt = 0; attempt < 100; attempt++) {
            let code = "";
            const bytes = randomBytes(LOBBY_CODE_LENGTH);
            for (const byte of bytes) {
                code += LOBBY_CODE_ALPHABET[byte % LOBBY_CODE_ALPHABET.length];
            }
            if (!this.lobbies.has(code)) return code;
        }
        throw new Error("Unable to allocate a duel lobby code");
    }

    private cleanup(): void {
        const now = Date.now();
        for (const [code, lobby] of this.lobbies) {
            const ttl = lobby.status === "waiting" ? WAITING_LOBBY_TTL : ACTIVE_LOBBY_TTL;
            if (now - lobby.updatedAt > ttl) {
                if (lobby.matchGameId) this.stopGame?.(lobby.matchGameId);
                this.lobbies.delete(code);
            }
        }
    }
}
