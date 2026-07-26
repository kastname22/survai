import type { Vec2 } from "../../../shared/utils/v2";

export type GasEscapePhase = "early" | "mid" | "late" | "final";

export interface GasEscapeCircle {
    center: Vec2;
    radius: number;
}

export interface GasEscapeTargetRequest {
    myPos: Vec2;
    current: GasEscapeCircle;
    future?: GasEscapeCircle | null;
    phase: GasEscapePhase;
    urgent: boolean;
    mapWidth: number;
    mapHeight: number;
    candidateSeed?: number;
    /** 0 = clear, 0.5 = navigable detour, 1+ = effectively blocked. */
    pathPenalty?: (point: Vec2) => number;
}

const clamp = (value: number, min: number, max: number): number =>
    Math.max(min, Math.min(max, value));

const distance = (a: Vec2, b: Vec2): number => Math.hypot(a.x - b.x, a.y - b.y);

const normalize = (value: Vec2, fallback: Vec2 = { x: 1, y: 0 }): Vec2 => {
    const length = Math.hypot(value.x, value.y);
    return length > 1e-5
        ? { x: value.x / length, y: value.y / length }
        : { ...fallback };
};

const rotate = (value: Vec2, radians: number): Vec2 => ({
    x: value.x * Math.cos(radians) - value.y * Math.sin(radians),
    y: value.x * Math.sin(radians) + value.y * Math.cos(radians),
});

const add = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x + b.x, y: a.y + b.y });
const mul = (value: Vec2, scale: number): Vec2 => ({ x: value.x * scale, y: value.y * scale });

function safeMargin(phase: GasEscapePhase): number {
    switch (phase) {
        case "final":
            return 7;
        case "late":
            return 9;
        case "mid":
            return 11;
        default:
            return 13;
    }
}

function pointOnSafeRing(
    circle: GasEscapeCircle,
    direction: Vec2,
    phase: GasEscapePhase,
    extraMargin = 0,
): Vec2 {
    const radius = Math.max(1.5, circle.radius - safeMargin(phase) - extraMargin);
    return add(circle.center, mul(normalize(direction), radius));
}

function clampToMap(point: Vec2, width: number, height: number): Vec2 {
    const margin = 1.5;
    return {
        x: clamp(point.x, margin, Math.max(margin, width - margin)),
        y: clamp(point.y, margin, Math.max(margin, height - margin)),
    };
}

/**
 * Chooses a gas escape destination rather than only a movement direction.
 * It considers the current safe circle, the announced next circle, multiple
 * tangential alternatives around buildings, and a caller-provided path cost.
 */
export function selectGasEscapeTarget(request: GasEscapeTargetRequest): Vec2 {
    const {
        myPos,
        current,
        future,
        phase,
        urgent,
        mapWidth,
        mapHeight,
        candidateSeed = 0,
        pathPenalty,
    } = request;

    const currentDirection = normalize(
        { x: myPos.x - current.center.x, y: myPos.y - current.center.y },
        { x: 1, y: 0 },
    );
    const futureDirection = future
        ? normalize(
              { x: myPos.x - future.center.x, y: myPos.y - future.center.y },
              currentDirection,
          )
        : currentDirection;

    const candidates: Vec2[] = [];
    const push = (point: Vec2): void => {
        const clamped = clampToMap(point, mapWidth, mapHeight);
        if (!candidates.some((candidate) => distance(candidate, clamped) < 0.75)) {
            candidates.push(clamped);
        }
    };

    push(pointOnSafeRing(current, currentDirection, phase));
    push(pointOnSafeRing(current, currentDirection, phase, 5));
    push(current.center);

    if (future && future.radius > 1) {
        push(pointOnSafeRing(future, futureDirection, phase, urgent ? 1 : 4));
        push(pointOnSafeRing(future, currentDirection, phase, urgent ? 0 : 3));
        push(future.center);
    }

    // Tangential alternatives allow the local navigator to select a door or
    // route around a building instead of pushing against the same wall.
    const baseOffsets = [18, -18, 34, -34, 52, -52];
    const rotatedOffsets = candidateSeed % 2 === 0 ? baseOffsets : baseOffsets.map((value) => -value);
    for (const degrees of rotatedOffsets) {
        const direction = rotate(currentDirection, (degrees * Math.PI) / 180);
        push(pointOnSafeRing(current, direction, phase, degrees % 34 === 0 ? 2 : 0));
        if (future && !urgent) {
            const futureTangent = rotate(futureDirection, (degrees * Math.PI) / 180);
            push(pointOnSafeRing(future, futureTangent, phase, 3));
        }
    }

    const currentSafeRadius = Math.max(1, current.radius - safeMargin(phase));
    const futureSafeRadius = future
        ? Math.max(1, future.radius - safeMargin(phase) - (urgent ? 0 : 3))
        : 0;

    let best = candidates[0] ?? current.center;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
        const routePenalty = Math.max(0, Number(pathPenalty?.(candidate) ?? 0));
        const currentOverflow = Math.max(
            0,
            distance(candidate, current.center) - currentSafeRadius,
        );
        const futureOverflow = future
            ? Math.max(0, distance(candidate, future.center) - futureSafeRadius)
            : 0;
        const travel = distance(myPos, candidate);
        const currentCenterPull = distance(candidate, current.center) *
            (phase === "final" ? 0.2 : phase === "late" ? 0.08 : 0.025);
        const futurePenalty = futureOverflow * (urgent ? 5 : 30);
        const score =
            travel +
            currentOverflow * 80 +
            futurePenalty +
            routePenalty * (urgent ? 190 : 150) +
            currentCenterPull;
        if (score < bestScore) {
            bestScore = score;
            best = candidate;
        }
    }

    return best;
}

export function isInsideGasCircle(
    point: Vec2,
    circle: GasEscapeCircle,
    phase: GasEscapePhase,
    extraMargin = 0,
): boolean {
    return distance(point, circle.center) <= Math.max(
        1,
        circle.radius - safeMargin(phase) - extraMargin,
    );
}
