export type BotState =
    | "waiting"
    | "combat"
    | "counterfire"
    | "retreat"
    | "heal"
    | "gas"
    | "airstrike"
    | "special"
    | "revive"
    | "cover"
    | "regroup"
    | "loot"
    | "break-crate"
    | "hide"
    | "flush"
    | "explore";

export type BotIntentKind =
    | "waiting"
    | "hold-revive"
    | "hold-heal"
    | "continue-special"
    | "special-role"
    | "evade-airstrike"
    | "escape-gas"
    | "post-revive-retreat"
    | "revive"
    | "heal-in-cover"
    | "heal"
    | "urgent-loot"
    | "vault-panel"
    | "urgent-crate"
    | "weapon-search"
    | "duel-throwable"
    | "duel-cover-shot"
    | "tactical-shot"
    | "combat"
    | "counterfire"
    | "flush"
    | "hide"
    | "cover-rescue"
    | "faction-order"
    | "formation"
    | "duel-position"
    | "late-ring"
    | "loot"
    | "break-crate"
    | "regroup"
    | "explore";

/**
 * Coarse priority bands. Utility is only compared inside a band; a higher band
 * always wins unless state commitment is still active and the new intent is not
 * marked critical.
 */
export const IntentTier = {
    idle: 1,
    strategic: 2,
    resource: 3,
    support: 4,
    combat: 5,
    emergency: 6,
    critical: 7,
} as const;

export interface BotIntentCandidate {
    kind: BotIntentKind;
    state: BotState;
    tier: number;
    utility: number;
    /** Stable identity for target-specific commitment, e.g. `loot:123`. */
    targetKey?: string;
    /** Minimum time to keep the intent unless a critical intent appears. */
    commitMs?: number;
    /** Critical intents may interrupt an active commitment immediately. */
    critical?: boolean;
    reason?: string;
}

export interface BotIntentDecision extends BotIntentCandidate {
    selectedAt: number;
    retained: boolean;
}

export interface TacticalDecisionBrainOptions {
    switchMargin?: number;
    defaultCommitMs?: Partial<Record<BotIntentKind, number>>;
}

const DEFAULT_COMMIT_MS: Record<BotIntentKind, number> = {
    waiting: 0,
    "hold-revive": 180,
    "hold-heal": 180,
    "continue-special": 220,
    "special-role": 360,
    "evade-airstrike": 420,
    "escape-gas": 520,
    "post-revive-retreat": 720,
    revive: 520,
    "heal-in-cover": 650,
    heal: 500,
    "urgent-loot": 900,
    "vault-panel": 1050,
    "urgent-crate": 1200,
    "weapon-search": 1650,
    "duel-throwable": 520,
    "duel-cover-shot": 380,
    "tactical-shot": 320,
    combat: 470,
    counterfire: 340,
    flush: 500,
    hide: 720,
    "cover-rescue": 620,
    "faction-order": 700,
    formation: 760,
    "duel-position": 720,
    "late-ring": 800,
    loot: 760,
    "break-crate": 1000,
    regroup: 620,
    explore: 760,
};

const identity = (candidate: BotIntentCandidate): string =>
    `${candidate.kind}|${candidate.targetKey ?? ""}`;

const rank = (candidate: BotIntentCandidate): number =>
    candidate.tier * 10_000 + candidate.utility;

/**
 * Pure high-level intent arbitration with state hysteresis. The old bot used a
 * long if/else chain whose order changed behavior whenever a new branch was
 * inserted. This brain makes the priority explicit and prevents loot/combat/
 * regroup oscillation between adjacent think ticks.
 */
export class TacticalDecisionBrain {
    private readonly switchMargin: number;
    private readonly commitMs: Record<BotIntentKind, number>;
    private current: BotIntentDecision | null = null;
    private lockUntil = 0;

    constructor(options: TacticalDecisionBrainOptions = {}) {
        this.switchMargin = options.switchMargin ?? 18;
        this.commitMs = {
            ...DEFAULT_COMMIT_MS,
            ...(options.defaultCommitMs ?? {}),
        };
    }

    reset(): void {
        this.current = null;
        this.lockUntil = 0;
    }

    currentDecision(): BotIntentDecision | null {
        return this.current ? { ...this.current } : null;
    }

    choose(candidates: readonly BotIntentCandidate[], timestamp: number): BotIntentDecision {
        if (candidates.length === 0) {
            const fallback: BotIntentCandidate = {
                kind: "waiting",
                state: "waiting",
                tier: IntentTier.idle,
                utility: 0,
                reason: "no-candidate",
            };
            return this.accept(fallback, timestamp, false);
        }

        const sorted = [...candidates].sort((a, b) => rank(b) - rank(a));
        const best = sorted[0];
        const currentIdentity = this.current ? identity(this.current) : "";
        const currentCandidate = currentIdentity
            ? sorted.find((candidate) => identity(candidate) === currentIdentity) ?? null
            : null;

        if (this.current && currentCandidate) {
            const bestIsCurrent = identity(best) === currentIdentity;
            if (bestIsCurrent) {
                return this.retain(currentCandidate, timestamp);
            }

            const canHardInterrupt = Boolean(best.critical) || best.tier > currentCandidate.tier;
            if (timestamp < this.lockUntil && !canHardInterrupt) {
                return this.retain(currentCandidate, timestamp);
            }

            if (
                !canHardInterrupt &&
                rank(best) < rank(currentCandidate) + this.switchMargin
            ) {
                return this.retain(currentCandidate, timestamp);
            }
        }

        return this.accept(best, timestamp, false);
    }

    private retain(candidate: BotIntentCandidate, timestamp: number): BotIntentDecision {
        const selectedAt = this.current?.selectedAt ?? timestamp;
        this.current = {
            ...candidate,
            selectedAt,
            retained: true,
        };
        return { ...this.current };
    }

    private accept(
        candidate: BotIntentCandidate,
        timestamp: number,
        retained: boolean,
    ): BotIntentDecision {
        const commitMs = candidate.commitMs ?? this.commitMs[candidate.kind] ?? 0;
        this.current = {
            ...candidate,
            selectedAt: timestamp,
            retained,
        };
        this.lockUntil = timestamp + Math.max(0, commitMs);
        return { ...this.current };
    }
}
