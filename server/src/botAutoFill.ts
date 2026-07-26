import { MapDefs } from "../../shared/defs/mapDefs";
import { TeamMode } from "../../shared/gameConfig";
import { Config } from "./config";

export interface BotAutoFillPolicy {
    maxPlayers: number;
    factionMode: boolean;
    /** Number of bots launched by one scheduler action. */
    spawnPerSecond: number;
    /** Total contestant target for ordinary modes (humans + bots). */
    targetPlayerCount?: number;
    /** Hard maximum server-controlled bots in an ordinary room. */
    maxBotCount?: number;
    /** Maximum server-controlled bots in each faction. */
    factionBotCapPerTeam?: number;
    /** Total faction AI cap shown in the dashboard. */
    factionBotCapTotal?: number;
    /** Bots reserved inside one smart-bot worker process. */
    processBatchSize?: number;
    /** Delay between bot connections. */
    joinIntervalMs?: number;
}

export interface BotAutoFillRoomState {
    stopped: boolean;
    privateGame: boolean;
    alreadyCompleted: boolean;
}

/** All rooms, including private/invite rooms, share the same auto-fill policy. */
export function shouldAutoFillRoom(state: BotAutoFillRoomState): boolean {
    return Config.botAutoFill.enabled && !state.stopped;
}

export interface FactionBotSpawnPlanInput {
    connectedBotTeamCounts: readonly number[];
    pendingBotTeamCounts: readonly number[];
    connectedPlayerCount: number;
    reservedHumanCount: number;
    maxPlayers: number;
    spawnPerSecond: number;
    botCapPerTeam: number;
    factionCount?: number;
}

export function getBotAutoFillModeKey(mapName: string, teamMode: TeamMode): string {
    return `${mapName}:${teamMode}`;
}

function defaultOrdinaryLimit(teamMode: TeamMode): number {
    return teamMode === TeamMode.Solo ? 15 : 20;
}

function normalizeJoinInterval(value: unknown): number {
    return Math.min(
        60000,
        Math.max(
            500,
            Math.round(
                Number(value) || Config.botAutoFill.defaultJoinIntervalMs || 2000,
            ),
        ),
    );
}

/**
 * Resolve the current live auto-fill policy. The administration dashboard can
 * update Config.botAutoFill at runtime; callers intentionally resolve this on
 * every scheduler pass rather than caching it per room.
 */
export function getBotAutoFillPolicy(
    mapName: string,
    teamMode: TeamMode,
): BotAutoFillPolicy | undefined {
    const mapDef = MapDefs[mapName as keyof typeof MapDefs];
    if (!mapDef) return undefined;

    const maxPlayers = Number(mapDef.gameMode.maxPlayers ?? 80);
    const factionMode = Boolean(mapDef.gameMode.factionMode);
    const override =
        Config.botAutoFill.modeOverrides[getBotAutoFillModeKey(mapName, teamMode)];
    const joinIntervalMs = normalizeJoinInterval(
        override?.joinIntervalMs ?? Config.botAutoFill.defaultJoinIntervalMs,
    );

    if (factionMode) {
        const configuredFactionLimit = Number(override?.botLimit);
        const requestedTotal = Math.min(
            maxPlayers,
            Math.max(
                0,
                Math.floor(
                    Number.isFinite(configuredFactionLimit)
                        ? configuredFactionLimit
                        : 40,
                ),
            ),
        );
        const evenTotal = requestedTotal - (requestedTotal % 2);
        const totalCap = Math.max(0, evenTotal);
        return {
            maxPlayers,
            factionMode: true,
            spawnPerSecond: 1,
            factionBotCapPerTeam: totalCap / 2,
            factionBotCapTotal: totalCap,
            processBatchSize: 8,
            joinIntervalMs,
        };
    }

    const defaultLimit = Math.min(maxPlayers, defaultOrdinaryLimit(teamMode));
    const configuredOrdinaryLimit = Number(Config.botAutoFill.ordinaryBotLimit);
    const botLimit = Math.min(
        maxPlayers,
        Math.max(
            0,
            Math.floor(
                Number.isFinite(configuredOrdinaryLimit)
                    ? configuredOrdinaryLimit
                    : 20,
            ),
        ),
    );
    const targetPlayerCount = Math.min(
        maxPlayers,
        Math.max(
            1,
            Math.floor(Number(override?.targetPlayerCount) || defaultLimit),
        ),
    );
    return {
        maxPlayers,
        factionMode: false,
        spawnPerSecond: 1,
        targetPlayerCount,
        maxBotCount: botLimit,
        processBatchSize: 8,
        joinIntervalMs,
    };
}

/**
 * Plan forced faction assignments for the next 50v50 bot batch.
 *
 * The planner includes already launched-but-not-connected bots, preserves room
 * slots reserved for real players, and always chooses the faction with fewer
 * effective bots.
 */
export function planFactionBotTeamIds(input: FactionBotSpawnPlanInput): number[] {
    const factionCount = Math.max(
        2,
        input.factionCount ?? 0,
        input.connectedBotTeamCounts.length,
        input.pendingBotTeamCounts.length,
    );
    const effectiveBotCounts = Array.from({ length: factionCount }, (_, index) =>
        Math.max(0, input.connectedBotTeamCounts[index] ?? 0) +
        Math.max(0, input.pendingBotTeamCounts[index] ?? 0),
    );
    const pendingTotal = input.pendingBotTeamCounts.reduce(
        (total, count) => total + Math.max(0, count),
        0,
    );
    const availableRoomSlots = Math.max(
        0,
        input.maxPlayers -
            input.connectedPlayerCount -
            input.reservedHumanCount -
            pendingTotal,
    );
    const batchSize = Math.min(input.spawnPerSecond, availableRoomSlots);
    const planned: number[] = [];

    while (planned.length < batchSize) {
        let selectedIndex = -1;
        let selectedEffectiveCount = Number.POSITIVE_INFINITY;

        for (let index = 0; index < factionCount; index++) {
            const plannedForFaction = planned.filter(
                (teamId) => teamId === index + 1,
            ).length;
            const effectiveCount = effectiveBotCounts[index] + plannedForFaction;
            if (effectiveCount >= input.botCapPerTeam) continue;

            if (effectiveCount < selectedEffectiveCount) {
                selectedIndex = index;
                selectedEffectiveCount = effectiveCount;
            }
        }

        if (selectedIndex < 0) break;
        planned.push(selectedIndex + 1);
    }

    return planned;
}
