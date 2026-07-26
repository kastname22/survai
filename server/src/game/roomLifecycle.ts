export interface BotOnlyRoomState {
    mapName: string;
    hadConnectedHuman: boolean;
    connectedHumanCount: number;
    connectedServerBotCount: number;
}

/**
 * Duel/1v1 rooms are intentionally exempt because their AI opponent may need to
 * remain alive while the player reconnects or reviews the result screen.
 */
export function shouldCloseUnwatchedBotRoom(state: BotOnlyRoomState): boolean {
    if (state.mapName === "duel") return false;
    if (!state.hadConnectedHuman) return false;
    if (state.connectedHumanCount > 0) return false;
    return state.connectedServerBotCount > 0;
}
