export interface Direction2D {
    x: number;
    y: number;
}

const TAU = Math.PI * 2;

export function normalizeDirection(
    value: Direction2D,
    fallback: Direction2D = { x: 1, y: 0 },
): Direction2D {
    const x = Number(value?.x);
    const y = Number(value?.y);
    const length = Math.hypot(x, y);
    if (!Number.isFinite(length) || length <= 1e-6) {
        const fallbackLength = Math.hypot(Number(fallback.x), Number(fallback.y));
        if (!Number.isFinite(fallbackLength) || fallbackLength <= 1e-6) {
            return { x: 1, y: 0 };
        }
        return { x: fallback.x / fallbackLength, y: fallback.y / fallbackLength };
    }
    return { x: x / length, y: y / length };
}

export function shortestAngleDelta(fromRadians: number, toRadians: number): number {
    let delta = (toRadians - fromRadians) % TAU;
    if (delta > Math.PI) delta -= TAU;
    if (delta < -Math.PI) delta += TAU;
    return delta;
}

export function angularDistance(a: Direction2D, b: Direction2D): number {
    const current = normalizeDirection(a);
    const target = normalizeDirection(b, current);
    const dot = Math.max(-1, Math.min(1, current.x * target.x + current.y * target.y));
    return Math.acos(dot);
}

/**
 * Rotate toward a desired aim direction with a hard angular-speed limit.
 * The time step is capped so a delayed event-loop tick can never produce an
 * instant 180-degree snap.
 */
export function rotateDirectionTowards(
    currentValue: Direction2D,
    targetValue: Direction2D,
    radiansPerSecond: number,
    elapsedMs: number,
): Direction2D {
    const current = normalizeDirection(currentValue);
    const target = normalizeDirection(targetValue, current);
    const currentAngle = Math.atan2(current.y, current.x);
    const targetAngle = Math.atan2(target.y, target.x);
    const delta = shortestAngleDelta(currentAngle, targetAngle);
    const safeRate = Math.max(0.05, Number(radiansPerSecond) || 0.05);
    const safeElapsedSeconds = Math.max(0.001, Math.min(0.1, Number(elapsedMs) / 1000 || 0.001));
    const maxStep = safeRate * safeElapsedSeconds;
    if (Math.abs(delta) <= maxStep) return target;
    const nextAngle = currentAngle + Math.sign(delta) * maxStep;
    return { x: Math.cos(nextAngle), y: Math.sin(nextAngle) };
}
export function predictTrackedAimDirection(
    origin: Direction2D,
    targetPosition: Direction2D,
    targetVelocity: Direction2D,
    leadSeconds: number,
    fallback: Direction2D = { x: 1, y: 0 },
): Direction2D {
    const safeLead = Math.max(0, Math.min(0.25, Number(leadSeconds) || 0));
    return normalizeDirection(
        {
            x: Number(targetPosition.x) + Number(targetVelocity.x) * safeLead - Number(origin.x),
            y: Number(targetPosition.y) + Number(targetVelocity.y) * safeLead - Number(origin.y),
        },
        fallback,
    );
}

export function shouldDelayGunfire(remainingAimErrorRadians: number, automatic: boolean): boolean {
    const alignmentLimit = automatic ? 0.25 : 0.16;
    return Number(remainingAimErrorRadians) > alignmentLimit;
}

