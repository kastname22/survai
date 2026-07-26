import type { DuelAiDifficulty } from "./duelLoadout";

export const PUBLIC_BOT_DIFFICULTY_ROTATION: readonly DuelAiDifficulty[] = [
    "normal",
    "hard",
    "normal",
    "pro",
    "hard",
    "normal",
];

export function planMixedBotDifficulties(
    count: number,
    cursor = 0,
): { difficulties: DuelAiDifficulty[]; nextCursor: number } {
    const normalizedCount = Math.max(0, Math.trunc(count));
    const difficulties = Array.from({ length: normalizedCount }, (_, index) =>
        PUBLIC_BOT_DIFFICULTY_ROTATION[
            (Math.max(0, Math.trunc(cursor)) + index) % PUBLIC_BOT_DIFFICULTY_ROTATION.length
        ],
    );
    return {
        difficulties,
        nextCursor: Math.max(0, Math.trunc(cursor)) + normalizedCount,
    };
}
