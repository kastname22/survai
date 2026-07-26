import { Constants } from "../../../shared/net/net";

/**
 * InputMsg serializes toMouseLen as a float in [0, MouseMaxDist].
 * Keep this guard at the packet boundary even when callers already clamp.
 */
export function sanitizeMouseDistance(value: unknown): number {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.min(Constants.MouseMaxDist, numeric));
}
