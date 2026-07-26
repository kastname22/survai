export interface PrecisionStopContext {
    stopToShoot: boolean;
    meleeWeapon: boolean;
    targetDistance: number;
    weaponRange: number;
    lineClear: boolean;
    healthSafe: boolean;
    recentlyDamaged: boolean;
    underAirstrike: boolean;
    nearbyEnemyCount: number;
}

export interface TriggerContext {
    duelMode: boolean;
    reactionReady: boolean;
    inRange: boolean;
    lineClear: boolean;
    ammoReady: boolean;
    shootConfidence: number;
    randomRoll: number;
}

/**
 * A precision weapon may only root the bot when a real shot is currently
 * possible. This prevents the failure where a bot selected a long-range
 * weapon, aimed at the opponent, stopped moving, but could not actually fire.
 */
export function shouldStopForPrecisionShot(context: PrecisionStopContext): boolean {
    return Boolean(
        context.stopToShoot &&
            !context.meleeWeapon &&
            context.targetDistance <= Math.max(1, context.weaponRange) &&
            context.lineClear &&
            context.healthSafe &&
            !context.recentlyDamaged &&
            !context.underAirstrike &&
            context.nearbyEnemyCount === 0,
    );
}

/**
 * Old versions rolled shootConfidence every decision pass. A bad roll exactly
 * when aim alignment completed could leave a bot visually tracking a player but
 * never sending a usable shot. Accuracy and difficulty are already represented
 * by reaction time, aim jitter, lead quality, cadence and movement, so the hard
 * trigger gate is deterministic once all physical checks pass.
 */
export function shouldPullTrigger(context: TriggerContext): boolean {
    void context.duelMode;
    void context.shootConfidence;
    void context.randomRoll;
    return Boolean(
        context.reactionReady &&
            context.inRange &&
            context.lineClear &&
            context.ammoReady,
    );
}

/**
 * Stale object-pool coordinates must not become long-range wall information.
 * At close range a slightly older sample is tolerable; at rifle/scope ranges the
 * enemy has to have appeared in the bot's current camera very recently.
 */
export function isFreshCombatObservation(
    targetDistance: number,
    observationAgeMs: number,
    currentScopeLevel = 1,
): boolean {
    const distance = Math.max(0, Number(targetDistance) || 0);
    const age = Math.max(0, Number(observationAgeMs) || 0);
    const scope = Math.max(1, Number(currentScopeLevel) || 1);

    if (distance <= 18) return age <= 1250;
    if (distance <= 34) return age <= 700;
    // Larger scopes update a wider scene, but still require a current visible
    // sample rather than a backpack scope or old object coordinate.
    const longRangeFreshness = Math.max(180, Math.min(330, 230 + scope * 6));
    return age <= longRangeFreshness;
}
