export interface Point2 {
    x: number;
    y: number;
}

export interface NavigationBlocker {
    id: number;
    pos: Point2;
    radius: number;
    openableDoor?: boolean;
}

export interface LocalSteeringOptions {
    clearance?: number;
    preferredSide?: -1 | 1;
    bounds?: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface LocalSteeringPlan {
    direction: Point2;
    waypoint: Point2;
    blockerId: number;
    blocked: boolean;
    approachDoor: boolean;
}

export interface StuckRecoveryOptions extends LocalSteeringOptions {
    desiredDirection: Point2;
    previousDirection?: Point2;
    attempt?: number;
    maxProbeDistance?: number;
}

export interface StuckRecoveryPlan {
    direction: Point2;
    clearance: number;
    score: number;
}

const length = (point: Point2): number => Math.hypot(point.x, point.y);
const sub = (a: Point2, b: Point2): Point2 => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Point2, b: Point2): Point2 => ({ x: a.x + b.x, y: a.y + b.y });
const mul = (a: Point2, scale: number): Point2 => ({ x: a.x * scale, y: a.y * scale });
const distance = (a: Point2, b: Point2): number => length(sub(a, b));
const dot = (a: Point2, b: Point2): number => a.x * b.x + a.y * b.y;
const normalize = (point: Point2, fallback: Point2 = { x: 1, y: 0 }): Point2 => {
    const magnitude = length(point);
    return magnitude > 1e-6
        ? { x: point.x / magnitude, y: point.y / magnitude }
        : fallback;
};
const perpendicular = (point: Point2): Point2 => ({ x: -point.y, y: point.x });

const segmentDistance = (a: Point2, b: Point2, point: Point2): number => {
    const ab = sub(b, a);
    const abLengthSq = dot(ab, ab);
    if (abLengthSq <= 1e-9) return distance(a, point);
    const t = Math.max(0, Math.min(1, dot(sub(point, a), ab) / abLengthSq));
    return distance(add(a, mul(ab, t)), point);
};

const insideBounds = (
    point: Point2,
    bounds: LocalSteeringOptions["bounds"],
): boolean =>
    !bounds ||
    (point.x >= bounds.minX &&
        point.x <= bounds.maxX &&
        point.y >= bounds.minY &&
        point.y <= bounds.maxY);

const firstBlocker = (
    from: Point2,
    to: Point2,
    blockers: readonly NavigationBlocker[],
    clearance: number,
): NavigationBlocker | null => {
    const ray = sub(to, from);
    const rayLengthSq = dot(ray, ray);
    if (rayLengthSq <= 1e-9) return null;

    let best: NavigationBlocker | null = null;
    let bestAlong = Number.POSITIVE_INFINITY;
    for (const blocker of blockers) {
        const radius = Math.max(0.2, blocker.radius + clearance);
        if (segmentDistance(from, to, blocker.pos) >= radius) continue;
        const along = dot(sub(blocker.pos, from), ray) / rayLengthSq;
        // Ignore objects behind us and objects whose center is beyond the target.
        if (along <= 0.015 || along >= 1.02) continue;
        if (along < bestAlong) {
            best = blocker;
            bestAlong = along;
        }
    }
    return best;
};

/**
 * Short-range obstacle steering used for loot, crates, doors and exploration.
 * It is deliberately local rather than a server-authoritative pathfinder: the
 * bot only uses obstacles currently present in its client object pool.
 */
export function planLocalSteering(
    from: Point2,
    to: Point2,
    blockers: readonly NavigationBlocker[],
    options: LocalSteeringOptions = {},
): LocalSteeringPlan {
    const direct = normalize(sub(to, from));
    const clearance = Math.max(0, options.clearance ?? 0.85);
    const blocker = firstBlocker(from, to, blockers, clearance);
    if (!blocker) {
        return {
            direction: direct,
            waypoint: { x: to.x, y: to.y },
            blockerId: 0,
            blocked: false,
            approachDoor: false,
        };
    }

    if (blocker.openableDoor) {
        return {
            direction: normalize(sub(blocker.pos, from), direct),
            waypoint: { x: blocker.pos.x, y: blocker.pos.y },
            blockerId: blocker.id,
            blocked: true,
            approachDoor: true,
        };
    }

    const side = perpendicular(direct);
    const inflated = Math.max(1.1, blocker.radius + clearance + 0.7);
    const forwardOffset = Math.min(2.4, Math.max(0.75, blocker.radius * 0.65));
    const makeWaypoint = (sign: -1 | 1): Point2 =>
        add(
            blocker.pos,
            add(mul(side, inflated * sign), mul(direct, forwardOffset)),
        );

    const preferred: -1 | 1 = options.preferredSide ?? 1;
    const alternate: -1 | 1 = preferred === 1 ? -1 : 1;
    const candidates: Array<{ sign: -1 | 1; point: Point2; cost: number }> = [];
    for (const sign of [preferred, alternate] as const) {
        const point = makeWaypoint(sign);
        if (!insideBounds(point, options.bounds)) continue;
        // Prefer the shorter two-leg route, with a small stable-side bias to
        // prevent left/right oscillation on consecutive ticks.
        const cost = distance(from, point) + distance(point, to) + (sign === preferred ? 0 : 0.65);
        candidates.push({ sign, point, cost });
    }

    const selected = candidates.sort((a, b) => a.cost - b.cost)[0];
    if (!selected) {
        // Map edge fallback: move tangentially along the blocker rather than
        // repeatedly pushing into it.
        const tangent = mul(side, preferred);
        return {
            direction: tangent,
            waypoint: add(from, mul(tangent, 4)),
            blockerId: blocker.id,
            blocked: true,
            approachDoor: false,
        };
    }

    return {
        direction: normalize(sub(selected.point, from), direct),
        waypoint: selected.point,
        blockerId: blocker.id,
        blocked: true,
        approachDoor: false,
    };
}


const rotate = (direction: Point2, radians: number): Point2 => {
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    return {
        x: direction.x * cos - direction.y * sin,
        y: direction.x * sin + direction.y * cos,
    };
};

const rayDistanceToBounds = (
    from: Point2,
    direction: Point2,
    bounds: LocalSteeringOptions["bounds"],
    maximum: number,
): number => {
    if (!bounds) return maximum;
    let distanceToEdge = maximum;
    if (direction.x > 1e-6) {
        distanceToEdge = Math.min(distanceToEdge, (bounds.maxX - from.x) / direction.x);
    } else if (direction.x < -1e-6) {
        distanceToEdge = Math.min(distanceToEdge, (bounds.minX - from.x) / direction.x);
    }
    if (direction.y > 1e-6) {
        distanceToEdge = Math.min(distanceToEdge, (bounds.maxY - from.y) / direction.y);
    } else if (direction.y < -1e-6) {
        distanceToEdge = Math.min(distanceToEdge, (bounds.minY - from.y) / direction.y);
    }
    return Math.max(0, Math.min(maximum, distanceToEdge));
};

const freeDistanceAlongRay = (
    from: Point2,
    direction: Point2,
    blockers: readonly NavigationBlocker[],
    clearance: number,
    bounds: LocalSteeringOptions["bounds"],
    maximum: number,
): number => {
    let freeDistance = rayDistanceToBounds(from, direction, bounds, maximum);
    let overlappingUntil = 0;
    for (const blocker of blockers) {
        const expandedRadius = Math.max(0.2, blocker.radius + clearance);
        const relative = sub(blocker.pos, from);
        const relativeLengthSq = dot(relative, relative);
        const along = dot(relative, direction);
        const perpendicularSquared = Math.max(0, relativeLengthSq - along * along);
        const radiusSquared = expandedRadius * expandedRadius;
        if (perpendicularSquared >= radiusSquared) continue;
        const halfChord = Math.sqrt(radiusSquared - perpendicularSquared);

        // Radius approximations can place the player just inside a blocker even
        // though the authoritative collider still permits an escape. In that
        // case score the direction by how quickly it exits the overlap instead
        // of declaring every direction blocked at distance zero.
        if (relativeLengthSq < radiusSquared) {
            const exitDistance = along + halfChord;
            if (exitDistance > 0) overlappingUntil = Math.max(overlappingUntil, exitDistance);
            continue;
        }
        if (along <= 0) continue;
        const entryDistance = along - halfChord;
        if (entryDistance > overlappingUntil && entryDistance < freeDistance) {
            freeDistance = Math.max(0, entryDistance);
        }
    }
    return Math.max(0, Math.min(maximum, freeDistance - overlappingUntil));
};

/**
 * Chooses a committed escape direction when ordinary steering has made no
 * progress. Unlike a random turn, it samples the local free space around the
 * player and deliberately changes side on repeated attempts.
 */
export function planStuckRecovery(
    from: Point2,
    blockers: readonly NavigationBlocker[],
    options: StuckRecoveryOptions,
): StuckRecoveryPlan {
    const desired = normalize(options.desiredDirection);
    const previous = options.previousDirection
        ? normalize(options.previousDirection)
        : null;
    const attempt = Math.max(1, Math.floor(options.attempt ?? 1));
    const clearance = Math.max(0.15, options.clearance ?? 0.85);
    const maxProbeDistance = Math.max(3, options.maxProbeDistance ?? 9);
    const preferredSign: -1 | 1 = attempt % 2 === 0 ? -1 : 1;
    const angleSteps = [
        0,
        30,
        -30,
        55,
        -55,
        85,
        -85,
        120,
        -120,
        150,
        -150,
        180,
    ];

    let best: StuckRecoveryPlan = { direction: mul(desired, -1), clearance: 0, score: -Infinity };
    for (const degrees of angleSteps) {
        const direction = normalize(rotate(desired, (degrees * Math.PI) / 180));
        const freeDistance = freeDistanceAlongRay(
            from,
            direction,
            blockers,
            clearance,
            options.bounds,
            maxProbeDistance,
        );
        const alignment = dot(direction, desired);
        const side = Math.sign(desired.x * direction.y - desired.y * direction.x);
        const stableSideBonus = side === preferredSign ? 0.8 : 0;
        const repeatPenalty = previous && dot(direction, previous) > 0.92 ? Math.min(7, attempt * 1.8) : 0;
        const reverseBonus = attempt >= 3 && alignment < -0.35 ? 1.8 : 0;
        const blockedPenalty = freeDistance < 1.1 ? 18 : freeDistance < 2.2 ? 5 : 0;
        const score =
            freeDistance * 4.2 +
            alignment * (attempt <= 1 ? 3.5 : 1.5) +
            stableSideBonus +
            reverseBonus -
            repeatPenalty -
            blockedPenalty;
        if (score > best.score) {
            best = { direction, clearance: freeDistance, score };
        }
    }
    return best;
}
