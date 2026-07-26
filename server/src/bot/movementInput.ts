export interface MovementInput {
    up: boolean;
    down: boolean;
    left: boolean;
    right: boolean;
}

/**
 * Convert a world-space direction into the keyboard movement flags understood
 * by the authoritative player simulation. Server coordinates use +Y for Up.
 */
export function movementInputFromDirection(
    direction: { x: number; y: number },
    deadzone = 0.18,
): MovementInput {
    const x = Number(direction.x);
    const y = Number(direction.y);
    const length = Math.hypot(x, y);
    if (!Number.isFinite(length) || length <= 1e-6) {
        return { up: false, down: false, left: false, right: false };
    }

    const nx = x / length;
    const ny = y / length;
    return {
        left: nx < -deadzone,
        right: nx > deadzone,
        up: ny > deadzone,
        down: ny < -deadzone,
    };
}

export interface MovementStabilityOptions {
    timestamp: number;
    lockUntil: number;
    holdMs: number;
    allowImmediate: boolean;
    deadzone?: number;
}

export interface StableMovementDirection {
    direction: { x: number; y: number };
    lockUntil: number;
}

const normalizedDirection = (
    direction: { x: number; y: number },
    fallback: { x: number; y: number },
): { x: number; y: number } => {
    const x = Number(direction.x);
    const y = Number(direction.y);
    const length = Math.hypot(x, y);
    if (!Number.isFinite(length) || length <= 1e-6) return { ...fallback };
    return { x: x / length, y: y / length };
};

/**
 * Holds opposing keyboard axes for a short commitment window. This removes the
 * visible left/right shuffle caused by tiny score or path changes without
 * delaying gas, airstrike, retreat, or unstuck movement.
 */
export function stabilizeMovementDirection(
    desiredDirection: { x: number; y: number },
    committedDirection: { x: number; y: number },
    options: MovementStabilityOptions,
): StableMovementDirection {
    const deadzone = options.deadzone ?? 0.18;
    const committed = normalizedDirection(committedDirection, { x: 1, y: 0 });
    const desired = normalizedDirection(desiredDirection, committed);
    if (options.allowImmediate || options.timestamp >= options.lockUntil) {
        return {
            direction: desired,
            lockUntil: options.timestamp + Math.max(0, options.holdMs),
        };
    }

    const oldInput = movementInputFromDirection(committed, deadzone);
    const nextInput = movementInputFromDirection(desired, deadzone);
    const horizontalFlip =
        (oldInput.left && nextInput.right) || (oldInput.right && nextInput.left);
    const verticalFlip =
        (oldInput.up && nextInput.down) || (oldInput.down && nextInput.up);
    if (!horizontalFlip && !verticalFlip) {
        return { direction: desired, lockUntil: options.lockUntil };
    }

    const stabilized = {
        x: horizontalFlip ? committed.x : desired.x,
        y: verticalFlip ? committed.y : desired.y,
    };
    return {
        direction: normalizedDirection(stabilized, committed),
        lockUntil: options.lockUntil,
    };
}
