/*
 * Tactical surviv.io bot client for TFAGaming/surviv.io
 *
 * Features:
 * - target selection, leading, weapon switching, strafing and retreating
 * - weighted loot search with inventory/gear awareness
 * - loot-crate detection and melee destruction
 * - bandage/medkit/soda/painkiller decisions with safety checks
 * - gas-circle rotation, door interaction, stuck recovery and team filtering
 * - real bot squads using shared match tokens, roles and a squad blackboard
 * - focus fire, rescue assignments, formation movement and loot reservations
 * - per-map tactical profiles plus runtime analysis of rivers, places and static objects
 * - bridge routing, cover-to-cover movement, event-map loot rules and Cobalt class selection
 * - full 50v50 faction command: front line, bridgeheads, flanks, medics, reserves and fire support
 * - cross-squad enemy sharing, distributed focus fire, large-force spacing and faction-wide rescue
 * - maximum-owned-scope visibility gating: no off-screen entity target lock
 * - bullet-entry trajectory inference, defensive turn and confidence-based counterfire
 * - all-weapon mastery scoring using damage, cadence, spread, range, speed and ammo state
 * - tactical use of explosive map objects and deliberate destruction of weak enemy cover
 * - roof, bush and smoke concealment: ambush use, last-seen tracking and area denial
 * - hidden-enemy flushing by bush destruction, roof-support attacks and controlled blind fire
 * - spatial-grid entity queries, throttled tactical scans and bounded ballistic memory
 * - team-bucketed 50v50 pruning for stable high-bot-count CPU and memory usage
 * - urgency-weighted ballistic reactions, high-DPS counterfire quickswitch and safe stop-to-shoot
 * - definition-driven falloff/obstacle multipliers, damaged-barrel priority and late-ring aggression
 * - faction bridge control, role-priority targeting and ring-edge rotation instead of blind center rushing
 * - Wiki-grounded loot-tier expected value, high-value resource points and spawn-aware opening routes
 * - staged gas-ring control, perk-aware combat, smoke-covered rescue and post-revive extraction
 * - controlled metal ricochet attempts, smoking-barrel kills and late-circle hard-cover positioning
 * - source-aware airdrop/bunker/cache/class-pod scoring with recent destroyed-container attribution
 * - phase-aware adrenaline management, safe soda/painkiller use and boost-driven movement commitment
 * - custom 1v1 duel intelligence: sandbag cover, breakable arena cover, no-loot rules and configurable adrenaline policy
 *
 * Run from server/:
 *   node -r ts-node/register src/smartBot.ts
 */

import assert from "assert";

import { GameObjectDefs } from "../../shared/defs/gameObjectDefs";
import { MapObjectDefs } from "../../shared/defs/mapObjectDefs";
import { EmotesDefs } from "../../shared/defs/gameObjects/emoteDefs";
import { MeleeDefs } from "../../shared/defs/gameObjects/meleeDefs";
import { OutfitDefs } from "../../shared/defs/gameObjects/outfitDefs";
import { UnlockDefs } from "../../shared/defs/gameObjects/unlockDefs";
import { GameConfig, GasMode, TeamMode, type Input } from "../../shared/gameConfig";
import * as net from "../../shared/net/net";
import {
    type ObjectData,
    ObjectType,
    type ObjectsPartialData,
} from "../../shared/net/objectSerializeFns";
import type {
    GasData,
    LocalData,
    LocalDataWithDirty,
    PlayerInfo,
} from "../../shared/net/updateMsg";
import { math } from "../../shared/utils/math";
import { util } from "../../shared/utils/util";
import { v2, type Vec2 } from "../../shared/utils/v2";
import type { FindGameResponse } from "./gameServer";
import { Config as ServerConfig } from "./config";
import {
    MapNavigator,
    type LootSourceContext,
    type MapPhase,
    type MapRuntimeSnapshot,
} from "./bot/mapStrategy";
import {
    FactionCoordinator,
    type FactionDoctrine,
    type FactionDownedReport,
    type FactionOrder,
} from "./bot/factionStrategy";
import {
    chooseGrenade,
    normalizeSpecialFactionRole,
    planLeaderFlare,
    shouldSoundBugle,
    specialRoleLootModifier,
    specialRoleProfile,
    specialRoleRescueMultiplier,
    specialRoleTargetModifier,
    specialRoleWeaponModifier,
    type SpecialFactionRole,
} from "./bot/specialRoleStrategy";
import {
    BallisticInferenceEngine,
    estimateShooterSearchPoint,
    maxOwnedScope,
    pointInsideViewport,
    scoreWeaponMastery,
    type WeaponMasteryDef,
    viewportForMaxScope,
    type BallisticThreat,
    type ViewportBounds,
} from "./bot/combatIntelligence";
import { SpatialGrid } from "./bot/SpatialGrid";
import { sanitizeMouseDistance } from "./bot/inputSafety";
import {
    angularDistance,
    predictTrackedAimDirection,
    rotateDirectionTowards,
    shouldDelayGunfire,
} from "./bot/aimControl";
import {
    isFreshCombatObservation,
    shouldPullTrigger,
    shouldStopForPrecisionShot,
} from "./bot/combatExecution";
import {
    isSafeContainerEntryBlocker,
    shippingContainerRoute,
} from "./bot/containerNavigation";
import { assessHealSafety, type HealSafetyDecision } from "./bot/healSafety";
import {
    isInsideGasCircle,
    selectGasEscapeTarget,
    type GasEscapeCircle,
} from "./bot/gasEscape";
import { SystemCpuMonitor, cpuThrottleScale, normalizeCpuLimits } from "./utils/systemCpu";
import { movementInputFromDirection, stabilizeMovementDirection } from "./bot/movementInput";
import {
    closeRangeCombatDirection,
    coverGeometry,
    nextPeekPhase,
    obstacleBlocksBody,
    predictInterceptPoint,
} from "./bot/combatTactics";
import { interactionApproachPlan } from "./bot/interactionGeometry";
import {
    adrenalineMovementPlan,
    chooseAdrenalineConsumable as chooseAdrenalineItem,
    clampAdrenaline,
    desiredAdrenalineLevel,
    type AdrenalineMovementPurpose,
} from "./bot/adrenalineStrategy";
import {
    ConcealmentTracker,
    chooseHideZone,
    estimateDefinitionRadius,
    hiddenContactAimPoint,
    pointInsideConcealment,
    type ConcealmentZone,
    type HiddenContact,
    type HideChoice,
} from "./bot/concealmentIntelligence";
import {
    detectDuelMode,
    duelBehaviorProfile,
    duelBreakableMaterial,
    duelMovementDirection,
    duelFlankPoint,
    duelSearchDirection,
    inferDuelOpponentSpawn,
    isDuelSandbagType,
    normalizeDuelAdrenalinePolicy,
    normalizeDuelModeSetting,
    sandbagCoverPoint,
    scoreDuelBreakable,
    scoreSandbagCover,
    type DuelAdrenalinePolicy,
    type DuelModeSetting,
} from "./bot/duelStrategy";
import { ModeStrategy } from "./bot/modeStrategy";
import {
    lootApproachDistance,
    lootBreakableProfile,
    lootPickupDistance,
    meleeBreakDistance,
    resourceBreakPlan,
} from "./bot/lootStrategy";
import {
    beginOrExtendOpeningResourceSweep,
    emptyOpeningResourceSweep,
    openingResourceSweepActive,
    openingResourceSweepContains,
    openingResourceSweepScoreBonus,
    type OpeningResourceSweep,
} from "./bot/resourceSweep";
import {
    IntentTier,
    TacticalDecisionBrain,
    type BotIntentCandidate,
    type BotIntentKind,
    type BotState,
} from "./bot/decisionBrain";
import {
    planLocalSteering,
    planStuckRecovery,
    type NavigationBlocker,
} from "./bot/navigationController";
import {
    ammoTypeForRequestEmote,
    canDropRequestedAmmo,
    decideCrateThreat,
    INTEGRATED_MAX_RESOURCE_HITS,
    UNARMED_PRIORITY_MULTIPLIER,
    integratedWeaponTierScore,
    isUtilityOnlyWeapon,
    isVaultControlPanel,
    predictedAmmoDropAmount,
    shouldHandleGeneralFlare,
} from "./bot/integratedLogicSpec";
import {
    emptyFlareDropDecision,
    factionUnarmedCombatPolicy,
    lootSourceAssociationRadius,
    lootSourceMemoryMs,
    type EmptyFlareDropState,
} from "./bot/resourceCombatPolicy";

type DifficultyName = "normal" | "hard" | "pro";
type BotRole = "leader" | "assault" | "support" | "scout";
type AnyDef = Record<string, any>;
type AnyObjectData = Record<string, any>;

interface DifficultyProfile {
    thinkIntervalMs: number;
    reactionMs: number;
    aimJitterRad: number;
    leadFactor: number;
    targetMemoryMs: number;
    combatScanRange: number;
    shootConfidence: number;
    strafePeriodMs: number;
    retreatHealth: number;
    healEnemyRange: number;
}

interface Config {
    address: string;
    region: string;
    gameModeIdx: number;
    botCount: number;
    teamSize: number;
    autoFill: boolean;
    joinDelay: number;
    tickMs: number;
    cpuSoftLimit: number;
    cpuHardLimit: number;
    difficulty: DifficultyName;
    debug: boolean;
    lootScanRange: number;
    crateScanRange: number;
    cohesionRadius: number;
    regroupDistance: number;
    reviveEnemyRange: number;
    sharedTargetMemoryMs: number;
    reservationMs: number;
    mapAi: boolean;
    mapDebug: boolean;
    factionAi: boolean;
    factionDebug: boolean;
    factionFrontWidth: number;
    factionOrderMs: number;
    factionReportMs: number;
    factionRescueRange: number;
    factionForceMode: boolean;
    combatIntelligence: boolean;
    scopeOnlyTargets: boolean;
    projectilePrediction: boolean;
    environmentalTactics: boolean;
    suppressiveCounterfire: boolean;
    concealmentTactics: boolean;
    blindFireHiddenZones: boolean;
    concealmentDebug: boolean;
    combatDebug: boolean;
    duelMode: DuelModeSetting;
    duelAdrenalinePolicy: DuelAdrenalinePolicy;
    duelAllowThrowables: boolean;
    duelDebug: boolean;
    cratePattern: RegExp;
}

interface GameObject {
    __id: number;
    __type: ObjectType;
    data: AnyObjectData;
}

interface PlayerMemory {
    pos: Vec2;
    velocity: Vec2;
    acceleration: Vec2;
    updatedAt: number;
    seenAt: number;
}

interface CombatCoverChoice {
    obstacle: GameObject;
    anchor: Vec2;
    leftPeek: Vec2;
    rightPeek: Vec2;
    score: number;
}

interface TargetChoice {
    object: GameObject;
    distance: number;
    score: number;
    visible: boolean;
    onScreen: boolean;
}

interface TacticalObjectShot {
    object: GameObject;
    aimPos: Vec2;
    distance: number;
    score: number;
    kind: "explosive" | "cover" | "ricochet";
    enemyId: number;
    enemyPos: Vec2;
    safeRadius: number;
}

interface PerkAdaptation {
    myPerks: ReadonlySet<string>;
    enemyPerks: ReadonlySet<string>;
    enemyHasFlak: boolean;
    enemyHasExplosiveRounds: boolean;
    myHasWindwalk: boolean;
    myHasFlak: boolean;
    myHasExplosiveRounds: boolean;
}

interface HiddenAreaAttack {
    contact: HiddenContact;
    zone: ConcealmentZone;
    aimPos: Vec2;
    distance: number;
    score: number;
    mode: "destroy-bush" | "break-roof-support" | "blind-fire";
    targetObject: GameObject | null;
}

interface LootChoice {
    object: GameObject;
    distance: number;
    score: number;
    inOpeningSweep?: boolean;
}

interface RecentLootSource {
    pos: Vec2;
    objectType: string;
    expiresAt: number;
}

interface CrateChoice {
    object: GameObject;
    distance: number;
    score: number;
    estimatedHits: number;
    expectedValue: number;
    searchBand: "near" | "mid" | "far";
    inOpeningSweep?: boolean;
}

interface MovementCommand {
    up: boolean;
    down: boolean;
    left: boolean;
    right: boolean;
}

interface DecisionOutput {
    movement: MovementCommand;
    aimDir: Vec2;
    mouseLen: number;
    shootStart: boolean;
    shootHold: boolean;
    inputs: Input[];
    useItem: string;
}

interface PendingSpecialAction {
    kind: "flare" | "bugle" | "throw";
    weaponType: string;
    target: Vec2;
    createdAt: number;
    expiresAt: number;
}

interface NearbyRoleStats {
    allies: number;
    enemies: number;
    alliesUnderFire: number;
    injuredAllies: number;
}

interface SpecialRoleMission {
    target: Vec2;
    holdRadius: number;
    utility: number;
    reason: string;
}

interface SquadMemberSnapshot {
    botId: number;
    playerId: number;
    role: BotRole;
    pos: Vec2;
    dir: Vec2;
    health: number;
    downed: boolean;
    dead: boolean;
    underFire: boolean;
    state: BotState;
    updatedAt: number;
}

interface EnemyReport {
    reporterBotId: number;
    targetId: number;
    pos: Vec2;
    score: number;
    distance: number;
    visible: boolean;
    updatedAt: number;
}

interface DownedReport {
    playerId: number;
    pos: Vec2;
    outsideGas: boolean;
    enemyDistance: number;
    updatedAt: number;
}

interface RescueAssignment {
    targetPlayerId: number;
    targetPos: Vec2;
    rescuerBotId: number;
    enemyDistance: number;
    outsideGas: boolean;
}

interface Reservation {
    botId: number;
    score: number;
    expiresAt: number;
}

interface AmmoNeedReport {
    key: string;
    requesterBotId: number;
    requesterPlayerId: number;
    ammoType: string;
    pos: Vec2;
    human: boolean;
    updatedAt: number;
}

interface AmmoShareAssignment extends AmmoNeedReport {
    distance: number;
}

interface VaultPanelChoice {
    object: GameObject;
    distance: number;
    score: number;
}

interface AirdropTarget {
    object: GameObject;
    distance: number;
    landed: boolean;
    military: boolean;
    friendlySide: boolean;
}

interface ContainerRoute {
    building: GameObject;
    entranceOutside: Vec2;
    entranceInside: Vec2;
    botInside: boolean;
    targetInside: boolean;
}

const DIFFICULTIES: Record<DifficultyName, DifficultyProfile> = {
    normal: {
        thinkIntervalMs: 100,
        reactionMs: 150,
        aimJitterRad: 0.046,
        leadFactor: 0.86,
        targetMemoryMs: 1250,
        combatScanRange: 76,
        shootConfidence: 0.87,
        strafePeriodMs: 620,
        retreatHealth: 32,
        healEnemyRange: 36,
    },
    hard: {
        thinkIntervalMs: 60,
        reactionMs: 75,
        aimJitterRad: 0.018,
        leadFactor: 1.01,
        targetMemoryMs: 1750,
        combatScanRange: 104,
        shootConfidence: 0.965,
        strafePeriodMs: 410,
        retreatHealth: 40,
        healEnemyRange: 46,
    },
    pro: {
        thinkIntervalMs: 36,
        reactionMs: 35,
        aimJitterRad: 0.006,
        leadFactor: 1.12,
        targetMemoryMs: 2400,
        combatScanRange: 126,
        shootConfidence: 0.993,
        strafePeriodMs: 285,
        retreatHealth: 47,
        healEnemyRange: 54,
    },
};

const envNumber = (name: string, fallback: number, min = -Infinity, max = Infinity): number => {
    const parsed = Number(process.env[name]);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, parsed));
};

const normalizeDifficultyName = (value: unknown): DifficultyName => {
    const normalized = String(value ?? "normal").toLowerCase();
    return normalized === "hard" || normalized === "pro" ? normalized : "normal";
};

const difficultyFromEnv = (): DifficultyName =>
    normalizeDifficultyName(process.env.BOT_DIFFICULTY);

const configuredBotDifficulties = (() => {
    const raw = process.env.BOT_DIFFICULTIES;
    if (!raw) return [] as DifficultyName[];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
            ? parsed.map(normalizeDifficultyName)
            : [];
    } catch {
        return raw.split(",").map(normalizeDifficultyName);
    }
})();

const difficultyForSlot = (slot: number): DifficultyName =>
    configuredBotDifficulties[slot] ?? difficultyFromEnv();

const customBotName = (process.env.BOT_NAME ?? "").trim().slice(0, 16);
const forcedFactionTeamIds = (() => {
    const raw = process.env.BOT_FORCED_TEAM_IDS;
    if (!raw) return [] as number[];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
            ? parsed.map((value) => Math.max(0, Math.trunc(Number(value) || 0)))
            : [];
    } catch {
        return raw
            .split(",")
            .map((value) => Math.max(0, Math.trunc(Number(value) || 0)));
    }
})();
const configuredGameModeIdx = envNumber("BOT_GAME_MODE", 0, 0, 255);
const configuredPlaylist = ServerConfig.modes[configuredGameModeIdx];
const explicitTeamSize = Number(process.env.BOT_TEAM_SIZE);
const inferredTeamSize = configuredPlaylist?.mapName === "duel"
    ? TeamMode.Solo
    : configuredPlaylist?.teamMode ?? TeamMode.Solo;
const resolvedTeamSize = [TeamMode.Solo, TeamMode.Duo, TeamMode.Squad].includes(explicitTeamSize as TeamMode)
    ? explicitTeamSize
    : inferredTeamSize;

const config: Config = {
    address: process.env.BOT_SERVER ?? "http://127.0.0.1:8001",
    region: process.env.BOT_REGION ?? "local",
    gameModeIdx: configuredGameModeIdx,
    botCount: envNumber("BOT_COUNT", 8, 1, 200),
    teamSize: resolvedTeamSize,
    autoFill: process.env.BOT_AUTOFILL === "1" || process.env.BOT_AUTOFILL === "true",
    joinDelay: envNumber("BOT_JOIN_DELAY", 120, 0, 5000),
    tickMs: envNumber("BOT_TICK_MS", 30, 20, 250),
    cpuSoftLimit: envNumber("BOT_CPU_SOFT_LIMIT", 70, 25, 92),
    cpuHardLimit: envNumber("BOT_CPU_HARD_LIMIT", 80, 45, 95),
    difficulty: difficultyFromEnv(),
    debug: process.env.BOT_DEBUG === "1" || process.env.BOT_DEBUG === "true",
    lootScanRange: envNumber("BOT_LOOT_RANGE", 55, 10, 160),
    crateScanRange: envNumber("BOT_CRATE_RANGE", 42, 8, 120),
    cohesionRadius: envNumber("BOT_COHESION_RADIUS", 13, 5, 40),
    regroupDistance: envNumber("BOT_REGROUP_DISTANCE", 23, 8, 80),
    reviveEnemyRange: envNumber("BOT_REVIVE_ENEMY_RANGE", 19, 6, 60),
    sharedTargetMemoryMs: envNumber("BOT_SHARED_TARGET_MS", 1800, 300, 6000),
    reservationMs: envNumber("BOT_RESERVATION_MS", 2200, 400, 10000),
    mapAi: process.env.BOT_MAP_AI !== "0" && process.env.BOT_MAP_AI !== "false",
    mapDebug: process.env.BOT_MAP_DEBUG === "1" || process.env.BOT_MAP_DEBUG === "true",
    factionAi: process.env.BOT_FACTION_AI !== "0" && process.env.BOT_FACTION_AI !== "false",
    factionDebug:
        process.env.BOT_FACTION_DEBUG === "1" || process.env.BOT_FACTION_DEBUG === "true",
    factionFrontWidth: envNumber("BOT_FACTION_FRONT_WIDTH", 66, 24, 180),
    factionOrderMs: envNumber("BOT_FACTION_ORDER_MS", 650, 250, 2500),
    factionReportMs: envNumber("BOT_FACTION_REPORT_MS", 2400, 700, 7000),
    factionRescueRange: envNumber("BOT_FACTION_RESCUE_RANGE", 82, 20, 180),
    factionForceMode:
        process.env.BOT_FACTION_FORCE === "1" || process.env.BOT_FACTION_FORCE === "true",
    combatIntelligence:
        process.env.BOT_COMBAT_INTELLIGENCE !== "0" && process.env.BOT_COMBAT_INTELLIGENCE !== "false",
    scopeOnlyTargets:
        process.env.BOT_SCOPE_ONLY_TARGETS !== "0" && process.env.BOT_SCOPE_ONLY_TARGETS !== "false",
    projectilePrediction:
        process.env.BOT_PROJECTILE_PREDICTION !== "0" && process.env.BOT_PROJECTILE_PREDICTION !== "false",
    environmentalTactics:
        process.env.BOT_ENVIRONMENT_TACTICS !== "0" && process.env.BOT_ENVIRONMENT_TACTICS !== "false",
    suppressiveCounterfire:
        process.env.BOT_SUPPRESSIVE_COUNTERFIRE !== "0" && process.env.BOT_SUPPRESSIVE_COUNTERFIRE !== "false",
    concealmentTactics:
        process.env.BOT_CONCEALMENT_TACTICS !== "0" && process.env.BOT_CONCEALMENT_TACTICS !== "false",
    blindFireHiddenZones:
        process.env.BOT_BLIND_FIRE_HIDDEN !== "0" && process.env.BOT_BLIND_FIRE_HIDDEN !== "false",
    concealmentDebug:
        process.env.BOT_CONCEALMENT_DEBUG === "1" || process.env.BOT_CONCEALMENT_DEBUG === "true",
    combatDebug:
        process.env.BOT_COMBAT_DEBUG === "1" || process.env.BOT_COMBAT_DEBUG === "true",
    duelMode: normalizeDuelModeSetting(process.env.BOT_DUEL_MODE),
    duelAdrenalinePolicy: normalizeDuelAdrenalinePolicy(
        process.env.BOT_DUEL_ADRENALINE_POLICY,
        process.env.BOT_DUEL_ADRENALINE_PROHIBITED === "1" ||
            process.env.BOT_DUEL_ADRENALINE_PROHIBITED === "true",
    ),
    duelAllowThrowables:
        process.env.BOT_DUEL_THROWABLES !== "0" && process.env.BOT_DUEL_THROWABLES !== "false",
    duelDebug: process.env.BOT_DUEL_DEBUG === "1" || process.env.BOT_DUEL_DEBUG === "true",
    cratePattern: new RegExp(
        process.env.BOT_CRATE_PATTERN ??
            "(?:crate|chest|case|box|cache|locker|container|supply|loot)",
        "i",
    ),
};

const factionCoordinator = new FactionCoordinator({
    enabled: config.factionAi,
    debug: config.factionDebug || config.debug,
    orderRefreshMs: config.factionOrderMs,
    reportMemoryMs: config.factionReportMs,
    frontWidth: config.factionFrontWidth,
    rescueRange: config.factionRescueRange,
});

const outfits = Object.keys(OutfitDefs).filter((type) =>
    UnlockDefs.unlock_default.unlocks.includes(type),
);
const emotes = Object.keys(EmotesDefs).filter((type) =>
    UnlockDefs.unlock_default.unlocks.includes(type),
);
const melees = Object.keys(MeleeDefs).filter((type) =>
    UnlockDefs.unlock_default.unlocks.includes(type),
);

const EMPTY_MOVEMENT = (): MovementCommand => ({
    up: false,
    down: false,
    left: false,
    right: false,
});

const now = (): number => Date.now();
const clamp = (value: number, min: number, max: number): number =>
    Math.max(min, Math.min(max, value));
const effectiveCombatRetreatHealth = (
    base: number,
    specialRole: SpecialFactionRole,
    phase: MapPhase,
): number => (phase === "final" || specialRole === "last_man" ? Math.min(base, 30) : base);
const sqr = (value: number): number => value * value;
const lengthSq = (value: Vec2): number => sqr(value.x) + sqr(value.y);
const length = (value: Vec2): number => Math.sqrt(lengthSq(value));
const distanceSq = (a: Vec2, b: Vec2): number => sqr(a.x - b.x) + sqr(a.y - b.y);
const distance = (a: Vec2, b: Vec2): number => Math.sqrt(distanceSq(a, b));
const add = (a: Vec2, b: Vec2): Vec2 => v2.create(a.x + b.x, a.y + b.y);
const sub = (a: Vec2, b: Vec2): Vec2 => v2.create(a.x - b.x, a.y - b.y);
const mul = (a: Vec2, scalar: number): Vec2 => v2.create(a.x * scalar, a.y * scalar);
const dot = (a: Vec2, b: Vec2): number => a.x * b.x + a.y * b.y;
const normalize = (value: Vec2, fallback = v2.create(1, 0)): Vec2 => {
    const len = length(value);
    return len > 0.0001 ? v2.create(value.x / len, value.y / len) : fallback;
};
const perpendicular = (value: Vec2): Vec2 => v2.create(-value.y, value.x);
const lerp = (a: Vec2, b: Vec2, t: number): Vec2 =>
    v2.create(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
const randomAngle = (): number => util.random(-Math.PI, Math.PI);
const fromAngle = (angle: number): Vec2 => v2.create(Math.cos(angle), Math.sin(angle));
const angleOf = (direction: Vec2): number => Math.atan2(direction.y, direction.x);
const jitterDirection = (direction: Vec2, radians: number): Vec2 =>
    fromAngle(angleOf(direction) + util.random(-radians, radians));

const segmentPointDistance = (a: Vec2, b: Vec2, point: Vec2): number => {
    const ab = sub(b, a);
    const denom = lengthSq(ab);
    if (denom < 0.0001) return distance(a, point);
    const t = clamp(dot(sub(point, a), ab) / denom, 0, 1);
    return distance(add(a, mul(ab, t)), point);
};

const inputForSlot = (slot: number): Input | null => {
    switch (slot) {
        case GameConfig.WeaponSlot.Primary:
            return GameConfig.Input.EquipPrimary;
        case GameConfig.WeaponSlot.Secondary:
            return GameConfig.Input.EquipSecondary;
        case GameConfig.WeaponSlot.Melee:
            return GameConfig.Input.EquipMelee;
        case GameConfig.WeaponSlot.Throwable:
            return GameConfig.Input.EquipThrowable;
        default:
            return null;
    }
};

const gameDef = (type: string): AnyDef | undefined => GameObjectDefs[type] as AnyDef | undefined;

const getDefLevel = (type: unknown): number => {
    const normalized = String(type ?? "");
    const def = gameDef(normalized);
    if (typeof def?.level === "number") return def.level;
    const match = normalized.match(/(?:0|_|-)?([1-9])$/);
    return match ? Number(match[1]) : 0;
};

const getBulletDef = (gunType: string): AnyDef | undefined => {
    const gun = gameDef(gunType);
    return gun?.bulletType ? gameDef(gun.bulletType) : undefined;
};

const gunDamage = (gunType: string): number => {
    const gun = gameDef(gunType);
    const bullet = getBulletDef(gunType);
    const raw = Number(bullet?.damage ?? bullet?.damageMin ?? 20);
    return raw * Math.max(1, Number(gun?.bulletCount ?? 1));
};

const gunSpeed = (gunType: string): number => {
    const bullet = getBulletDef(gunType);
    return Math.max(20, Number(bullet?.speed ?? bullet?.velocity ?? 90));
};

const gunRange = (gunType: string): number => {
    const gun = gameDef(gunType);
    const bullet = getBulletDef(gunType);
    const explicit = Number(bullet?.distance ?? bullet?.range ?? gun?.range ?? 0);
    if (explicit > 0) return explicit;
    const speed = gunSpeed(gunType);
    const lifetime = Number(bullet?.maxDistanceTime ?? bullet?.lifetime ?? 0.85);
    return clamp(speed * lifetime, 18, 150);
};

const gunScore = (gunType: string, desiredDistance = 35): number => {
    const gun = gameDef(gunType);
    if (!gun || gun.type !== "gun") return -1000;
    const damage = gunDamage(gunType);
    const fireDelay = Math.max(0.035, Number(gun.fireDelay ?? 0.25));
    const dps = damage / fireDelay;
    const spread = Number(gun.shotSpread ?? 5) + Number(gun.moveSpread ?? 5) * 0.35;
    const range = gunRange(gunType);
    const rangeFit = 1 - clamp(Math.abs(range - desiredDistance * 1.45) / 130, 0, 0.75);
    const quality = Number(gun.quality ?? 0);
    const launcherPenalty = gun.isLauncher ? 22 : 0;
    const tierScore = integratedWeaponTierScore(gunType, String(gun.name ?? ""));
    const utilityPenalty = isUtilityOnlyWeapon(gunType, String(gun.name ?? "")) ? 70 : 0;
    return (
        dps * 0.08 +
        damage * 0.6 +
        range * 0.22 +
        rangeFit * 30 -
        spread * 1.1 +
        quality * 3 -
        launcherPenalty +
        tierScore * 0.55 -
        utilityPenalty
    );
};

const meleeScore = (type: string): number => {
    const def = gameDef(type);
    if (!def || def.type !== "melee") return -1000;
    return Number(def.obstacleDamage ?? def.damage ?? 20) * 1.3 + Number(def.damage ?? 20);
};

class ObjectPool {
    readonly idToObj: Record<number, GameObject> = {};

    getObjById(id: number): GameObject | undefined {
        return this.idToObj[id];
    }

    getTypeById(id: number, stream: net.BitStream): ObjectType {
        const object = this.getObjById(id);
        if (!object) {
            if (config.debug) {
                console.error("[bot] getTypeById missing object", {
                    id,
                    knownIds: Object.keys(this.idToObj).length,
                    stream: stream._view._view,
                });
            }
            return ObjectType.Invalid;
        }
        return object.__type;
    }

    updateObjFull<Type extends ObjectType>(
        type: Type,
        id: number,
        data: ObjectData<Type>,
    ): GameObject {
        let object = this.getObjById(id);
        if (!object) {
            object = { __id: id, __type: type, data: {} };
            this.idToObj[id] = object;
        }
        object.__type = type;
        object.data = { ...object.data, ...(data as AnyObjectData) };
        delete object.data.partialStream;
        delete object.data.fullStream;
        return object;
    }

    updateObjPart<Type extends ObjectType>(
        id: number,
        data: ObjectsPartialData[Type],
    ): void {
        const object = this.getObjById(id);
        if (!object) {
            if (config.debug) console.warn("[bot] partial update for missing object", id);
            return;
        }
        // Important: copy the value of each field. The original stress test copied
        // the entire `data` object into every field, corrupting pos/dir/scale.
        Object.assign(object.data, data as AnyObjectData);
        delete object.data.partialStream;
    }

    deleteObj(id: number): void {
        delete this.idToObj[id];
    }

    values(type?: ObjectType): GameObject[] {
        const values = Object.values(this.idToObj);
        return type === undefined ? values : values.filter((obj) => obj.__type === type);
    }
}


class SquadCoordinator {
    readonly id: number;
    readonly expectedSize: number;

    private readonly members = new Map<number, SquadMemberSnapshot>();
    private readonly enemyReports = new Map<number, Map<number, EnemyReport>>();
    private readonly downedReports = new Map<number, DownedReport>();
    private readonly lootReservations = new Map<number, Reservation>();
    private readonly crateReservations = new Map<number, Reservation>();
    private readonly ammoNeeds = new Map<string, AmmoNeedReport>();
    private readonly ammoShareReservations = new Map<string, Reservation>();

    private currentTargetId = 0;
    private targetLockUntil = 0;

    constructor(id: number, expectedSize: number) {
        this.id = id;
        this.expectedSize = expectedSize;
    }

    roleForSlot(slot: number): BotRole {
        if (slot === 0) return "leader";
        if (this.expectedSize === 2) return "support";
        if (slot === 1) return "assault";
        if (slot === 2) return "support";
        return "scout";
    }

    updateMember(snapshot: SquadMemberSnapshot): void {
        this.members.set(snapshot.botId, {
            ...snapshot,
            pos: v2.create(snapshot.pos.x, snapshot.pos.y),
            dir: v2.create(snapshot.dir.x, snapshot.dir.y),
        });
    }

    removeMember(botId: number): void {
        this.members.delete(botId);
        for (const [id, reservation] of this.lootReservations) {
            if (reservation.botId === botId) this.lootReservations.delete(id);
        }
        for (const [id, reservation] of this.crateReservations) {
            if (reservation.botId === botId) this.crateReservations.delete(id);
        }
        for (const reports of this.enemyReports.values()) reports.delete(botId);
        this.ammoNeeds.delete(`bot:${botId}`);
        for (const [key, reservation] of this.ammoShareReservations) {
            if (reservation.botId === botId) this.ammoShareReservations.delete(key);
        }
    }

    private activeMembers(timestamp: number): SquadMemberSnapshot[] {
        return [...this.members.values()].filter(
            (member) => timestamp - member.updatedAt <= 1800 && !member.dead,
        );
    }

    private getLeader(timestamp: number): SquadMemberSnapshot | null {
        const active = this.activeMembers(timestamp).filter((member) => !member.downed);
        return (
            active.find((member) => member.role === "leader") ??
            active.sort((a, b) => a.botId - b.botId)[0] ??
            null
        );
    }

    getFormationTarget(botId: number, timestamp: number): Vec2 | null {
        const member = this.members.get(botId);
        const leader = this.getLeader(timestamp);
        if (!member || !leader || member.botId === leader.botId) return null;

        const forward = lengthSq(leader.dir) > 0.05 ? normalize(leader.dir) : v2.create(1, 0);
        const side = perpendicular(forward);
        let forwardOffset = -2.5;
        let sideOffset = 0;

        switch (member.role) {
            case "assault":
                forwardOffset = 2.5;
                sideOffset = 3.4;
                break;
            case "support":
                forwardOffset = -3.4;
                sideOffset = -2.8;
                break;
            case "scout":
                forwardOffset = 5.2;
                sideOffset = -3.8;
                break;
            default:
                break;
        }

        if (this.expectedSize === 2) {
            forwardOffset = -2.8;
            sideOffset = -2.2;
        }

        return add(leader.pos, add(mul(forward, forwardOffset), mul(side, sideOffset)));
    }

    getNearestLivingMember(botId: number, timestamp: number): SquadMemberSnapshot | null {
        const self = this.members.get(botId);
        if (!self) return null;
        let best: SquadMemberSnapshot | null = null;
        let bestDistance = Infinity;
        for (const member of this.activeMembers(timestamp)) {
            if (member.botId === botId || member.downed) continue;
            const dist = distance(self.pos, member.pos);
            if (dist < bestDistance) {
                best = member;
                bestDistance = dist;
            }
        }
        return best;
    }

    reportEnemy(report: EnemyReport): void {
        let reports = this.enemyReports.get(report.targetId);
        if (!reports) {
            reports = new Map<number, EnemyReport>();
            this.enemyReports.set(report.targetId, reports);
        }
        reports.set(report.reporterBotId, {
            ...report,
            pos: v2.create(report.pos.x, report.pos.y),
        });
    }

    getSharedTargetId(timestamp: number): number {
        for (const [targetId, reports] of this.enemyReports) {
            for (const [botId, report] of reports) {
                if (timestamp - report.updatedAt > config.sharedTargetMemoryMs) reports.delete(botId);
            }
            if (reports.size === 0) this.enemyReports.delete(targetId);
        }

        if (
            this.currentTargetId &&
            timestamp < this.targetLockUntil &&
            this.enemyReports.has(this.currentTargetId)
        ) {
            return this.currentTargetId;
        }

        let bestTarget = 0;
        let bestScore = -Infinity;
        for (const [targetId, reports] of this.enemyReports) {
            let score = 0;
            let reporters = 0;
            let visibleReports = 0;
            for (const report of reports.values()) {
                score = Math.max(score, report.score);
                reporters += 1;
                if (report.visible) visibleReports += 1;
            }
            score += Math.max(0, reporters - 1) * 24 + visibleReports * 10;
            if (score > bestScore) {
                bestScore = score;
                bestTarget = targetId;
            }
        }

        this.currentTargetId = bestTarget;
        this.targetLockUntil = bestTarget ? timestamp + 900 : 0;
        return bestTarget;
    }

    private reserve(
        reservations: Map<number, Reservation>,
        objectId: number,
        botId: number,
        score: number,
        timestamp: number,
    ): boolean {
        const current = reservations.get(objectId);
        if (
            !current ||
            current.expiresAt <= timestamp ||
            current.botId === botId ||
            score > current.score + 45
        ) {
            reservations.set(objectId, {
                botId,
                score,
                expiresAt: timestamp + config.reservationMs,
            });
            return true;
        }
        return false;
    }

    reserveLoot(objectId: number, botId: number, score: number, timestamp: number): boolean {
        return this.reserve(this.lootReservations, objectId, botId, score, timestamp);
    }

    reserveCrate(objectId: number, botId: number, score: number, timestamp: number): boolean {
        return this.reserve(this.crateReservations, objectId, botId, score, timestamp);
    }

    releaseLoot(objectId: number, botId: number): void {
        if (this.lootReservations.get(objectId)?.botId === botId) {
            this.lootReservations.delete(objectId);
        }
    }

    releaseCrate(objectId: number, botId: number): void {
        if (this.crateReservations.get(objectId)?.botId === botId) {
            this.crateReservations.delete(objectId);
        }
    }

    reportBotAmmoNeed(
        botId: number,
        playerId: number,
        ammoType: string | null,
        pos: Vec2,
        timestamp: number,
    ): void {
        const key = `bot:${botId}`;
        if (!ammoType) {
            this.ammoNeeds.delete(key);
            this.ammoShareReservations.delete(key);
            return;
        }
        this.ammoNeeds.set(key, {
            key,
            requesterBotId: botId,
            requesterPlayerId: playerId,
            ammoType,
            pos: v2.create(pos.x, pos.y),
            human: false,
            updatedAt: timestamp,
        });
    }

    reportHumanAmmoRequest(
        playerId: number,
        ammoType: string,
        pos: Vec2,
        timestamp: number,
    ): void {
        const key = `human:${playerId}:${ammoType}`;
        this.ammoNeeds.set(key, {
            key,
            requesterBotId: 0,
            requesterPlayerId: playerId,
            ammoType,
            pos: v2.create(pos.x, pos.y),
            human: true,
            updatedAt: timestamp,
        });
    }

    claimAmmoShare(
        donorBotId: number,
        donorPos: Vec2,
        availableAmmoTypes: ReadonlySet<string>,
        timestamp: number,
        allowMultipleHumanDonors: boolean,
        excludedKeys: ReadonlySet<string> = new Set<string>(),
    ): AmmoShareAssignment | null {
        for (const [key, report] of this.ammoNeeds) {
            const maxAge = report.human ? 6500 : 1800;
            if (timestamp - report.updatedAt > maxAge) {
                this.ammoNeeds.delete(key);
                this.ammoShareReservations.delete(key);
            }
        }
        for (const [key, reservation] of this.ammoShareReservations) {
            if (reservation.expiresAt <= timestamp) this.ammoShareReservations.delete(key);
        }

        let best: AmmoShareAssignment | null = null;
        let bestScore = -Infinity;
        for (const report of this.ammoNeeds.values()) {
            if (excludedKeys.has(report.key)) continue;
            if (report.requesterBotId === donorBotId) continue;
            if (!availableAmmoTypes.has(report.ammoType)) continue;
            const dist = distance(donorPos, report.pos);
            if (dist > 36) continue;
            const reservation = this.ammoShareReservations.get(report.key);
            const multipleAllowed = report.human && allowMultipleHumanDonors;
            if (reservation && reservation.botId !== donorBotId && !multipleAllowed) continue;
            const score = (report.human ? 240 : 170) - dist * 2.4 +
                (timestamp - report.updatedAt < 900 ? 35 : 0);
            if (score > bestScore) {
                bestScore = score;
                best = { ...report, pos: v2.create(report.pos.x, report.pos.y), distance: dist };
            }
        }

        if (best && !(best.human && allowMultipleHumanDonors)) {
            this.ammoShareReservations.set(best.key, {
                botId: donorBotId,
                score: bestScore,
                expiresAt: timestamp + 1800,
            });
        }
        return best;
    }

    releaseAmmoShare(key: string, donorBotId: number): void {
        if (this.ammoShareReservations.get(key)?.botId === donorBotId) {
            this.ammoShareReservations.delete(key);
        }
    }

    reportDowned(reports: DownedReport[], timestamp: number): void {
        for (const report of reports) {
            const previous = this.downedReports.get(report.playerId);
            this.downedReports.set(report.playerId, {
                ...report,
                pos: v2.create(report.pos.x, report.pos.y),
                updatedAt: timestamp,
                enemyDistance: Math.min(previous?.enemyDistance ?? Infinity, report.enemyDistance),
            });
        }
        for (const [playerId, report] of this.downedReports) {
            if (timestamp - report.updatedAt > 1000) this.downedReports.delete(playerId);
        }
    }

    private computeRescueAssignments(timestamp: number): RescueAssignment[] {
        const members = this.activeMembers(timestamp).filter(
            (member) => !member.downed && member.health > 16,
        );
        const targets = [...this.downedReports.values()].sort((a, b) => {
            const priorityA = (a.outsideGas ? 30 : 0) + clamp(a.enemyDistance, 0, 60) * 0.4;
            const priorityB = (b.outsideGas ? 30 : 0) + clamp(b.enemyDistance, 0, 60) * 0.4;
            return priorityB - priorityA;
        });
        const usedBots = new Set<number>();
        const assignments: RescueAssignment[] = [];

        for (const target of targets) {
            let best: SquadMemberSnapshot | null = null;
            let bestCost = Infinity;
            for (const member of members) {
                if (usedBots.has(member.botId) || member.playerId === target.playerId) continue;
                let cost = distance(member.pos, target.pos);
                if (member.role === "support") cost -= 6;
                if (member.role === "leader") cost += 3;
                if (member.role === "scout") cost += 1.5;
                if (member.health < 45) cost += 12;
                if (member.underFire) cost += 18;
                if (cost < bestCost) {
                    best = member;
                    bestCost = cost;
                }
            }
            if (!best) continue;
            usedBots.add(best.botId);
            assignments.push({
                targetPlayerId: target.playerId,
                targetPos: target.pos,
                rescuerBotId: best.botId,
                enemyDistance: target.enemyDistance,
                outsideGas: target.outsideGas,
            });
        }
        return assignments;
    }

    getRescueFor(botId: number, timestamp: number): RescueAssignment | null {
        return this.computeRescueAssignments(timestamp).find(
            (assignment) => assignment.rescuerBotId === botId,
        ) ?? null;
    }

    getCoverOrder(botId: number, timestamp: number): RescueAssignment | null {
        const assignments = this.computeRescueAssignments(timestamp);
        const self = this.members.get(botId);
        if (!self) return null;
        let best: RescueAssignment | null = null;
        let bestDistance = Infinity;
        for (const assignment of assignments) {
            if (assignment.rescuerBotId === botId) continue;
            const dist = distance(self.pos, assignment.targetPos);
            if (dist < bestDistance) {
                best = assignment;
                bestDistance = dist;
            }
        }
        return bestDistance <= 48 ? best : null;
    }
}

class TacticalBot {
    readonly id: number;
    readonly difficulty: DifficultyName;
    readonly profile: DifficultyProfile;
    readonly squad: SquadCoordinator;
    readonly squadSlot: number;
    readonly role: BotRole;
    readonly factionDoctrine: FactionDoctrine;
    readonly objectPool = new ObjectPool();
    readonly stream = new net.MsgStream(new ArrayBuffer(4096));
    readonly playerInfos = new Map<number, PlayerInfo>();
    readonly playerMemory = new Map<number, PlayerMemory>();
    readonly ignoredLootUntil = new Map<number, number>();
    readonly ignoredCratesUntil = new Map<number, number>();
    readonly mapNavigator = new MapNavigator();
    readonly modeStrategy = new ModeStrategy();
    readonly ballisticInference = new BallisticInferenceEngine();
    readonly concealmentTracker = new ConcealmentTracker();
    readonly decisionBrain = new TacticalDecisionBrain();
    readonly spatialGrid = new SpatialGrid<GameObject>(
        64,
        (object) => object.data.pos as Vec2 | undefined,
    );
    private lastGridRebuild = 0;
    private lastTacticalScanAt = 0;
    private cachedTacticalShot: TacticalObjectShot | null = null;
    private cachedTacticalEnemyId = 0;
    private lastBallisticBestAt = 0;
    private cachedBestThreat: BallisticThreat | null = null;
    private readonly recentLootSources: RecentLootSource[] = [];
    private spawnPosition: Vec2 | null = null;
    private openingResourceTargetChosen = false;
    private openingResourceSweep: OpeningResourceSweep = emptyOpeningResourceSweep();
    private lastLootAttemptId = 0;
    private lastLootAttemptAt = 0;
    private lootAttemptCount = 0;
    private crateProgressId = 0;
    private crateLastHealthT = 1;
    private crateNoProgressSwings = 0;
    private crateLastSwingAt = 0;
    private lastNavigationBlockerId = 0;
    private navigationBlockerSince = 0;
    private transmittedAimDir = v2.create(1, 0);
    private aimTransmissionInitialized = false;
    private lastAimTransmissionAt = 0;
    private reloadAimHoldDir: Vec2 | null = null;
    private reloadAimHoldMouseLen = 50;
    private reloadAimHoldUntil = 0;
    private trackedAimEnemyId = 0;
    private trackedAimPoint = v2.create(0, 0);
    private trackedAimVelocity = v2.create(0, 0);
    private trackedAimUpdatedAt = 0;
    private stableAimNoiseRad = 0;
    private stableAimNoiseUntil = 0;
    private combatCoverObstacleId = 0;
    private combatCoverAnchor: Vec2 | null = null;
    private combatCoverLeftPeek: Vec2 | null = null;
    private combatCoverRightPeek: Vec2 | null = null;
    private combatPeekSide = Math.random() < 0.5 ? -1 : 1;
    private combatPeekPhase: "none" | "hide" | "peek" | "return" = "none";
    private combatPeekPhaseUntil = 0;
    private combatPeekFired = false;
    private combatCoverLockUntil = 0;
    private combatCoverLastEnemyId = 0;
    private closeDodgeSign = Math.random() < 0.5 ? -1 : 1;
    private closeDodgeUntil = 0;
    private precisionRepositionUntil = 0;
    private precisionRepositionSign = Math.random() < 0.5 ? -1 : 1;
    private readonly doorInteractCooldownUntil = new Map<number, number>();
    private readonly ignoredDoorsUntil = new Map<number, number>();
    private lastDoorInteractId = 0;
    private lastDoorInteractAt = 0;
    private roomEscapeDoorId = 0;
    private roomEscapeUntil = 0;
    private roomEscapeDirection = v2.create(1, 0);
    private indoorIdleSince = 0;
    private roomEscapeLastDistance = Infinity;
    private roomEscapeLastProgressAt = 0;
    private lastAmmoShareAt = 0;
    private lastGiftMarkerAt = 0;
    private pendingAmmoShareKey = "";
    private readonly servedAmmoRequests = new Map<string, number>();
    private currentVaultPanelId = 0;
    private vaultPanelLockUntil = 0;
    private readonly usedVaultPanelsUntil = new Map<number, number>();
    private currentAirdropCrateId = 0;
    private airdropCrateLockUntil = 0;
    private lastAirdropInteractAt = 0;
    private currentContainerBlockerId = 0;
    private containerBlockerLockUntil = 0;
    private containerBlockerLastHealthT = 1;
    private containerBlockerNoProgressSwings = 0;
    private containerBlockerLastSwingAt = 0;
    private lastGeneralFlareAt = 0;
    private emptyFlareDropState: EmptyFlareDropState = { key: "", retryAt: 0 };
    private specialRoleAssignedAt = 0;
    private leaderOpeningFlareDeadline = 0;
    private leaderOpeningFlareDone = false;
    private flareOutdoorSince = 0;
    private hasAuthoritativeIndoorState = false;
    private flareLastIndoorPos: Vec2 | null = null;
    private flareShotVerificationUntil = 0;
    private flareShotAmmoBefore = 0;
    private flareShotAirdropCountBefore = 0;
    private flareShotWasLeader = false;

    ws: WebSocket;
    matchPriv: string;
    connected = false;
    disconnect = false;
    activePlayerId = 0;
    state: BotState = "waiting";

    mapName = "unknown";
    mapWidth = 1024;
    mapHeight = 1024;
    mapRoleSelected = false;
    gasData: GasData | null = null;
    gasT = 0;
    airstrikeZones: Array<{ pos: Vec2; rad: number; expiresAt: number }> = [];

    local: LocalData = {
        health: 100,
        zoom: 28,
        indoors: false,
        boost: 0,
        scope: "1xscope",
        curWeapIdx: GameConfig.WeaponSlot.Melee,
        inventory: {},
        weapons: [
            { type: "", ammo: 0 },
            { type: "", ammo: 0 },
            { type: "fists", ammo: 0 },
            { type: "", ammo: 0 },
        ],
        spectatorCount: 0,
    };

    emotes: string[];
    output: DecisionOutput = {
        movement: EMPTY_MOVEMENT(),
        aimDir: v2.create(1, 0),
        mouseLen: 50,
        shootStart: false,
        shootHold: false,
        inputs: [],
        useItem: "",
    };

    currentEnemyId = 0;
    enemyAcquiredAt = 0;
    currentLootId = 0;
    lootLockUntil = 0;
    currentCrateId = 0;
    crateLockUntil = 0;
    exploreTarget = v2.create(512, 512);
    exploreTargetUntil = 0;
    strafeSign = Math.random() < 0.5 ? -1 : 1;
    nextStrafeAt = 0;
    nextThinkAt = 0;
    private adaptiveLoadScale = 1;
    private lastPlayerMemoryUpdate = 0;
    lastHealth = 100;
    lastDamagedAt = 0;
    lastPosition = v2.create(0, 0);
    lastPositionAt = 0;
    lastCommandMoving = false;
    stuckSince = 0;
    unstuckUntil = 0;
    unstuckDirection = v2.create(1, 0);
    lastCommandDirection = v2.create(1, 0);
    private movementCommitDirection = v2.create(1, 0);
    private movementCommitUntil = 0;
    private movementCommitState: BotState = "waiting";
    lastRecoveryDirection = v2.create(0, 0);
    stuckRecoveryLevel = 0;
    lastStuckRecoveryAt = 0;
    recoveryStartPosition = v2.create(0, 0);
    navigationProgressAnchor = v2.create(0, 0);
    navigationProgressAt = 0;
    lastStateLog = "";
    lastIntentLog = "";
    lastWeaponLoadoutLog = "";
    lastGearLoadoutLog = "";
    factionTeamId = 0;
    currentFactionOrder: FactionOrder | null = null;
    lastFactionOrderLog = "";
    currentSpecialRole: SpecialFactionRole = "none";
    lastSpecialRoleLog = "";
    pendingSpecialAction: PendingSpecialAction | null = null;
    flareStagingPoint: Vec2 | null = null;
    flarePlanUntil = 0;
    lastFlareAt = 0;
    airdropDefenseUntil = 0;
    lastBugleAt = 0;
    lastThrowableAt = 0;
    lastTeamPingAt = 0;
    recentBallisticThreat: BallisticThreat | null = null;
    lastCounterfireAt = 0;
    counterfireBurstUntil = 0;
    lastQuickSwitchAt = 0;
    currentTacticalObjectId = 0;
    tacticalObjectLockUntil = 0;
    currentConcealmentZones: ConcealmentZone[] = [];
    recentHiddenContact: HiddenContact | null = null;
    hiddenBurstUntil = 0;
    nextHiddenBurstAt = 0;
    currentHideZoneKey = "";
    hideCommitUntil = 0;
    lastConcealmentLogAt = 0;
    private readonly perkMemory = new Map<number, { perks: Set<string>; updatedAt: number }>();
    private lastRescueTargetId = 0;
    private lastRescueTargetPos: Vec2 | null = null;
    private postReviveRetreatUntil = 0;
    private finalPositionTarget: Vec2 | null = null;
    private finalPositionUntil = 0;
    private gasExposureStartedAt = 0;
    private gasEscapeWaypoint: Vec2 | null = null;
    private gasEscapeWaypointUntil = 0;
    private gasEscapeProgressAt = 0;
    private gasEscapeLastDistance = Number.POSITIVE_INFINITY;
    private gasEscapeCandidateSeed = 0;
    private wasDowned = false;
    private recentlyRevivedUntil = 0;
    private lastAdrenalineUseAt = 0;
    private lastAdrenalineLogAt = 0;
    private duelModeActive = false;
    private duelInitialized = false;
    private duelInitialBoost: number | null = null;
    private duelNextDetectionAt = 0;
    private duelCoverTarget: Vec2 | null = null;
    private duelCoverUntil = 0;
    private duelOpponentSpawn: Vec2 | null = null;
    private duelLastKnownEnemyPos: Vec2 | null = null;
    private duelLastSeenAt = 0;
    private duelFlankTarget: Vec2 | null = null;
    private duelFlankUntil = 0;
    private duelFlankObstacleId = 0;
    private duelFlankSign = 1;
    private duelArenaRound = 0;
    private duelLastTriggerAt = 0;
    private healCoverTarget: Vec2 | null = null;
    private healCoverUntil = 0;
    private healThreatPos: Vec2 | null = null;
    private healThreatUntil = 0;

    constructor(
        id: number,
        response: FindGameResponse["res"][0],
        squad: SquadCoordinator,
        squadSlot: number,
        difficulty: DifficultyName = config.difficulty,
    ) {
        this.id = id;
        this.difficulty = difficulty;
        this.profile = DIFFICULTIES[this.difficulty];
        // Stagger expensive decision passes inside a shared worker so a batch of
        // bots never performs perception/pathfinding on the same event-loop turn.
        this.nextThinkAt = now() + ((id * 37 + squadSlot * 19) % this.profile.thinkIntervalMs);
        this.squad = squad;
        this.squadSlot = squadSlot;
        this.role = squad.roleForSlot(squadSlot);
        this.factionDoctrine = factionCoordinator.doctrineFor(id, squad.id, this.role);
        this.strafeSign = squadSlot % 2 === 0 ? 1 : -1;
        assert("gameId" in response);

        this.ws = new WebSocket(
            `${response.useHttps ? "wss" : "ws"}://${response.addrs[0]}/play?gameId=${response.gameId}`,
        );
        this.matchPriv = response.data;
        const randomEmote = (): string => emotes[util.randomInt(0, Math.max(0, emotes.length - 1))] ?? "";
        this.emotes = Array.from({ length: 6 }, randomEmote);

        this.ws.binaryType = "arraybuffer";
        this.ws.addEventListener("open", () => this.join());
        this.ws.addEventListener("close", () => {
            this.connected = false;
            this.disconnect = true;
            this.squad.removeMember(this.id);
            factionCoordinator.removeBot(this.id);
        });
        this.ws.addEventListener("error", (event) => {
            console.error(`[bot ${this.id}] websocket error`, event);
        });
        this.ws.onmessage = (event: MessageEvent): void => this.onSocketMessage(event);
    }

    private onSocketMessage(event: MessageEvent): void {
        const raw = event.data as unknown;
        let payload: ArrayBuffer | Uint8Array;
        if (raw instanceof ArrayBuffer) {
            payload = raw;
        } else if (ArrayBuffer.isView(raw)) {
            payload = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        } else {
            console.error(`[bot ${this.id}] unsupported websocket payload`, Object.prototype.toString.call(raw));
            return;
        }
        if (config.debug && process.env.BOT_PACKET_DEBUG === "1") {
            const bytes = payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload;
            console.log(`[bot ${this.id}] ws packet bytes=${bytes.byteLength} head=${Array.from(bytes.slice(0, 16)).join(",")}`);
        }
        try {
            const msgStream = new net.MsgStream(payload);
            while (true) {
                const type = msgStream.deserializeMsgType();
                if (type === net.MsgType.None) break;
                this.onMsg(type, msgStream.getStream());
            }
        } catch (error) {
            const bytes = payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload;
            console.error(`[bot ${this.id}] failed to decode websocket packet bytes=${bytes.byteLength} head=${Array.from(bytes.slice(0, 32)).join(",")}`, error);
            this.disconnect = true;
            this.ws.close();
        }
    }

    private onMsg(type: number, stream: net.BitStream): void {
        switch (type) {
            case net.MsgType.Joined: {
                const msg = new net.JoinedMsg();
                msg.deserialize(stream);
                this.emotes = msg.emotes;
                return;
            }
            case net.MsgType.Map: {
                const msg = new net.MapMsg();
                msg.deserialize(stream);
                this.mapName = msg.mapName || "unknown";
                this.mapWidth = msg.width || this.mapWidth;
                this.mapHeight = msg.height || this.mapHeight;
                const modeProfile = this.modeStrategy.load(
                    this.mapName,
                    this.effectiveTeamMode(),
                );
                if (config.debug || config.mapDebug) {
                    console.log(
                        `[bot ${this.id}] mode=${modeProfile.kind}/${modeProfile.family} ` +
                            `team=${modeProfile.teamMode} tags=${modeProfile.specialTags.join(",")}`,
                    );
                }
                if (config.mapAi) {
                    this.mapNavigator.load({
                        mapName: this.mapName,
                        seed: msg.seed,
                        width: this.mapWidth,
                        height: this.mapHeight,
                        shoreInset: msg.shoreInset,
                        grassInset: msg.grassInset,
                        rivers: msg.rivers as MapRuntimeSnapshot["rivers"],
                        places: msg.places as MapRuntimeSnapshot["places"],
                        objects: msg.objects as MapRuntimeSnapshot["objects"],
                        groundPatches: msg.groundPatches as MapRuntimeSnapshot["groundPatches"],
                    });
                    if (this.factionModeActive()) {
                        factionCoordinator.loadMap(this.mapNavigator.snapshot);
                    }
                    this.selectMapRole();
                    if (config.mapDebug || config.debug) {
                        console.log(`[bot ${this.id}] map AI: ${this.mapNavigator.summary()}`);
                    }
                }
                this.chooseExploreTarget(true);
                return;
            }
            case net.MsgType.Update: {
                const msg = new net.UpdateMsg();
                msg.deserialize(stream, this.objectPool);
                this.applyUpdate(msg);
                return;
            }
            case net.MsgType.GameOver: {
                const msg = new net.GameOverMsg();
                msg.deserialize(stream);
                const kills = msg.playerStats[0]?.kills ?? 0;
                console.log(
                    `[bot ${this.id}] ${msg.gameOver ? "won" : "died"}; kills=${kills}; rank=${msg.teamRank}`,
                );
                this.connected = false;
                this.disconnect = true;
                this.ws.close();
                return;
            }
            case net.MsgType.Kill:
                new net.KillMsg().deserialize(stream);
                return;
            case net.MsgType.RoleAnnouncement:
                new net.RoleAnnouncementMsg().deserialize(stream);
                return;
            case net.MsgType.PlayerStats:
                new net.PlayerStatsMsg().deserialize(stream);
                return;
            case net.MsgType.Pickup:
                new net.PickupMsg().deserialize(stream);
                return;
            case net.MsgType.UpdatePass:
                new net.UpdatePassMsg().deserialize(stream);
                return;
            case net.MsgType.AliveCounts:
                new net.AliveCountsMsg().deserialize(stream);
                return;
            case net.MsgType.ArenaRound: {
                const msg = new net.ArenaRoundMsg();
                msg.deserialize(stream);
                if (msg.state === net.ArenaRoundState.Playing && msg.round !== this.duelArenaRound) {
                    this.duelArenaRound = msg.round;
                    this.resetDuelRoundSearch();
                }
                return;
            }
            case net.MsgType.Stats:
                stream.readString();
                return;
            case net.MsgType.Disconnect:
                new net.DisconnectMsg().deserialize(stream);
                this.connected = false;
                this.disconnect = true;
                return;
            default:
                return;
        }
    }

    private applyUpdate(msg: net.UpdateMsg): void {
        const timestamp = now();
        if (msg.activePlayerIdDirty) this.activePlayerId = msg.activePlayerId;
        this.mergeLocalData(msg.activePlayerData);

        if (msg.gasDirty) this.gasData = msg.gasData;
        if (msg.gasTDirty) this.gasT = msg.gasT;
        if (msg.airstrikeZones.length > 0) {
            for (const zone of msg.airstrikeZones) {
                const existing = this.airstrikeZones.find(
                    (entry) => distance(entry.pos, zone.pos) < 2 && Math.abs(entry.rad - zone.rad) < 2,
                );
                const expiresAt = timestamp + Math.max(800, Number(zone.duration ?? 1) * 1000);
                if (existing) existing.expiresAt = Math.max(existing.expiresAt, expiresAt);
                else this.airstrikeZones.push({ pos: zone.pos, rad: zone.rad, expiresAt });
            }
        }

        for (const info of msg.playerInfos) this.playerInfos.set(info.playerId, info);
        for (const id of msg.deletedPlayerIds) this.playerInfos.delete(id);

        for (const id of msg.delObjIds) {
            this.objectPool.deleteObj(id);
            this.playerMemory.delete(id);
        }
        for (const object of msg.fullObjects) {
            this.objectPool.updateObjFull(object.__type, object.__id, object);
        }
        for (const object of msg.partObjects) {
            this.objectPool.updateObjPart(object.__id, object);
        }
        this.processTeamEmotes(msg.emotes, timestamp);

        const selfAfterUpdate = this.getSelf();
        if (config.debug && selfAfterUpdate) {
            const gearSignature = [
                String(selfAfterUpdate.data.helmet ?? "none"),
                String(selfAfterUpdate.data.chest ?? "none"),
                String(selfAfterUpdate.data.backpack ?? "none"),
            ].join("/");
            if (gearSignature !== this.lastGearLoadoutLog) {
                this.lastGearLoadoutLog = gearSignature;
                console.log(`[bot ${this.id}] gear=${gearSignature}`);
            }
        }
        const selfPosition = selfAfterUpdate?.data.pos as Vec2 | undefined;
        if (selfPosition && !this.spawnPosition) {
            this.spawnPosition = v2.create(selfPosition.x, selfPosition.y);
        }
        if (selfPosition && config.mapAi && !this.openingResourceTargetChosen) {
            this.openingResourceTargetChosen = true;
            this.chooseExploreTarget(false);
        }

        this.rebuildSpatialGrid(timestamp);
        this.updatePlayerMemory(timestamp);
        if (config.combatIntelligence && config.projectilePrediction && msg.bullets.length > 0) {
            this.observeBulletEntries(msg.bullets, timestamp);
        }
        if (this.local.health < this.lastHealth - 0.1) this.lastDamagedAt = timestamp;
        this.lastHealth = this.local.health;
    }

    private processTeamEmotes(
        emotes: ReadonlyArray<{
            playerId: number;
            type: string;
            itemType?: string;
            isPing?: boolean;
            pos?: Vec2;
        }>,
        timestamp: number,
    ): void {
        for (const emote of emotes) {
            if (emote.playerId === this.activePlayerId || !this.isTeammate(emote.playerId)) {
                continue;
            }
            const player = this.objectPool.getObjById(emote.playerId);
            const activeWeapon = String(player?.data.activeWeapon ?? "");
            const activeWeaponAmmo = String(gameDef(activeWeapon)?.ammo ?? "");
            const ammoType = ammoTypeForRequestEmote(
                String(emote.type ?? ""),
                String(emote.itemType ?? ""),
                activeWeaponAmmo,
            );
            if (!ammoType) continue;
            const pos =
                (player?.data.pos as Vec2 | undefined) ??
                (emote.pos ? v2.create(emote.pos.x, emote.pos.y) : undefined);
            if (!pos) continue;
            const teamId = this.myTeamId();
            if (this.factionModeActive() && teamId > 0) {
                factionCoordinator.reportAmmoNeed({
                    key: `human:${emote.playerId}:${ammoType}`,
                    requesterBotId: 0,
                    requesterPlayerId: emote.playerId,
                    teamId,
                    ammoType,
                    pos,
                    human: true,
                    updatedAt: timestamp,
                });
            } else {
                this.squad.reportHumanAmmoRequest(emote.playerId, ammoType, pos, timestamp);
            }
        }
    }

    private mergeLocalData(data: LocalDataWithDirty): void {
        if (data.healthDirty) this.local.health = data.health;
        if (data.boostDirty) this.local.boost = data.boost;
        if (data.zoomDirty) {
            this.local.zoom = data.zoom;
            this.local.scope = data.scope;
        }
        this.local.indoors = data.indoors;
        this.hasAuthoritativeIndoorState = true;
        if (data.inventoryDirty) this.local.inventory = { ...data.inventory };
        if (data.weapsDirty) {
            this.local.curWeapIdx = data.curWeapIdx;
            this.local.weapons = data.weapons.map((weapon: LocalData["weapons"][number]) => ({
                ...weapon,
            }));
            if (config.debug) {
                const signature = this.local.weapons
                    .map((weapon, slot) => `${slot}:${weapon.type || "empty"}/${weapon.ammo}`)
                    .join(",");
                if (signature !== this.lastWeaponLoadoutLog) {
                    this.lastWeaponLoadoutLog = signature;
                    console.log(`[bot ${this.id}] weapons=${signature}`);
                }
            }
        }
        if (data.spectatorCountDirty) this.local.spectatorCount = data.spectatorCount;
    }

    private rebuildSpatialGrid(timestamp: number, force = false): void {
        const minimumInterval = Math.round(120 * Math.min(3, this.adaptiveLoadScale));
        if (!force && timestamp - this.lastGridRebuild <= minimumInterval) return;
        // Rebuild once with both query-heavy types. Calling rebuild separately
        // would clear the first type before the second one is inserted.
        const spatialObjects = this.objectPool.values().filter(
            (object) =>
                (object.__type === ObjectType.Player || object.__type === ObjectType.Obstacle) &&
                object.data.pos,
        );
        this.spatialGrid.rebuild(spatialObjects);
        this.lastGridRebuild = timestamp;
    }

    private updatePlayerMemory(timestamp = now()): void {
        const minimumInterval = Math.round(45 * Math.min(4, this.adaptiveLoadScale));
        if (timestamp - this.lastPlayerMemoryUpdate < minimumInterval) return;
        this.lastPlayerMemoryUpdate = timestamp;
        const self = this.getSelf();
        const myPos = self?.data.pos as Vec2 | undefined;
        const viewport = myPos ? this.maxScopeViewport(myPos) : null;
        for (const object of this.objectPool.values(ObjectType.Player)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos) continue;
            const friendly = object.__id === this.activePlayerId || this.isTeammate(object.__id);
            if (!friendly) {
                if (!myPos || !viewport) continue;
                if (!pointInsideViewport(myPos, pos, viewport, -0.35)) continue;
                if (!this.hasVisualLineOfSight(myPos, pos, object.__id)) continue;
            }
            const previous = this.playerMemory.get(object.__id);
            let velocity = v2.create(0, 0);
            let acceleration = v2.create(0, 0);
            if (previous) {
                const deltaSeconds = Math.max(0.02, (timestamp - previous.updatedAt) / 1000);
                const rawVelocity = mul(sub(pos, previous.pos), 1 / deltaSeconds);
                velocity = lerp(previous.velocity, rawVelocity, 0.55);
                const rawAcceleration = mul(sub(velocity, previous.velocity), 1 / deltaSeconds);
                const rawAccelerationLength = length(rawAcceleration);
                const boundedAcceleration = rawAccelerationLength > 24
                    ? mul(normalize(rawAcceleration), 24)
                    : rawAcceleration;
                acceleration = lerp(previous.acceleration ?? v2.create(0, 0), boundedAcceleration, 0.38);
            }
            this.playerMemory.set(object.__id, {
                pos: v2.create(pos.x, pos.y),
                velocity,
                acceleration,
                updatedAt: timestamp,
                seenAt: timestamp,
            });
        }
    }

    private join(): void {
        this.connected = true;
        const joinMsg = new net.JoinMsg();
        const roleLetter = this.role === "leader" ? "L" : this.role === "assault" ? "A" : this.role === "support" ? "M" : "S";
        joinMsg.name = customBotName || `AI-${this.difficulty}`;
        joinMsg.isMobile = false;
        joinMsg.bot = true;
        joinMsg.protocol = GameConfig.protocolVersion;
        joinMsg.loadout = {
            melee: melees[util.randomInt(0, Math.max(0, melees.length - 1))] ?? "fists",
            outfit: outfits[util.randomInt(0, Math.max(0, outfits.length - 1))] ?? "outfitBase",
            heal: "heal_basic",
            boost: "boost_basic",
            emotes: this.emotes,
        };
        joinMsg.matchPriv = this.matchPriv;
        this.sendMsg(net.MsgType.Join, joinMsg);
        console.log(
            `[bot ${this.id}] joined squad=${this.squad.id} slot=${this.squadSlot + 1} role=${this.role} ` +
                `doctrine=${this.factionDoctrine} (${this.difficulty}, mapAI=${config.mapAi}, factionAI=${config.factionAi})`,
        );
    }

    private sendMsg(type: net.MsgType, msg: net.Msg): void {
        if (!this.connected || this.ws.readyState !== WebSocket.OPEN) return;
        this.stream.stream.index = 0;
        this.stream.serializeMsg(type, msg);
        this.ws.send(this.stream.getBuffer());
    }

    private selectMapRole(): void {
        if (this.mapRoleSelected || !config.mapAi) return;
        const role = this.mapNavigator.cobaltRole(this.role);
        if (!role) return;
        const msg = new net.PerkModeRoleSelectMsg();
        msg.role = role;
        this.sendMsg(net.MsgType.PerkModeRoleSelect, msg);
        this.mapRoleSelected = true;
        if (config.mapDebug || config.debug) {
            console.log(`[bot ${this.id}] selected Cobalt class=${role} for squad role=${this.role}`);
        }
    }

    tick(loadScale = 1): void {
        if (!this.connected || !this.activePlayerId) return;
        const timestamp = now();
        this.adaptiveLoadScale = clamp(Number(loadScale) || 1, 1, 4.5);
        if (timestamp >= this.nextThinkAt) {
            const combatResponsive = this.state === "combat" || this.state === "counterfire";
            const scaled = this.profile.thinkIntervalMs * this.adaptiveLoadScale;
            const maximum = combatResponsive ? 220 : 420;
            this.nextThinkAt = timestamp + Math.round(clamp(scaled, this.profile.thinkIntervalMs, maximum));
            this.think(timestamp);
        }
        this.sendInputs();
    }

    private think(timestamp: number): void {
        this.output = {
            movement: EMPTY_MOVEMENT(),
            aimDir: this.output.aimDir,
            mouseLen: 50,
            shootStart: false,
            shootHold: false,
            inputs: [],
            useItem: "",
        };

        const me = this.getSelf();
        const myPos = me?.data.pos as Vec2 | undefined;
        if (!me || !myPos || me.data.dead) {
            this.decisionBrain.reset();
            this.setState("waiting");
            this.lastCommandMoving = false;
            return;
        }

        this.updateStuckDetection(myPos, timestamp);
        this.cleanupExpiringMaps(timestamp);
        this.updateSquadSnapshot(me, myPos, timestamp);
        this.refreshDuelMode(timestamp);

        const downedNow = Boolean(me.data.downed);
        if (this.wasDowned && !downedNow) {
            // The server restores a revived player to GameConfig.player.reviveHealth
            // (24 HP in this project). Extract to cover before committing to a heal.
            this.recentlyRevivedUntil = timestamp + 5200;
            this.postReviveRetreatUntil = Math.max(this.postReviveRetreatUntil, timestamp + 1450);
            this.lastRescueTargetPos = v2.create(myPos.x, myPos.y);
        }
        this.wasDowned = downedNow;
        if (downedNow) {
            this.decisionBrain.reset();
            this.handleDowned(myPos, timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        this.currentConcealmentZones = config.concealmentTactics
            ? this.buildConcealmentZones()
            : [];
        if (config.concealmentTactics) {
            this.updateConcealmentContacts(myPos, this.currentConcealmentZones, timestamp);
        }
        const enemy = this.chooseEnemy(myPos, timestamp, this.currentConcealmentZones);
        const hiddenContact = config.concealmentTactics
            ? this.concealmentTracker.best(myPos, timestamp, this.currentConcealmentZones)
            : null;
        this.recentHiddenContact = hiddenContact;
        const ballisticThreat = config.projectilePrediction
            ? this.getBestBallisticThreat(myPos, timestamp)
            : null;
        this.recentBallisticThreat = ballisticThreat;
        const tacticalShot = config.environmentalTactics
            ? this.getTacticalShot(myPos, enemy, timestamp)
            : null;
        const duelCoverShot = this.duelModeActive
            ? this.chooseDuelCoverShot(myPos, timestamp)
            : null;
        const hiddenAttack = hiddenContact
            ? this.chooseHiddenAreaAttack(myPos, hiddenContact, this.currentConcealmentZones, timestamp)
            : null;
        const enemyDistance = enemy?.distance ?? Infinity;
        const factionOrder = this.getFactionOrder(myPos, timestamp);
        this.currentFactionOrder = factionOrder;
        const outsideGas = this.isOutsideGas(myPos);
        const gasDanger = outsideGas || this.shouldPreemptivelyEscapeGas(myPos, timestamp);
        this.updateGasExposure(outsideGas, timestamp);
        if (!gasDanger) this.resetGasEscapeRoute();
        const airstrike = this.airstrikeThreat(myPos, timestamp);
        const phase = this.currentMapPhase();
        const aliveCount = this.estimatedAliveCount();
        const proAggressivePhase = phase === "final" || this.currentSpecialRole === "last_man";
        const situationalRetreatHealth = this.situationalRetreatHealth(phase, aliveCount);
        const phaseAdrenalinePlan = adrenalineMovementPlan({
            level: this.getAdrenalineLevel(),
            phase,
            purpose: "position",
            distanceToTarget: this.adrenalineObjectiveDistance(myPos),
            lowHealth: this.local.health < 45,
            underBallisticThreat: this.hasRecentBallisticPressure(timestamp),
            factionMode: this.factionModeActive(),
            contestedObjective: this.adrenalineObjectiveContested(myPos),
        });
        const duelProfile = this.duelModeActive
            ? duelBehaviorProfile(config.duelAdrenalinePolicy, this.getAdrenalineLevel())
            : null;
        const effectiveRetreatHealth = Math.max(
            20,
            duelProfile?.retreatHealth ?? 0,
            (proAggressivePhase
                ? Math.min(situationalRetreatHealth, 30)
                : situationalRetreatHealth) - phaseAdrenalinePlan.retreatHealthReduction,
        );
        const activeActionItem = String(me.data.actionItem ?? "");
        const usingMedicine = this.isMedicineItem(activeActionItem);
        const reviving = Number(me.data.actionType ?? GameConfig.Action.None) === GameConfig.Action.Revive;
        const downedTeammates = this.modeStrategy.profile.reviveEnabled
            ? this.findDownedTeammates(myPos, enemyDistance)
            : [];
        this.squad.reportDowned(downedTeammates, timestamp);
        if (this.factionModeActive() && this.factionTeamId > 0) {
            const factionReports: FactionDownedReport[] = downedTeammates.map((report) => ({
                playerId: report.playerId,
                teamId: this.factionTeamId,
                pos: report.pos,
                outsideGas: report.outsideGas,
                enemyDistance: report.enemyDistance,
                updatedAt: timestamp,
            }));
            factionCoordinator.reportDowned(factionReports, timestamp);
        }
        const squadRescue = this.squad.getRescueFor(this.id, timestamp);
        const factionRescue = this.factionRescueAssignment(factionOrder, enemyDistance);
        const rescue = squadRescue ?? factionRescue;
        const healingThreat = this.recentHealingThreat(myPos, enemy, timestamp);
        const activeMedicineSafety = this.healingSafetyAt(
            myPos,
            healingThreat,
            outsideGas,
            airstrike !== null,
            timestamp,
            true,
        );

        const reviveUnsafe =
            outsideGas ||
            airstrike !== null ||
            timestamp - this.lastDamagedAt < 260 ||
            enemyDistance < config.reviveEnemyRange * 0.65;
        const hideChoice = config.concealmentTactics
            ? this.chooseSelfConcealment(myPos, enemy, outsideGas, airstrike !== null, timestamp)
            : null;
        const shouldHide =
            hideChoice !== null &&
            this.shouldSeekConcealment(enemyDistance, outsideGas, airstrike !== null, timestamp);

        // Hard survival branches are resolved before medicine holds, special
        // actions, looting, or combat scoring. In particular, lethal gas may
        // never lose to an attractive crate or a long action.
        if (gasDanger && this.gasData) {
            if (usingMedicine || reviving) this.addInput(GameConfig.Input.Cancel);
            this.decisionBrain.reset();
            this.setState("gas");
            this.runToGas(myPos, enemy);
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }
        if (airstrike) {
            if (usingMedicine || reviving) this.addInput(GameConfig.Input.Cancel);
            this.decisionBrain.reset();
            this.setState("airstrike");
            this.evadeAirstrike(myPos, airstrike, enemy, timestamp);
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        // A medicine action must be cancelled before any lower-priority branch can
        // hold the bot still. This scans all immediate visible hostiles rather than
        // relying only on the currently selected combat target.
        if (usingMedicine && !activeMedicineSafety.canHeal) {
            this.addInput(GameConfig.Input.Cancel);
            this.decisionBrain.reset();
            this.setState("retreat");
            const cover = activeMedicineSafety.mustSeekCover
                ? this.chooseHealingCoverTarget(myPos, healingThreat, timestamp)
                : null;
            this.moveToHealingCover(myPos, cover, healingThreat, timestamp);
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        // Exact integrated-spec crate chain: a newly visible ground gun interrupts
        // fist looting, then table B decides whether a threat means fight, flee,
        // or finish the container when both players are still unarmed.
        if (this.interruptCrateForGroundGun(myPos, enemyDistance, timestamp)) {
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }
        if (this.handleCrateThreatMatrix(myPos, enemy, timestamp)) {
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        if (reviving && !reviveUnsafe) {
            this.setState("revive");
            this.output.movement = EMPTY_MOVEMENT();
            if (enemy) this.output.aimDir = normalize(sub(enemy.object.data.pos as Vec2, myPos));
            this.lastCommandMoving = false;
            return;
        }
        if (reviving && reviveUnsafe) this.addInput(GameConfig.Input.Cancel);

        // Healing does not require standing still in this server. Keep drifting
        // deeper behind cover (or laterally away from the last threat) so an
        // opponent cannot simply walk around the obstacle and find a stationary
        // target. Unsafe exposure still cancels the action in the branch above.
        if (usingMedicine && activeMedicineSafety.canHeal) {
            this.setState("heal");
            const cover = this.chooseHealingCoverTarget(myPos, healingThreat, timestamp);
            this.moveWhileHealing(myPos, cover, healingThreat, timestamp);
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }
        if (usingMedicine && activeMedicineSafety.cancelActiveAction) {
            this.addInput(GameConfig.Input.Cancel);
        }

        if (
            this.handleAmmoSharing(
                myPos,
                enemyDistance,
                outsideGas,
                airstrike !== null,
                usingMedicine,
                reviving,
                timestamp,
            )
        ) {
            this.decisionBrain.reset();
            this.setState("regroup");
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        if (this.handleGeneralFlare(myPos, enemyDistance, outsideGas, airstrike !== null, timestamp)) {
            this.decisionBrain.reset();
            this.setState("special");
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        if (this.duelModeActive && this.continueSpecialAction(myPos, timestamp)) {
            this.setState("combat");
            this.lastCommandMoving = this.isMoving();
            return;
        }

        const militaryAirdropCrate = this.chooseMilitaryAirdropCrate(
            myPos,
            enemyDistance,
            timestamp,
        );
        if (
            militaryAirdropCrate &&
            this.useMilitaryAirdropCrate(myPos, militaryAirdropCrate, timestamp)
        ) {
            this.decisionBrain.reset();
            this.setState("special");
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        const militaryAirdropPayload = this.chooseMilitaryAirdropPayload(
            myPos,
            enemyDistance,
            timestamp,
        );
        if (militaryAirdropPayload) {
            this.decisionBrain.reset();
            this.setState("loot");
            this.breakCrate(myPos, militaryAirdropPayload, timestamp);
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        if (
            this.handleSpecialRoleAction(
                myPos,
                enemy,
                rescue,
                factionOrder,
                outsideGas,
                airstrike !== null,
                timestamp,
            )
        ) {
            this.setState("special");
            this.autoOpenDoor(myPos, timestamp);
            this.applyUnstuckOverride(timestamp);
            this.lastCommandMoving = this.isMoving();
            return;
        }

        const healItem = this.chooseMedicine(
            myPos,
            healingThreat?.distance ?? enemyDistance,
            outsideGas,
            timestamp,
        );
        const healSafety = this.healingSafetyAt(
            myPos,
            healingThreat,
            outsideGas,
            airstrike !== null,
            timestamp,
            false,
        );
        const healCoverTarget =
            healItem && !healSafety.canHeal && healSafety.mustSeekCover
                ? this.chooseHealingCoverTarget(myPos, healingThreat, timestamp)
                : null;
        const priorityAirdropWeapon =
            !outsideGas &&
            airstrike === null &&
            !usingMedicine &&
            !reviving &&
            !healItem &&
            !shouldHide
                ? this.chooseAirdropWeaponLoot(myPos, enemyDistance, timestamp)
                : null;
        const urgentEquipmentLoot =
            priorityAirdropWeapon ??
            (!outsideGas &&
            airstrike === null &&
            !usingMedicine &&
            !reviving &&
            !healItem &&
            !shouldHide
                ? this.chooseUrgentEquipmentLoot(myPos, enemyDistance, timestamp)
                : null);
        const urgentVaultPanel =
            !urgentEquipmentLoot &&
            !outsideGas &&
            airstrike === null &&
            !usingMedicine &&
            !reviving &&
            !healItem &&
            !shouldHide &&
            this.usableGunCount() === 0
                ? this.chooseVaultPanel(myPos, enemyDistance, timestamp)
                : null;
        const urgentEquipmentCrate =
            !urgentEquipmentLoot &&
            !urgentVaultPanel &&
            !outsideGas &&
            airstrike === null &&
            !usingMedicine &&
            !reviving &&
            !healItem &&
            !shouldHide &&
            this.usableGunCount() === 0
                ? this.chooseCrate(myPos, enemyDistance, timestamp, true)
                : null;

        if (this.handlePostReviveRetreat(myPos, enemy, timestamp)) {
            this.decisionBrain.reset();
            this.setState("retreat");
        } else {
            const candidates: BotIntentCandidate[] = [];
            const underarmed = this.usableGunCount() === 0;
            const underEquipped = this.isUnderEquipped();
            const enemyWeaponDefForPolicy = enemy
                ? gameDef(String(enemy.object.data.activeWeapon ?? ""))
                : undefined;
            const enemyMeleeReachForPolicy =
                enemyWeaponDefForPolicy?.type === "melee"
                    ? Number(enemyWeaponDefForPolicy.attack?.rad ?? 3.2) + 1.8
                    : 0;
            const unarmedFactionPolicy = factionUnarmedCombatPolicy({
                factionMode: this.factionModeActive(),
                usableGunCount: underarmed ? 0 : this.usableGunCount(),
                enemyDistance: enemy?.distance ?? Infinity,
                enemyUsesMelee: enemyWeaponDefForPolicy?.type === "melee",
                enemyMeleeReach: enemyMeleeReachForPolicy,
            });
            const enemyReady = Boolean(
                enemy && timestamp - this.enemyAcquiredAt >= this.profile.reactionMs,
            );
            const ballisticReady = Boolean(
                ballisticThreat &&
                    ballisticThreat.confidence >=
                        (phase === "final" ||
                        this.local.health < 45 ||
                        this.currentSpecialRole === "last_man"
                            ? 0.5
                            : 0.62),
            );

            if (
                healItem &&
                !healSafety.canHeal &&
                healSafety.mustSeekCover &&
                (healingThreat?.distance ?? Infinity) > 5.5
            ) {
                candidates.push({
                    kind: "heal-in-cover",
                    state: "retreat",
                    tier: IntentTier.emergency,
                    utility: 850 + Math.max(0, 60 - this.local.health) * 5,
                    targetKey: healCoverTarget
                        ? `heal-cover:${Math.round(healCoverTarget.x)}:${Math.round(healCoverTarget.y)}`
                        : `heal-evade:${healingThreat ? Math.round(healingThreat.pos.x) : 0}:${
                              healingThreat ? Math.round(healingThreat.pos.y) : 0
                          }`,
                    critical: this.local.health <= 28,
                    reason: `medicine-${healSafety.reason}`,
                });
            }
            if (healItem && healSafety.canHeal) {
                candidates.push({
                    kind: "heal",
                    state: "heal",
                    tier: IntentTier.emergency,
                    utility: 780 + Math.max(0, 80 - this.local.health) * 5,
                    targetKey: `heal:${healItem}`,
                    critical: this.local.health <= 24,
                    reason: "safe-medicine-behind-cover",
                });
            }

            if (ballisticReady && ballisticThreat) {
                const immediateThreat =
                    ballisticThreat.closestApproach <= 1.6 && ballisticThreat.confidence >= 0.78;
                if (!unarmedFactionPolicy.prioritizeWeaponSearch || immediateThreat) {
                    candidates.push({
                        kind: "counterfire",
                        state: "counterfire",
                        tier: immediateThreat ? IntentTier.emergency : IntentTier.combat,
                        utility:
                            860 +
                            ballisticThreat.confidence * 130 +
                            Math.min(85, ballisticThreat.damage * 1.8) -
                            Math.min(45, ballisticThreat.closestApproach * 9),
                        targetKey: `trajectory:${ballisticThreat.key}`,
                        critical: immediateThreat,
                        reason: "incoming-ballistic-trajectory",
                    });
                }
            }

            // BR opening rule: a bot with no usable firearm is allowed to break
            // from a distant enemy and secure a gun. Point-blank attackers still
            // force combat/counterfire so the bot does not run past them blindly.
            if (
                urgentEquipmentLoot &&
                (!underarmed || !unarmedFactionPolicy.immediateMeleeThreat)
            ) {
                candidates.push({
                    kind: "urgent-loot",
                    state: "loot",
                    tier: underarmed ? IntentTier.combat : IntentTier.support,
                    utility:
                        (underarmed
                            ? 350 * UNARMED_PRIORITY_MULTIPLIER.groundGun
                            : 610) +
                        urgentEquipmentLoot.score -
                        urgentEquipmentLoot.distance * 0.8,
                    targetKey: `loot:${urgentEquipmentLoot.object.__id}`,
                    commitMs: underarmed ? 1250 : 800,
                    reason: priorityAirdropWeapon
                        ? "airdrop-weapon-priority"
                        : underarmed
                          ? "no-usable-gun"
                          : "core-equipment-upgrade",
                });
            }
            if (urgentVaultPanel && enemyDistance > 7.5) {
                candidates.push({
                    kind: "vault-panel",
                    state: "loot",
                    tier: IntentTier.resource,
                    utility:
                        445 * UNARMED_PRIORITY_MULTIPLIER.vaultPanel +
                        urgentVaultPanel.score -
                        urgentVaultPanel.distance,
                    targetKey: `panel:${urgentVaultPanel.object.__id}`,
                    commitMs: 1400,
                    reason: "unarmed-vault-control-panel",
                });
            }
            if (urgentEquipmentCrate && (!underarmed || enemyDistance > 5.6)) {
                candidates.push({
                    kind: "urgent-crate",
                    state: "break-crate",
                    tier: underarmed ? IntentTier.combat : IntentTier.support,
                    utility:
                        (underarmed
                            ? 430 * UNARMED_PRIORITY_MULTIPLIER.lootContainer
                            : 540) +
                        urgentEquipmentCrate.score -
                        urgentEquipmentCrate.distance,
                    targetKey: `crate:${urgentEquipmentCrate.object.__id}`,
                    commitMs: underarmed ? 1500 : 1000,
                    reason: underarmed ? "no-loose-gun-break-container" : "equipment-container",
                });
            }

            if (this.duelModeActive && enemy && !unarmedFactionPolicy.prioritizeWeaponSearch) {
                candidates.push({
                    kind: "duel-throwable",
                    state: "combat",
                    tier: IntentTier.combat,
                    utility:
                        660 +
                        (this.local.health < 43 ? 90 : 0) +
                        (timestamp - this.lastThrowableAt > 5200 ? 35 : -120),
                    targetKey: `enemy:${enemy.object.__id}`,
                    reason: "duel-grenade-opportunity",
                });
            }
            if (
                !unarmedFactionPolicy.prioritizeWeaponSearch &&
                duelCoverShot &&
                (!enemy || duelCoverShot.score >= enemy.score - 4)
            ) {
                candidates.push({
                    kind: "duel-cover-shot",
                    state: "combat",
                    tier: IntentTier.combat,
                    utility: 620 + duelCoverShot.score,
                    targetKey: `obstacle:${duelCoverShot.object.__id}`,
                    reason: "duel-break-line-of-sight-cover",
                });
            }
            if (
                !unarmedFactionPolicy.prioritizeWeaponSearch &&
                tacticalShot &&
                (!enemy ||
                    tacticalShot.score >
                        enemy.score +
                            (tacticalShot.kind === "explosive"
                                ? -8
                                : tacticalShot.kind === "ricochet"
                                  ? 4
                                  : 18))
            ) {
                candidates.push({
                    kind: "tactical-shot",
                    state: "combat",
                    tier: IntentTier.combat,
                    utility:
                        600 +
                        tacticalShot.score +
                        (tacticalShot.kind === "explosive" ? 45 : 0),
                    targetKey: `object:${tacticalShot.object.__id}`,
                    reason: `environment-${tacticalShot.kind}`,
                });
            }
            if (enemyReady && enemy && unarmedFactionPolicy.allowCombat) {
                const pointBlankUnarmed = underarmed && enemy.distance <= 4.8;
                const immediateMeleeThreat = unarmedFactionPolicy.immediateMeleeThreat;
                candidates.push({
                    kind: "combat",
                    state:
                        this.local.health <= effectiveRetreatHealth &&
                        !pointBlankUnarmed &&
                        !immediateMeleeThreat
                            ? "retreat"
                            : "combat",
                    tier: immediateMeleeThreat ? IntentTier.emergency : IntentTier.combat,
                    utility:
                        (underarmed && !pointBlankUnarmed && !immediateMeleeThreat
                            ? UNARMED_PRIORITY_MULTIPLIER.fight
                            : 1) *
                        (720 +
                            enemy.score +
                            (pointBlankUnarmed ? 180 : 0) +
                            (immediateMeleeThreat ? 260 : 0) +
                            (enemy.distance < 8 ? 45 : 0)),
                    targetKey: `enemy:${enemy.object.__id}`,
                    critical:
                        immediateMeleeThreat ||
                        (pointBlankUnarmed && enemy.distance <= 2.7),
                    reason: immediateMeleeThreat
                        ? "enemy-melee-hard-interrupt"
                        : pointBlankUnarmed
                          ? "point-blank-defense"
                          : "visible-enemy",
                });
            }
            if (unarmedFactionPolicy.prioritizeWeaponSearch) {
                candidates.push({
                    kind: "weapon-search",
                    state: "explore",
                    tier: IntentTier.resource,
                    utility: 690 + (enemyDistance < 14 ? 65 : 0),
                    targetKey: `weapon-search:${Math.round(this.exploreTarget.x)}:${Math.round(this.exploreTarget.y)}`,
                    commitMs: 1750,
                    reason: "faction-unarmed-find-firearm",
                });
            }
            if (rescue && this.shouldAttemptRescue(rescue, enemyDistance, timestamp)) {
                candidates.push({
                    kind: "revive",
                    state: "revive",
                    tier: IntentTier.support,
                    utility:
                        690 -
                        Math.min(180, distance(myPos, rescue.targetPos) * 5) -
                        Math.min(120, rescue.enemyDistance * 0.8) +
                        (rescue.outsideGas ? -260 : 0),
                    targetKey: `player:${rescue.targetPlayerId}`,
                    reason: "assigned-revive",
                });
            }
            if (hiddenAttack && !unarmedFactionPolicy.prioritizeWeaponSearch) {
                candidates.push({
                    kind: "flush",
                    state: "flush",
                    tier: IntentTier.support,
                    utility: 560 + hiddenAttack.score,
                    targetKey: `hidden:${hiddenAttack.contact.enemyId}:${hiddenAttack.zone.key}`,
                    reason: hiddenAttack.mode,
                });
            }
            if (shouldHide && hideChoice) {
                candidates.push({
                    kind: "hide",
                    state: "hide",
                    tier: IntentTier.support,
                    utility:
                        500 +
                        Math.max(0, 55 - this.local.health) * 2 +
                        (timestamp - this.lastDamagedAt < 900 ? 75 : 0),
                    targetKey: `hide:${hideChoice.zone.key}`,
                    reason: "weak-or-under-pressure",
                });
            }

            const hasImmediateIntent = candidates.some(
                (candidate) => candidate.tier >= IntentTier.support,
            );
            let coverOrder: RescueAssignment | null = null;
            let formationTarget: Vec2 | null = null;
            let normalLoot: LootChoice | null = null;
            let normalCrate: CrateChoice | null = null;
            let specialRoleMission: SpecialRoleMission | null = null;
            let urgentFactionOrder = false;

            if (!hasImmediateIntent) {
                coverOrder = this.modeStrategy.profile.reviveEnabled
                    ? this.squad.getCoverOrder(this.id, timestamp)
                    : null;
                formationTarget = this.modeStrategy.profile.squadCoordination
                    ? this.squad.getFormationTarget(this.id, timestamp)
                    : null;
                urgentFactionOrder = Boolean(
                    factionOrder &&
                        factionCoordinator.shouldFollowOrder(factionOrder, myPos) &&
                        (!factionOrder.allowLoot || !underEquipped),
                );

                if (coverOrder) {
                    candidates.push({
                        kind: "cover-rescue",
                        state: "cover",
                        tier: IntentTier.support,
                        utility: 520 - distance(myPos, coverOrder.targetPos) * 3,
                        targetKey: `cover:${coverOrder.targetPlayerId}`,
                        reason: "cover-squad-revive",
                    });
                }
                if (urgentFactionOrder && factionOrder) {
                    candidates.push({
                        kind: "faction-order",
                        state: factionOrder.stance === "withdraw" ? "retreat" : "regroup",
                        tier: IntentTier.strategic,
                        utility: 620,
                        targetKey: `faction:${factionOrder.objectiveKind}`,
                        reason: "urgent-faction-order",
                    });
                }
                specialRoleMission = this.chooseSpecialRoleMission(
                    myPos,
                    factionOrder,
                    timestamp,
                );
                if (specialRoleMission) {
                    candidates.push({
                        kind: "special-role",
                        state: "regroup",
                        tier: IntentTier.strategic,
                        utility: specialRoleMission.utility,
                        targetKey: `role:${this.currentSpecialRole}:${specialRoleMission.reason}`,
                        reason: specialRoleMission.reason,
                    });
                }
                if (
                    formationTarget &&
                    distance(myPos, formationTarget) >
                        (config.mapAi
                            ? this.mapNavigator.formationDistance(config.regroupDistance)
                            : config.regroupDistance) *
                            this.modeStrategy.profile.formationMultiplier
                ) {
                    candidates.push({
                        kind: "formation",
                        state: "regroup",
                        tier: IntentTier.strategic,
                        utility: 520 + Math.min(120, distance(myPos, formationTarget) * 3),
                        targetKey: `formation:${this.squad.id}`,
                        reason: "squad-too-far",
                    });
                }
                if (this.duelModeActive) {
                    candidates.push({
                        kind: "duel-position",
                        state: "regroup",
                        tier: IntentTier.strategic,
                        utility: 610,
                        targetKey: `duel-search:${this.duelArenaRound}`,
                        reason: "search-or-flank-opponent",
                    });
                } else if (this.shouldControlLateRing(myPos, phase, enemyDistance)) {
                    candidates.push({
                        kind: "late-ring",
                        state: "regroup",
                        tier: IntentTier.strategic,
                        utility: 590,
                        targetKey: `ring:${phase}`,
                        reason: "late-ring-control",
                    });
                }

                // Under-equipped bots may loot before loose formation movement,
                // but not before an urgent faction withdrawal or revive cover.
                normalLoot = this.chooseLoot(myPos, timestamp);
                if (normalLoot) {
                    candidates.push({
                        kind: "loot",
                        state: "loot",
                        tier: underEquipped ? IntentTier.resource + 0.5 : IntentTier.resource,
                        utility:
                            (underEquipped ? 610 : 390) +
                            normalLoot.score -
                            normalLoot.distance * 0.55,
                        targetKey: `loot:${normalLoot.object.__id}`,
                        commitMs: underEquipped ? 1050 : 760,
                        reason: underEquipped ? "finish-core-loadout" : "valuable-nearby-loot",
                    });
                } else {
                    normalCrate = this.chooseCrate(myPos, enemyDistance, timestamp);
                    if (normalCrate) {
                        candidates.push({
                            kind: "break-crate",
                            state: "break-crate",
                            tier: underEquipped ? IntentTier.resource + 0.4 : IntentTier.resource,
                            utility:
                                (underEquipped ? 540 : 340) +
                                normalCrate.score -
                                normalCrate.distance * 0.7,
                            targetKey: `crate:${normalCrate.object.__id}`,
                            commitMs: underEquipped ? 1300 : 1000,
                            reason: underEquipped ? "seek-loadout-from-container" : "nearby-container",
                        });
                    }
                }

                if (
                    formationTarget &&
                    distance(myPos, formationTarget) >
                        (config.mapAi
                            ? this.mapNavigator.formationDistance(config.cohesionRadius)
                            : config.cohesionRadius) *
                            this.modeStrategy.profile.cohesionMultiplier
                ) {
                    candidates.push({
                        kind: "regroup",
                        state: "regroup",
                        tier: IntentTier.strategic,
                        utility: 400 + distance(myPos, formationTarget) * 1.7,
                        targetKey: `cohesion:${this.squad.id}`,
                        reason: "restore-squad-cohesion",
                    });
                }
                if (
                    factionOrder &&
                    factionCoordinator.shouldFollowOrder(factionOrder, myPos)
                ) {
                    candidates.push({
                        kind: "faction-order",
                        state: factionOrder.stance === "withdraw" ? "retreat" : "regroup",
                        tier: IntentTier.strategic,
                        utility: urgentFactionOrder ? 620 : 360,
                        targetKey: `faction:${factionOrder.objectiveKind}`,
                        reason: "faction-order",
                    });
                }
                candidates.push({
                    kind: "explore",
                    state: "explore",
                    tier: IntentTier.idle,
                    utility: 100,
                    targetKey: `explore:${Math.round(this.exploreTarget.x)}:${Math.round(this.exploreTarget.y)}`,
                    reason: "no-higher-value-intent",
                });
            }

            if (candidates.length === 0) {
                candidates.push({
                    kind: "explore",
                    state: "explore",
                    tier: IntentTier.idle,
                    utility: 0,
                    reason: "fallback",
                });
            }

            const decision = this.decisionBrain.choose(candidates, timestamp);
            if (config.debug) {
                const intentLog = `${decision.kind}|${decision.targetKey ?? ""}|${decision.reason ?? ""}`;
                if (intentLog !== this.lastIntentLog) {
                    this.lastIntentLog = intentLog;
                    console.log(
                        `[bot ${this.id}] intent=${decision.kind} target=${decision.targetKey ?? "-"} ` +
                            `reason=${decision.reason ?? "-"} retained=${decision.retained}`,
                    );
                }
            }
            this.setState(decision.state);
            switch (decision.kind as BotIntentKind) {
                case "heal-in-cover":
                    this.moveToHealingCover(myPos, healCoverTarget, healingThreat, timestamp);
                    break;
                case "heal":
                    if (healItem) this.useMedicine(healItem, myPos, enemy, timestamp);
                    break;
                case "counterfire":
                    if (ballisticThreat) this.counterfireFromTrajectory(myPos, ballisticThreat, timestamp);
                    break;
                case "urgent-loot":
                    if (urgentEquipmentLoot) this.collectLoot(myPos, urgentEquipmentLoot, timestamp);
                    break;
                case "vault-panel":
                    if (urgentVaultPanel) this.useVaultPanel(myPos, urgentVaultPanel, timestamp);
                    break;
                case "urgent-crate":
                    if (urgentEquipmentCrate) this.breakCrate(myPos, urgentEquipmentCrate, timestamp);
                    break;
                case "weapon-search":
                    this.searchForFactionWeapon(myPos, enemy, timestamp);
                    break;
                case "duel-throwable":
                    if (!enemy || !this.tryDuelThrowable(myPos, enemy, timestamp)) {
                        if (enemy) this.combat(myPos, enemy, timestamp, factionOrder);
                        else this.explore(myPos, timestamp);
                    }
                    break;
                case "duel-cover-shot":
                    if (duelCoverShot) this.engageTacticalObject(myPos, duelCoverShot, timestamp);
                    break;
                case "tactical-shot":
                    if (tacticalShot) this.engageTacticalObject(myPos, tacticalShot, timestamp);
                    break;
                case "combat":
                    if (enemy) this.combat(myPos, enemy, timestamp, factionOrder);
                    break;
                case "revive":
                    if (rescue) this.reviveTeammate(myPos, rescue, enemy, timestamp);
                    break;
                case "flush":
                    if (hiddenAttack) this.engageHiddenArea(myPos, hiddenAttack, timestamp);
                    break;
                case "hide":
                    if (hideChoice) this.moveIntoConcealment(myPos, hideChoice, enemy, timestamp);
                    break;
                case "cover-rescue":
                    if (coverOrder) this.coverRescue(myPos, coverOrder);
                    break;
                case "special-role":
                    if (specialRoleMission) {
                        this.followSpecialRoleMission(myPos, specialRoleMission, timestamp);
                    }
                    break;
                case "faction-order":
                    if (factionOrder) this.followFactionOrder(myPos, factionOrder, timestamp);
                    break;
                case "formation":
                case "regroup":
                    if (formationTarget) this.regroup(myPos, formationTarget);
                    else this.explore(myPos, timestamp);
                    break;
                case "duel-position":
                    this.handleDuelPositioning(myPos, enemy, timestamp);
                    break;
                case "late-ring":
                    this.controlLateGamePosition(myPos, null, timestamp);
                    break;
                case "loot":
                    if (normalLoot) this.collectLoot(myPos, normalLoot, timestamp);
                    else this.explore(myPos, timestamp);
                    break;
                case "break-crate":
                    if (normalCrate) this.breakCrate(myPos, normalCrate, timestamp);
                    else this.explore(myPos, timestamp);
                    break;
                case "explore":
                default:
                    this.explore(myPos, timestamp);
                    break;
            }
        }

        this.updateIndoorIdleEscape(me, myPos, enemy, timestamp);
        this.autoOpenDoor(myPos, timestamp);
        this.applyUnstuckOverride(timestamp);
        const commandDirection = this.movementDirectionFromOutput();
        if (commandDirection) {
            this.lastCommandDirection = v2.create(
                commandDirection.x,
                commandDirection.y,
            );
        }
        this.lastCommandMoving = this.isMoving();
    }

    private updateSquadSnapshot(me: GameObject, myPos: Vec2, timestamp: number): void {
        this.refreshSpecialRole(me, timestamp);
        const facing = normalize((me.data.dir as Vec2 | undefined) ?? this.output.aimDir);
        this.squad.updateMember({
            botId: this.id,
            playerId: this.activePlayerId,
            role: this.role,
            pos: myPos,
            dir: facing,
            health: this.local.health,
            downed: Boolean(me.data.downed),
            dead: Boolean(me.data.dead),
            underFire: timestamp - this.lastDamagedAt < 650,
            state: this.state,
            updatedAt: timestamp,
        });
        const ammoNeedType = this.currentAmmoNeedType();
        const currentTeamId = this.myTeamId();
        if (this.factionModeActive() && currentTeamId > 0) {
            const key = `bot:${this.id}`;
            if (ammoNeedType) {
                factionCoordinator.reportAmmoNeed({
                    key,
                    requesterBotId: this.id,
                    requesterPlayerId: this.activePlayerId,
                    teamId: currentTeamId,
                    ammoType: ammoNeedType,
                    pos: myPos,
                    human: false,
                    updatedAt: timestamp,
                });
            } else {
                factionCoordinator.clearAmmoNeed(currentTeamId, key);
            }
        } else {
            this.squad.reportBotAmmoNeed(
                this.id,
                this.activePlayerId,
                ammoNeedType,
                myPos,
                timestamp,
            );
        }

        this.factionTeamId = currentTeamId;
        if (this.factionModeActive() && this.factionTeamId > 0) {
            const currentEnemy = this.currentEnemyId
                ? this.objectPool.getObjById(this.currentEnemyId)
                : undefined;
            const enemyPos = currentEnemy?.data.pos as Vec2 | undefined;
            factionCoordinator.updateBot({
                botId: this.id,
                playerId: this.activePlayerId,
                teamId: this.factionTeamId,
                squadId: this.squad.id,
                squadSlot: this.squadSlot,
                role: this.role,
                doctrine: this.factionDoctrine,
                pos: myPos,
                dir: facing,
                health: this.local.health,
                boost: this.local.boost,
                downed: Boolean(me.data.downed),
                dead: Boolean(me.data.dead),
                underFire: timestamp - this.lastDamagedAt < 650,
                state: this.state,
                enemyTargetId: currentEnemy?.__id ?? 0,
                enemyDistance: enemyPos ? distance(myPos, enemyPos) : Infinity,
                updatedAt: timestamp,
                specialRole: this.currentSpecialRole,
                perks: [...this.knownPerksForObject(me, timestamp)],
            });
        }
    }

    private refreshSpecialRole(me: GameObject, timestamp: number): void {
        const nextRole = normalizeSpecialFactionRole(String(me.data.role ?? ""));
        if (nextRole === this.currentSpecialRole) return;
        this.currentSpecialRole = nextRole;
        this.specialRoleAssignedAt = timestamp;
        this.pendingSpecialAction = null;
        this.flareStagingPoint = null;
        this.flarePlanUntil = 0;
        this.leaderOpeningFlareDone = nextRole !== "leader";
        this.leaderOpeningFlareDeadline = nextRole === "leader" ? timestamp + 60000 : 0;
        this.flareOutdoorSince = 0;
        this.flareLastIndoorPos = null;
        this.flareShotVerificationUntil = 0;
        if ((config.factionDebug || config.debug) && nextRole !== this.lastSpecialRoleLog) {
            this.lastSpecialRoleLog = nextRole;
            console.log(`[bot ${this.id}] special faction role=${nextRole}`);
        }
    }

    private nearbyRoleStats(myPos: Vec2, radius: number, timestamp: number): NearbyRoleStats {
        let allies = 0;
        let enemies = 0;
        let alliesUnderFire = 0;
        let injuredAllies = 0;
        if (this.factionModeActive() && this.factionTeamId > 0) {
            for (const member of factionCoordinator.getNearbyMembers(
                this.factionTeamId,
                myPos,
                radius,
                timestamp,
            )) {
                if (member.botId === this.id || member.dead || member.downed) continue;
                allies += 1;
                if (member.underFire) alliesUnderFire += 1;
                if (member.health < 72) injuredAllies += 1;
            }
        } else {
            for (const object of this.objectPool.values(ObjectType.Player)) {
                const pos = object.data.pos as Vec2 | undefined;
                if (!pos || object.data.dead || distance(myPos, pos) > radius) continue;
                if (this.isTeammate(object.__id)) allies += 1;
                else enemies += 1;
            }
        }
        if (this.factionModeActive()) {
            for (const object of this.objectPool.values(ObjectType.Player)) {
                const pos = object.data.pos as Vec2 | undefined;
                if (
                    !pos ||
                    object.data.dead ||
                    this.isTeammate(object.__id) ||
                    distance(myPos, pos) > radius
                ) {
                    continue;
                }
                enemies += 1;
            }
        }
        return { allies, enemies, alliesUnderFire, injuredAllies };
    }

    private nearbyAlliesUnderAirstrike(
        myPos: Vec2,
        radius: number,
        timestamp: number,
    ): number {
        if (!this.airstrikeZones.length) return 0;
        let count = 0;
        const seen = new Set<number>();
        for (const object of this.objectPool.values(ObjectType.Player)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (
                !pos ||
                object.data.dead ||
                object.__id === this.activePlayerId ||
                !this.isTeammate(object.__id) ||
                distance(myPos, pos) > radius ||
                seen.has(object.__id)
            ) {
                continue;
            }
            if (
                this.airstrikeZones.some(
                    (zone) =>
                        zone.expiresAt > timestamp &&
                        distance(pos, zone.pos) <= zone.rad + 1.5,
                )
            ) {
                seen.add(object.__id);
                count += 1;
            }
        }
        return count;
    }

    private findWeaponSlot(type: string): number {
        return this.local.weapons.findIndex((weapon) => weapon?.type === type);
    }

    private findFlareWeaponSlot(): number {
        return this.local.weapons.findIndex((weapon) =>
            /^flare_gun(?:_dual)?$/.test(String(weapon?.type ?? "")),
        );
    }

    private totalFlareAmmo(): number {
        const slot = this.findFlareWeaponSlot();
        return (slot >= 0 ? Number(this.local.weapons[slot]?.ammo ?? 0) : 0) +
            Number(this.local.inventory.flare ?? 0);
    }

    private activeAirdropCount(): number {
        return this.objectPool.values(ObjectType.Airdrop).length;
    }

    private beginFlareShotVerification(timestamp: number, leaderShot: boolean): void {
        this.flareShotAmmoBefore = this.totalFlareAmmo();
        this.flareShotAirdropCountBefore = this.activeAirdropCount();
        this.flareShotVerificationUntil = timestamp + 2200;
        this.flareShotWasLeader = leaderShot;
    }

    /**
     * A local Shoot input is not proof that a flare was accepted: the server
     * rejects it while indoors. Only ammo consumption or a newly observed
     * airdrop confirms a successful deployment.
     */
    private verifyPendingFlareShot(timestamp: number): boolean {
        if (!this.flareShotVerificationUntil) return false;
        const confirmed =
            this.totalFlareAmmo() < this.flareShotAmmoBefore ||
            this.activeAirdropCount() > this.flareShotAirdropCountBefore;
        if (confirmed) {
            this.lastFlareAt = timestamp;
            this.lastGeneralFlareAt = timestamp;
            if (this.flareShotWasLeader) {
                this.leaderOpeningFlareDone = true;
                this.airdropDefenseUntil = timestamp + 34000;
            }
            this.flareStagingPoint = null;
            this.flarePlanUntil = 0;
            this.flareOutdoorSince = 0;
            this.flareLastIndoorPos = null;
            this.flareShotVerificationUntil = 0;
            this.flareShotWasLeader = false;
            return true;
        }
        if (timestamp >= this.flareShotVerificationUntil) {
            // Rejected/dropped input: permit another full outdoor check and retry.
            this.flareShotVerificationUntil = 0;
            this.flareShotWasLeader = false;
            this.flareOutdoorSince = 0;
        }
        return false;
    }

    private isFriendlyFactionSide(point: Vec2, tolerance = 0): boolean {
        if (!this.factionModeActive()) return true;
        const teamId = this.myTeamId();
        const home = factionCoordinator.getHomeAnchor(teamId) ?? this.spawnPosition;
        if (!home) return true;
        const center = v2.create(this.mapWidth * 0.5, this.mapHeight * 0.5);
        const homeDirection = normalize(sub(home, center), v2.create(teamId === 1 ? -1 : 1, 0));
        return dot(sub(point, center), homeDirection) >= -tolerance;
    }

    private refineFriendlyFlareStagingPoint(
        desired: Vec2,
        myPos: Vec2,
        timestamp: number,
    ): Vec2 {
        if (!this.factionModeActive()) return desired;
        const teamId = this.myTeamId();
        const mapCenter = v2.create(this.mapWidth * 0.5, this.mapHeight * 0.5);
        const home = factionCoordinator.getHomeAnchor(teamId) ?? this.spawnPosition ?? myPos;
        const rear = normalize(sub(home, mapCenter), v2.create(teamId === 1 ? -1 : 1, 0));
        const side = v2.create(-rear.y, rear.x);
        const circle = this.currentGasCircle();
        const margin = 18;
        const candidates: Vec2[] = [];
        const pushCandidate = (candidate: Vec2): void => {
            candidates.push(v2.create(
                clamp(candidate.x, margin, this.mapWidth - margin),
                clamp(candidate.y, margin, this.mapHeight - margin),
            ));
        };

        pushCandidate(desired);
        pushCandidate(lerp(desired, home, 0.26));
        for (const rearDistance of [8, 14, 22, 30]) {
            pushCandidate(add(desired, mul(rear, rearDistance)));
            pushCandidate(add(add(desired, mul(rear, rearDistance * 0.72)), mul(side, rearDistance * 0.55)));
            pushCandidate(add(add(desired, mul(rear, rearDistance * 0.72)), mul(side, -rearDistance * 0.55)));
        }

        let best = candidates[0] ?? desired;
        let bestScore = -Infinity;
        for (const candidate of candidates) {
            const friendlyDepth = dot(sub(candidate, mapCenter), rear);
            const friendlySide = this.isFriendlyFactionSide(candidate, 1.5);
            const roof = this.currentRoofZoneAt(candidate);
            const structureDistance = this.nearestStructureDistance(candidate);
            const enemyCount = this.enemyClusterAt(candidate, 26);
            const allyCount = this.friendlyClusterAt(candidate, 24);
            const safeOverflow = circle
                ? Math.max(0, distance(candidate, circle.center) - Math.max(8, circle.radius - 8))
                : 0;
            const recentAirstrike = this.airstrikeZones.some(
                (zone) => zone.expiresAt > timestamp && distance(candidate, zone.pos) <= zone.rad + 5,
            );
            const score =
                friendlyDepth * 7.5 -
                distance(candidate, desired) * 1.35 -
                (friendlySide ? 0 : 2400) -
                (roof ? 1800 : 0) -
                Math.max(0, 10 - structureDistance) * 92 -
                enemyCount * 420 +
                Math.min(4, allyCount) * 32 -
                safeOverflow * 240 -
                (recentAirstrike ? 2200 : 0);
            if (score > bestScore) {
                bestScore = score;
                best = candidate;
            }
        }
        return best;
    }

    private isMilitaryAirdropShell(object: GameObject): boolean {
        if (object.__type !== ObjectType.Obstacle) return false;
        const data = object.data;
        return /^airdrop_crate_0[34]/i.test(String(data.type ?? "")) && !data.dead;
    }

    private isMilitaryAirdropCrate(object: GameObject): boolean {
        return (
            this.isMilitaryAirdropShell(object) &&
            Boolean(object.data.button?.canUse) &&
            !Boolean(object.data.button?.onOff)
        );
    }

    private isMilitaryAirdropPayload(object: GameObject): boolean {
        if (object.__type !== ObjectType.Obstacle || object.data.dead) return false;
        return /^crate_1[23]$/i.test(String(object.data.type ?? ""));
    }

    private nearestAirdrop(myPos: Vec2): AirdropTarget | null {
        let best: AirdropTarget | null = null;
        const consider = (object: GameObject, landed: boolean, military: boolean): void => {
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos) return;
            const candidate: AirdropTarget = {
                object,
                distance: distance(myPos, pos),
                landed,
                military,
                friendlySide: this.isFriendlyFactionSide(pos, 7),
            };
            if (!best || candidate.distance < best.distance) best = candidate;
        };
        for (const object of this.objectPool.values(ObjectType.Airdrop)) {
            consider(object, false, true);
        }
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            if (this.isMilitaryAirdropShell(object) || this.isMilitaryAirdropPayload(object)) {
                consider(object, true, true);
            }
        }
        return best;
    }

    private chooseMilitaryAirdropCrate(
        myPos: Vec2,
        enemyDistance: number,
        timestamp: number,
    ): AirdropTarget | null {
        if (
            !this.factionModeActive() ||
            enemyDistance < 13 ||
            timestamp - this.lastDamagedAt < 500 ||
            (this.currentSpecialRole === "leader" && !this.leaderOpeningFlareDone)
        ) {
            return null;
        }

        const locked = this.currentAirdropCrateId
            ? this.objectPool.getObjById(this.currentAirdropCrateId)
            : undefined;
        if (
            locked &&
            timestamp < this.airdropCrateLockUntil &&
            this.isMilitaryAirdropCrate(locked)
        ) {
            const pos = locked.data.pos as Vec2;
            const candidate: AirdropTarget = {
                object: locked,
                distance: distance(myPos, pos),
                landed: true,
                military: true,
                friendlySide: this.isFriendlyFactionSide(pos, 7),
            };
            if (
                (candidate.friendlySide || this.friendlyClusterAt(pos, 25) >= 2) &&
                this.squad.reserveCrate(locked.__id, this.id, 1200, timestamp)
            ) {
                return candidate;
            }
        }

        let best: AirdropTarget | null = null;
        let bestScore = -Infinity;
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            if (!this.isMilitaryAirdropCrate(object)) continue;
            const pos = object.data.pos as Vec2;
            const dist = distance(myPos, pos);
            if (dist > 92) continue;
            const friendlySide = this.isFriendlyFactionSide(pos, 7);
            if (!friendlySide && this.friendlyClusterAt(pos, 25) < 2) continue;
            if (dist > 4 && !this.canNavigateResourcePath(myPos, pos, object.__id, object.__id)) {
                continue;
            }
            const roleBonus =
                this.currentSpecialRole === "recon" ||
                this.currentSpecialRole === "lieutenant" ||
                this.currentSpecialRole === "grenadier" ||
                this.currentSpecialRole === "none"
                    ? 55
                    : this.currentSpecialRole === "leader"
                      ? -25
                      : -45;
            const score = 980 + roleBonus + (friendlySide ? 70 : 0) - dist * 4.2;
            if (score <= bestScore) continue;
            if (!this.squad.reserveCrate(object.__id, this.id, score, timestamp)) continue;
            if (best) this.squad.releaseCrate(best.object.__id, this.id);
            best = { object, distance: dist, landed: true, military: true, friendlySide };
            bestScore = score;
        }
        if (best) {
            this.currentAirdropCrateId = best.object.__id;
            this.airdropCrateLockUntil = timestamp + 9000;
        }
        return best;
    }

    private chooseMilitaryAirdropPayload(
        myPos: Vec2,
        enemyDistance: number,
        timestamp: number,
    ): CrateChoice | null {
        if (
            !this.factionModeActive() ||
            enemyDistance < 10 ||
            timestamp - this.lastDamagedAt < 600
        ) {
            return null;
        }
        const meleeType = String(
            this.local.weapons[GameConfig.WeaponSlot.Melee]?.type ?? "fists",
        );
        let best: CrateChoice | null = null;
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            if (!this.isMilitaryAirdropPayload(object)) continue;
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos || Number(object.data.layer ?? 0) !== this.myLayer()) continue;
            const dist = distance(myPos, pos);
            if (dist > 96) continue;
            const friendlySide = this.isFriendlyFactionSide(pos, 8);
            if (!friendlySide && this.friendlyClusterAt(pos, 28) < 2) continue;
            if (
                dist > 4.5 &&
                !this.canNavigateResourcePath(myPos, pos, object.__id, object.__id)
            ) {
                continue;
            }
            const plan = resourceBreakPlan(
                meleeType,
                String(object.data.type ?? ""),
                clamp(Number(object.data.healthT ?? 1), 0.01, 1),
                Number(object.data.scale ?? 1),
                28,
            );
            if (!plan?.feasible) continue;
            const roleBonus =
                this.currentSpecialRole === "recon" ||
                this.currentSpecialRole === "lieutenant" ||
                this.currentSpecialRole === "grenadier" ||
                this.currentSpecialRole === "none"
                    ? 110
                    : this.currentSpecialRole === "leader"
                      ? -45
                      : -20;
            const score =
                1550 +
                roleBonus +
                (friendlySide ? 100 : 0) +
                plan.expectedLootValue * 1.7 -
                plan.estimatedHits * 7 -
                dist * 4.6;
            if (best && score <= best.score) continue;
            if (!this.squad.reserveCrate(object.__id, this.id, score, timestamp)) continue;
            if (best) this.squad.releaseCrate(best.object.__id, this.id);
            best = {
                object,
                distance: dist,
                score,
                estimatedHits: plan.estimatedHits,
                expectedValue: plan.expectedLootValue,
                searchBand: dist <= 12 ? "near" : dist <= 34 ? "mid" : "far",
                inOpeningSweep: false,
            };
        }
        if (best) {
            if (this.currentCrateId && this.currentCrateId !== best.object.__id) {
                this.squad.releaseCrate(this.currentCrateId, this.id);
            }
            this.currentCrateId = best.object.__id;
            this.crateLockUntil = timestamp + clamp(3500 + best.distance * 70, 4200, 10500);
        }
        return best;
    }

    private useMilitaryAirdropCrate(
        myPos: Vec2,
        target: AirdropTarget,
        timestamp: number,
    ): boolean {
        const object = this.objectPool.getObjById(target.object.__id);
        if (!object || !this.isMilitaryAirdropCrate(object)) {
            this.squad.releaseCrate(target.object.__id, this.id);
            this.currentAirdropCrateId = 0;
            this.airdropCrateLockUntil = 0;
            return false;
        }
        const pos = object.data.pos as Vec2;
        const dist = distance(myPos, pos);
        const definition = MapObjectDefs[String(object.data.type ?? "")] as AnyDef | undefined;
        const interaction = interactionApproachPlan({
            definition,
            objectPos: pos,
            objectOri: Number(object.data.ori ?? 0),
            objectScale: Number(object.data.scale ?? 1),
            actorPos: myPos,
            actorRadius: GameConfig.player.radius,
        });
        this.output.aimDir = normalize(sub(pos, myPos), this.output.aimDir);
        this.output.mouseLen = clamp(dist * 8, 10, net.Constants.MouseMaxDist);
        if (!interaction.canInteract) {
            this.moveDirection(
                this.steerToward(
                    myPos,
                    interaction.approachPoint,
                    timestamp,
                    object.__id,
                    object.__id,
                    true,
                ),
            );
            return true;
        }
        this.output.movement = EMPTY_MOVEMENT();
        this.output.shootStart = false;
        this.output.shootHold = false;
        if (timestamp - this.lastAirdropInteractAt >= 850) {
            this.addInput(GameConfig.Input.Interact);
            this.lastAirdropInteractAt = timestamp;
        }
        this.airdropCrateLockUntil = timestamp + 4500;
        return true;
    }

    private nearestStructureDistance(point: Vec2): number {
        let best = Infinity;
        for (const type of [ObjectType.Building, ObjectType.Structure, ObjectType.Obstacle]) {
            for (const object of this.objectPool.values(type)) {
                const pos = object.data.pos as Vec2 | undefined;
                if (!pos || Number(object.data.layer ?? 0) !== this.myLayer()) continue;
                if (type === ObjectType.Obstacle) {
                    const objectType = String(object.data.type ?? "");
                    if (!/wall|house|bunker|warehouse|container|tree|rock|stone/i.test(objectType)) {
                        continue;
                    }
                }
                best = Math.min(best, distance(point, pos));
            }
        }
        return best;
    }

    private queueSpecialAction(
        kind: PendingSpecialAction["kind"],
        weaponType: string,
        target: Vec2,
        timestamp: number,
    ): void {
        this.pendingSpecialAction = {
            kind,
            weaponType,
            target: v2.create(target.x, target.y),
            createdAt: timestamp,
            expiresAt: timestamp + 2600,
        };
    }

    private continueSpecialAction(myPos: Vec2, timestamp: number): boolean {
        this.verifyPendingFlareShot(timestamp);
        if (this.flareShotVerificationUntil > timestamp) {
            this.output.movement = EMPTY_MOVEMENT();
            this.output.shootStart = false;
            this.output.shootHold = false;
            return true;
        }

        const action = this.pendingSpecialAction;
        if (!action) return false;
        if (timestamp > action.expiresAt) {
            this.pendingSpecialAction = null;
            return false;
        }

        if (action.kind === "flare") {
            if (this.myLayer() !== 0) {
                this.pendingSpecialAction = null;
                return false;
            }
            if (this.ensureOutdoorFlarePosition(myPos, action.target, timestamp)) {
                action.expiresAt = timestamp + 3200;
                return true;
            }
            // Re-check immediately before equip/fire. Indoor state can change on
            // the doorway tick after the movement planner returned.
            if (!this.isStrictlyOutdoorForFlare(myPos)) {
                action.expiresAt = timestamp + 3200;
                return true;
            }
        }

        let slot = action.kind === "flare"
            ? this.findFlareWeaponSlot()
            : this.findWeaponSlot(action.weaponType);
        if (action.kind === "throw") {
            slot = GameConfig.WeaponSlot.Throwable;
            if (action.weaponType === "smoke" && this.local.weapons[slot]?.type !== "smoke") {
                this.addInput(GameConfig.Input.EquipSmokeGrenade);
                return true;
            }
            if (action.weaponType === "frag" && this.local.weapons[slot]?.type !== "frag") {
                this.addInput(GameConfig.Input.EquipFragGrenade);
                return true;
            }
            if (action.weaponType === "mirv" && this.local.weapons[slot]?.type !== "mirv") {
                this.addInput(GameConfig.Input.EquipThrowable);
                return true;
            }
        }
        if (slot < 0) {
            this.pendingSpecialAction = null;
            return false;
        }
        if (this.local.curWeapIdx !== slot) {
            this.equipSlot(slot);
            return true;
        }

        if (action.kind === "flare") {
            const clipAmmo = Number(this.local.weapons[slot]?.ammo ?? 0);
            if (clipAmmo <= 0 && Number(this.local.inventory.flare ?? 0) > 0) {
                this.addInput(GameConfig.Input.Reload);
                this.output.movement = EMPTY_MOVEMENT();
                return true;
            }
            if (clipAmmo <= 0 || !this.isStrictlyOutdoorForFlare(myPos)) {
                this.pendingSpecialAction = null;
                this.flareOutdoorSince = 0;
                return false;
            }
        }

        const direction = normalize(sub(action.target, myPos));
        this.output.aimDir = direction;
        this.output.mouseLen = clamp(distance(myPos, action.target) * 8, 10, net.Constants.MouseMaxDist);
        this.output.movement = EMPTY_MOVEMENT();
        this.output.shootStart = true;
        this.output.shootHold = false;
        this.pendingSpecialAction = null;

        if (action.kind === "flare") {
            this.beginFlareShotVerification(
                timestamp,
                this.currentSpecialRole === "leader" && !this.leaderOpeningFlareDone,
            );
        } else if (action.kind === "bugle") {
            this.lastBugleAt = timestamp;
        } else {
            this.lastThrowableAt = timestamp;
        }
        return true;
    }

    /**
     * Returns true while the bot must keep moving/waiting before a flare can be
     * fired. The authoritative player `indoors` flag is used in addition to roof
     * zones, because a large building can be far from its structural centre while
     * still rejecting the flare on the server.
     */
    private ensureOutdoorFlarePosition(
        myPos: Vec2,
        finalTarget: Vec2,
        timestamp: number,
    ): boolean {
        if (!this.isStrictlyOutdoorForFlare(myPos)) {
            this.flareOutdoorSince = 0;
            this.flareLastIndoorPos = v2.create(myPos.x, myPos.y);
            if (!this.roomEscapeDoorId) {
                const door = this.bestUsableDoorToward(myPos, finalTarget, 42, timestamp);
                if (door) this.beginRoomEscape(door, myPos, finalTarget, timestamp);
            }
            if (this.roomEscapeDoorId) {
                const door = this.objectPool.getObjById(this.roomEscapeDoorId);
                const doorPos = door?.data.pos as Vec2 | undefined;
                if (door && doorPos) {
                    const direction = normalize(sub(doorPos, myPos), this.output.aimDir);
                    this.moveDirection(direction);
                    this.output.aimDir = direction;
                }
            } else {
                const probe = this.bestIndoorProbeDirection(myPos, finalTarget);
                this.moveDirection(probe);
                this.output.aimDir = probe;
            }
            this.output.shootStart = false;
            this.output.shootHold = false;
            return true;
        }

        // Crossing the indoor flag boundary can still leave the player collider in
        // the doorway. Walk several units into open ground before arming the flare.
        if (this.flareLastIndoorPos) {
            const away = normalize(
                sub(myPos, this.flareLastIndoorPos),
                normalize(sub(finalTarget, myPos), this.output.aimDir),
            );
            if (distance(myPos, this.flareLastIndoorPos) < 4.2) {
                this.moveDirection(away);
                this.output.aimDir = away;
                this.output.shootStart = false;
                this.output.shootHold = false;
                return true;
            }
            this.flareLastIndoorPos = null;
            this.flareOutdoorSince = 0;
        }

        if (!this.flareOutdoorSince) {
            this.flareOutdoorSince = timestamp;
            this.output.movement = EMPTY_MOVEMENT();
            return true;
        }
        if (timestamp - this.flareOutdoorSince < 1000) {
            this.output.movement = EMPTY_MOVEMENT();
            this.output.shootStart = false;
            this.output.shootHold = false;
            return true;
        }
        return false;
    }

    private enemyClusterAt(center: Vec2, radius: number): number {
        let count = 0;
        for (const object of this.objectPool.values(ObjectType.Player)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (
                !pos ||
                object.data.dead ||
                this.isTeammate(object.__id) ||
                Number(object.data.layer ?? 0) !== this.myLayer()
            ) {
                continue;
            }
            if (distance(center, pos) <= radius) count += 1;
        }
        return count;
    }

    private friendlyClusterAt(center: Vec2, radius: number): number {
        let count = 0;
        for (const object of this.objectPool.values(ObjectType.Player)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (
                !pos ||
                object.data.dead ||
                !this.isTeammate(object.__id) ||
                object.__id === this.activePlayerId
            ) {
                continue;
            }
            if (distance(center, pos) <= radius) count += 1;
        }
        return count;
    }

    private friendlyLeaderNear(point: Vec2, radius: number): boolean {
        for (const object of this.objectPool.values(ObjectType.Player)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (
                !pos ||
                object.data.dead ||
                !this.isTeammate(object.__id) ||
                normalizeSpecialFactionRole(String(object.data.role ?? "")) !== "leader"
            ) {
                continue;
            }
            if (distance(point, pos) <= radius) return true;
        }
        return false;
    }

    private defendFriendlyAirdrop(
        myPos: Vec2,
        drop: AirdropTarget,
        enemy: TargetChoice | null,
        order: FactionOrder | null,
        timestamp: number,
    ): boolean {
        const dropPos = drop.object.data.pos as Vec2 | undefined;
        if (
            !dropPos ||
            (!drop.friendlySide && !this.friendlyLeaderNear(dropPos, 34) && this.friendlyClusterAt(dropPos, 25) < 2)
        ) {
            return false;
        }
        if (enemy && enemy.distance < 24) return false;

        const roleRadius: Record<SpecialFactionRole, number> = {
            none: 12,
            leader: 12,
            lieutenant: 10,
            medic: 16,
            marksman: 21,
            recon: 18,
            grenadier: 11,
            bugler: 15,
            last_man: 13,
        };
        const roleAngle: Record<SpecialFactionRole, number> = {
            none: 0,
            leader: 0,
            lieutenant: 0,
            medic: Math.PI,
            marksman: Math.PI * 0.72,
            recon: -Math.PI * 0.58,
            grenadier: Math.PI * 0.22,
            bugler: -Math.PI * 0.82,
            last_man: Math.PI * 0.35,
        };
        const front = order
            ? normalize(sub(order.objective, dropPos), fromAngle(this.id * 0.41))
            : fromAngle(this.id * 0.41);
        const baseAngle = angleOf(front) + roleAngle[this.currentSpecialRole];
        const laneJitter = ((this.id % 5) - 2) * 0.13;
        const desired = add(
            dropPos,
            mul(fromAngle(baseAngle + laneJitter), roleRadius[this.currentSpecialRole]),
        );
        if (drop.distance < 8.5) {
            this.moveDirection(normalize(sub(myPos, dropPos)));
        } else if (distance(myPos, desired) > 2.8) {
            const direction = config.mapAi
                ? this.mapNavigator.adjustStrategicDirection(
                      myPos,
                      desired,
                      this.currentMapPhase(),
                      this.role,
                      timestamp,
                  )
                : normalize(sub(desired, myPos));
            this.moveDirection(
                this.applyAdrenalineMovement(
                    myPos,
                    direction,
                    desired,
                    "airdrop",
                    timestamp,
                    true,
                ),
            );
        } else {
            this.output.movement = EMPTY_MOVEMENT();
        }
        this.output.aimDir = enemy
            ? normalize(sub(enemy.object.data.pos as Vec2, myPos))
            : front;
        return true;
    }

    private pingPosition(myPos: Vec2, target: Vec2, timestamp: number): void {
        if (timestamp - this.lastTeamPingAt < 5000) return;
        this.output.aimDir = normalize(sub(target, myPos));
        this.output.mouseLen = clamp(distance(myPos, target) * 8, 12, net.Constants.MouseMaxDist);
        this.addInput(GameConfig.Input.TeamPingSingle);
        this.lastTeamPingAt = timestamp;
    }

    private handleSpecialRoleAction(
        myPos: Vec2,
        enemy: TargetChoice | null,
        rescue: RescueAssignment | null,
        order: FactionOrder | null,
        outsideGas: boolean,
        underAirstrike: boolean,
        timestamp: number,
    ): boolean {
        if (!this.factionModeActive()) return false;
        if (outsideGas || underAirstrike || (enemy?.distance ?? Infinity) < 6.5) {
            this.pendingSpecialAction = null;
            return false;
        }

        const leaderOpeningWindow =
            this.currentSpecialRole === "leader" &&
            !this.leaderOpeningFlareDone;

        const nearestDrop = this.nearestAirdrop(myPos);
        if (nearestDrop && !nearestDrop.landed && nearestDrop.distance < 9.5) {
            const dropPos = nearestDrop.object.data.pos as Vec2;
            this.output.aimDir = normalize(sub(dropPos, myPos));
            this.moveDirection(normalize(sub(myPos, dropPos)));
            return true;
        }
        if (this.continueSpecialAction(myPos, timestamp)) return true;

        // Ordinary 50v50 soldiers also support a friendly military airdrop. A
        // deterministic subset forms the security ring while the squad-reserved
        // opener interacts with the crate, avoiding a 40-bot pile-up.
        if (this.currentSpecialRole === "none") {
            const assignedSupport = nearestDrop
                ? (this.id + nearestDrop.object.__id) % 4 === 0
                : false;
            if (
                assignedSupport &&
                nearestDrop &&
                nearestDrop.distance < 56 &&
                this.defendFriendlyAirdrop(myPos, nearestDrop, enemy, order, timestamp)
            ) {
                return true;
            }
            return false;
        }

        const committedResource =
            (this.currentCrateId > 0 && timestamp < this.crateLockUntil) ||
            (this.currentLootId > 0 && timestamp < this.lootLockUntil);
        // Special-role formation and utility actions must not starve an already
        // reserved resource target. The only exception is the leader's one-time
        // opening flare deployment, which is intentionally a match-opening duty.
        if (committedResource && !leaderOpeningWindow) return false;

        const enemyDistance = enemy?.distance ?? Infinity;
        const roleStats = this.nearbyRoleStats(myPos, 34, timestamp);

        if (
            this.currentSpecialRole !== "leader" &&
            nearestDrop &&
            nearestDrop.distance < 38 &&
            this.defendFriendlyAirdrop(myPos, nearestDrop, enemy, order, timestamp)
        ) {
            return true;
        }

        if (
            this.currentSpecialRole === "medic" &&
            rescue &&
            enemyDistance >= 13 &&
            enemyDistance <= 42 &&
            timestamp - this.lastThrowableAt > 9000 &&
            Number(this.local.inventory.smoke ?? 0) > 0 &&
            this.friendlyClusterAt(rescue.targetPos, 3.4) <= 2
        ) {
            this.queueSpecialAction("throw", "smoke", rescue.targetPos, timestamp);
            return this.continueSpecialAction(myPos, timestamp);
        }

        if (
            (this.currentSpecialRole === "grenadier" || this.currentSpecialRole === "last_man") &&
            enemy
        ) {
            const targetPos = enemy.object.data.pos as Vec2;
            const enemyPerks = this.knownPerksForObject(enemy.object, timestamp);
            const enemyHasFlak = this.hasPerk(enemyPerks, "flak_jacket");
            const grenade = chooseGrenade({
                enemyDistance,
                enemyCluster: this.enemyClusterAt(targetPos, 7.5),
                friendlyCluster: this.friendlyClusterAt(targetPos, 6.5),
                hasMirv:
                    Number(this.local.inventory.mirv ?? 0) > 0 ||
                    this.local.weapons[GameConfig.WeaponSlot.Throwable]?.type === "mirv",
                hasFrag:
                    Number(this.local.inventory.frag ?? 0) > 0 ||
                    this.local.weapons[GameConfig.WeaponSlot.Throwable]?.type === "frag",
                underFire: timestamp - this.lastDamagedAt < 700,
                phase: this.currentMapPhase(),
                timestamp,
                lastThrowAt: this.lastThrowableAt,
            });
            if (
                grenade.use &&
                (!enemyHasFlak || this.enemyClusterAt(targetPos, 7.5) >= 3 || this.currentSpecialRole === "last_man")
            ) {
                this.queueSpecialAction("throw", grenade.type, targetPos, timestamp);
                return this.continueSpecialAction(myPos, timestamp);
            }
        }

        if (this.currentSpecialRole === "bugler") {
            const bugleSlot = this.findWeaponSlot("bugle");
            if (
                shouldSoundBugle({
                    health: this.local.health,
                    enemyDistance,
                    nearbyAllies: roleStats.allies,
                    nearbyEnemies: roleStats.enemies,
                    alliesUnderFire: roleStats.alliesUnderFire,
                    alliesUnderAirstrike: this.nearbyAlliesUnderAirstrike(myPos, 36, timestamp),
                    stance: order?.stance ?? "hold",
                    phase: this.currentMapPhase(),
                    hasBugle: bugleSlot >= 0,
                    bugleAmmo: bugleSlot >= 0 ? Number(this.local.weapons[bugleSlot]?.ammo ?? 0) : 0,
                    timestamp,
                    lastBugleAt: this.lastBugleAt,
                })
            ) {
                const target = enemy
                    ? (enemy.object.data.pos as Vec2)
                    : order?.objective ?? add(myPos, this.output.aimDir);
                this.queueSpecialAction("bugle", "bugle", target, timestamp);
                this.pingPosition(myPos, target, timestamp);
                return this.continueSpecialAction(myPos, timestamp);
            }
        }

        if (this.currentSpecialRole === "leader") {
            if (enemy && enemy.visible && (enemy.object.data.role || enemy.distance < 32)) {
                this.pingPosition(myPos, enemy.object.data.pos as Vec2, timestamp);
            }
            const flareSlot = this.findFlareWeaponSlot();
            const currentCircle = this.currentGasCircle();
            const decision = planLeaderFlare({
                position: myPos,
                mapWidth: this.mapWidth,
                mapHeight: this.mapHeight,
                phase: this.currentMapPhase(),
                health: this.local.health,
                enemyDistance,
                outsideGas,
                underAirstrike,
                indoors: this.isIndoorsNow(myPos),
                nearbyAllies: roleStats.allies,
                nearbyEnemies: roleStats.enemies,
                hasFlareGun: flareSlot >= 0,
                flareAmmo:
                    flareSlot >= 0
                        ? Number(this.local.weapons[flareSlot]?.ammo ?? 0) +
                          Number(this.local.inventory.flare ?? 0)
                        : 0,
                nearestAirdropDistance: nearestDrop?.distance ?? Infinity,
                nearestStructureDistance: this.nearestStructureDistance(myPos),
                safeCenter: currentCircle?.center ?? null,
                safeRadius: currentCircle?.radius ?? null,
                formationAnchor: order?.formationAnchor ?? null,
                objective: order?.objective ?? null,
                homeAnchor: factionCoordinator.getHomeAnchor(this.factionTeamId),
                timestamp,
                lastFlareAt: this.lastFlareAt,
                openingDeployment: leaderOpeningWindow,
            });
            if (decision.use) {
                if (!this.flareStagingPoint || timestamp > this.flarePlanUntil) {
                    const refined = this.refineFriendlyFlareStagingPoint(
                        v2.create(decision.stagingPoint.x, decision.stagingPoint.y),
                        myPos,
                        timestamp,
                    );
                    this.flareStagingPoint = refined;
                    this.flarePlanUntil = timestamp + (this.isIndoorsNow(myPos) ? 24000 : 18000);
                }
                if (this.isIndoorsNow(myPos)) {
                    return this.ensureOutdoorFlarePosition(
                        myPos,
                        this.flareStagingPoint,
                        timestamp,
                    );
                }
                const staging = this.flareStagingPoint;
                const stagingDistance = distance(myPos, staging);
                if (stagingDistance > 3.2) {
                    const direction = config.mapAi
                        ? this.mapNavigator.adjustStrategicDirection(
                              myPos,
                              staging,
                              this.currentMapPhase(),
                              this.role,
                              timestamp,
                          )
                        : normalize(sub(staging, myPos));
                    this.output.aimDir = direction;
                    this.moveDirection(direction);
                    return true;
                }
                if (
                    !this.isIndoorsNow(myPos) &&
                    this.myLayer() === 0 &&
                    !this.ensureOutdoorFlarePosition(myPos, staging, timestamp)
                ) {
                    const aimPoint = order?.objective ?? add(myPos, this.output.aimDir);
                    this.queueSpecialAction("flare", "flare_gun", aimPoint, timestamp);
                    this.pingPosition(myPos, myPos, timestamp);
                    return this.continueSpecialAction(myPos, timestamp);
                }
            }

            if (timestamp < this.airdropDefenseUntil && nearestDrop && nearestDrop.distance < 34) {
                const dropPos = nearestDrop.object.data.pos as Vec2;
                const ringDirection = normalize(sub(myPos, dropPos), fromAngle(this.id * 0.77));
                const desired = add(dropPos, mul(ringDirection, 12));
                if (nearestDrop.distance < 8) {
                    this.moveDirection(ringDirection);
                } else if (distance(myPos, desired) > 2.5) {
                    const direction = config.mapAi
                        ? this.mapNavigator.adjustStrategicDirection(
                              myPos,
                              desired,
                              this.currentMapPhase(),
                              this.role,
                              timestamp,
                          )
                        : normalize(sub(desired, myPos));
                    this.moveDirection(direction);
                } else {
                    this.output.movement = EMPTY_MOVEMENT();
                }
                this.output.aimDir = enemy
                    ? normalize(sub(enemy.object.data.pos as Vec2, myPos))
                    : normalize(sub(dropPos, myPos));
                this.pingPosition(myPos, dropPos, timestamp);
                return true;
            }
        }

        return false;
    }

    private nearestFriendlySpecialRole(
        myPos: Vec2,
        role: SpecialFactionRole,
        maxDistance: number,
    ): GameObject | null {
        let best: GameObject | null = null;
        let bestDistance = maxDistance;
        for (const object of this.objectPool.values(ObjectType.Player)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (
                !pos ||
                object.__id === this.activePlayerId ||
                object.data.dead ||
                !this.isTeammate(object.__id) ||
                normalizeSpecialFactionRole(String(object.data.role ?? "")) !== role
            ) {
                continue;
            }
            const dist = distance(myPos, pos);
            if (dist < bestDistance) {
                best = object;
                bestDistance = dist;
            }
        }
        return best;
    }

    private nearestInjuredFriendly(myPos: Vec2, maxDistance: number): GameObject | null {
        let best: GameObject | null = null;
        let bestScore = Number.NEGATIVE_INFINITY;
        for (const object of this.objectPool.values(ObjectType.Player)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (
                !pos ||
                object.__id === this.activePlayerId ||
                object.data.dead ||
                object.data.downed ||
                !this.isTeammate(object.__id)
            ) {
                continue;
            }
            const dist = distance(myPos, pos);
            const directHealth = Number(object.data.health);
            const healthT = Number(object.data.healthT);
            const health = Number.isFinite(directHealth)
                ? directHealth
                : Number.isFinite(healthT)
                  ? healthT * 100
                  : 100;
            if (dist > maxDistance || health >= 78) continue;
            const score = (100 - health) * 2.2 - dist;
            if (score > bestScore) {
                best = object;
                bestScore = score;
            }
        }
        return best;
    }

    private chooseSpecialRoleMission(
        myPos: Vec2,
        order: FactionOrder | null,
        timestamp: number,
    ): SpecialRoleMission | null {
        if (
            !order ||
            !this.factionModeActive() ||
            this.currentSpecialRole === "none" ||
            (this.currentCrateId > 0 && timestamp < this.crateLockUntil) ||
            (this.currentLootId > 0 && timestamp < this.lootLockUntil) ||
            this.hasActiveOpeningResourceSweep(timestamp)
        ) {
            return null;
        }

        const front = normalize(
            sub(order.objective, order.formationAnchor),
            normalize(sub(order.objective, myPos), fromAngle(this.id * 0.37)),
        );
        const side = mul(perpendicular(front), this.id % 2 === 0 ? 1 : -1);
        let target = order.formationAnchor;
        let holdRadius = 4.5;
        let utility = 410;
        let reason = "role-formation";

        switch (this.currentSpecialRole) {
            case "leader": {
                if (!this.leaderOpeningFlareDone) return null;
                target = add(order.formationAnchor, mul(front, -6));
                holdRadius = 5.5;
                utility = 455;
                reason = "leader-rear-command";
                break;
            }
            case "lieutenant": {
                const leader = this.nearestFriendlySpecialRole(myPos, "leader", 70);
                const leaderPos = leader?.data.pos as Vec2 | undefined;
                target = leaderPos
                    ? add(leaderPos, add(mul(front, 5.5), mul(side, 2.5)))
                    : add(order.formationAnchor, add(mul(front, 4), mul(side, 4)));
                holdRadius = 4;
                utility = leaderPos ? 515 : 430;
                reason = leaderPos ? "lieutenant-leader-escort" : "lieutenant-front-command";
                break;
            }
            case "medic": {
                const injured = this.nearestInjuredFriendly(myPos, 55);
                const injuredPos = injured?.data.pos as Vec2 | undefined;
                target = injuredPos
                    ? add(injuredPos, mul(front, -5))
                    : add(order.formationAnchor, add(mul(front, -9), mul(side, 3)));
                holdRadius = injuredPos ? 5 : 6;
                utility = injuredPos ? 560 : 420;
                reason = injuredPos ? "medic-support-injured" : "medic-rear-support";
                break;
            }
            case "marksman":
                target = add(order.formationAnchor, add(mul(front, -14), mul(side, 9)));
                holdRadius = 6;
                utility = 470;
                reason = "marksman-overwatch";
                break;
            case "recon":
                target = add(order.formationAnchor, add(mul(front, 14), mul(side, 10)));
                holdRadius = 5;
                utility = 465;
                reason = "recon-forward-screen";
                break;
            case "grenadier":
                target = add(order.formationAnchor, add(mul(front, 5), mul(side, 6)));
                holdRadius = 4.5;
                utility = 450;
                reason = "grenadier-assault-support";
                break;
            case "bugler": {
                const leader = this.nearestFriendlySpecialRole(myPos, "leader", 70);
                const leaderPos = leader?.data.pos as Vec2 | undefined;
                target = leaderPos
                    ? add(leaderPos, add(mul(front, -6), mul(side, 3)))
                    : add(order.formationAnchor, mul(front, -7));
                holdRadius = 5.5;
                utility = 445;
                reason = "bugler-command-support";
                break;
            }
            case "last_man":
                target = add(order.objective, mul(side, 4));
                holdRadius = 4;
                utility = 520;
                reason = "last-man-counterattack";
                break;
            default:
                return null;
        }

        target = v2.create(
            clamp(target.x, 2, Math.max(2, this.mapWidth - 2)),
            clamp(target.y, 2, Math.max(2, this.mapHeight - 2)),
        );
        if (distance(myPos, target) <= holdRadius) return null;
        return { target, holdRadius, utility, reason };
    }

    private followSpecialRoleMission(
        myPos: Vec2,
        mission: SpecialRoleMission,
        timestamp: number,
    ): void {
        const dist = distance(myPos, mission.target);
        const direct = normalize(sub(mission.target, myPos), this.output.aimDir);
        this.output.aimDir = direct;
        this.output.mouseLen = clamp(dist * 7, 12, net.Constants.MouseMaxDist);
        if (dist <= mission.holdRadius) {
            this.output.movement = EMPTY_MOVEMENT();
            return;
        }
        let target = mission.target;
        if (config.mapAi) {
            const adjusted = this.mapNavigator.adjustStrategicDirection(
                myPos,
                mission.target,
                this.currentMapPhase(),
                this.role,
                timestamp,
            );
            target = add(myPos, mul(adjusted, Math.min(12, dist)));
        }
        this.moveDirection(
            this.steerToward(
                myPos,
                target,
                timestamp,
                0,
                this.id * 31 + this.currentSpecialRole.length,
            ),
        );
    }

    private effectiveTeamMode(): TeamMode {
        if (this.mapName === "duel" || this.duelModeActive) return TeamMode.Solo;
        if (this.mapName === "faction") return TeamMode.Squad;
        if (configuredPlaylist?.mapName === this.mapName) return configuredPlaylist.teamMode;
        if (this.squad.expectedSize === TeamMode.Duo) return TeamMode.Duo;
        if (this.squad.expectedSize === TeamMode.Squad) return TeamMode.Squad;
        return TeamMode.Solo;
    }

    private factionModeActive(): boolean {
        return (
            config.factionAi &&
            (config.factionForceMode || factionCoordinator.isFactionMap(this.mapName))
        );
    }

    private myTeamId(): number {
        return Number(this.playerInfos.get(this.activePlayerId)?.teamId ?? 0);
    }

    private getFactionOrder(myPos: Vec2, timestamp: number): FactionOrder | null {
        if (!this.factionModeActive()) return null;
        const teamId = this.myTeamId();
        if (teamId <= 0) return null;
        this.factionTeamId = teamId;
        const circle = this.currentGasCircle();
        const order = factionCoordinator.getOrder({
            botId: this.id,
            teamId,
            pos: myPos,
            health: this.local.health,
            phase: this.currentMapPhase(),
            gasCenter: circle?.center ?? null,
            gasRadius: circle?.radius ?? null,
            timestamp,
        });
        if (order && (config.factionDebug || config.debug)) {
            const key = `${order.doctrine}/${order.stance}/${order.objectiveKind}`;
            if (key !== this.lastFactionOrderLog) {
                this.lastFactionOrderLog = key;
                console.log(
                    `[bot ${this.id}] faction team=${teamId} order=${key} ` +
                        `x=${order.objective.x.toFixed(1)} y=${order.objective.y.toFixed(1)} ${order.reason}`,
                );
            }
        }
        return order;
    }

    private factionRescueAssignment(
        order: FactionOrder | null,
        enemyDistance: number,
    ): RescueAssignment | null {
        if (!order?.rescuePlayerId) return null;
        const target = this.objectPool.getObjById(order.rescuePlayerId);
        const pos = target?.data.pos as Vec2 | undefined;
        if (!target || !pos || target.data.dead || !target.data.downed) return null;
        return {
            targetPlayerId: order.rescuePlayerId,
            targetPos: pos,
            rescuerBotId: this.id,
            enemyDistance,
            outsideGas: this.isOutsideGas(pos),
        };
    }

    private usableGunCount(): number {
        return [GameConfig.WeaponSlot.Primary, GameConfig.WeaponSlot.Secondary].filter((slot) => {
            const weapon = this.local.weapons[slot];
            const type = weapon?.type ?? "";
            return gameDef(type)?.type === "gun" &&
                (Number(weapon?.ammo ?? 0) > 0 || this.reserveAmmoForWeapon(type) > 0);
        }).length;
    }

    /** Choose the weakest usable firearm so a potato rerolls the slot most worth replacing. */
    private potatoSwapGunSlot(): number {
        let bestSlot = -1;
        let lowestScore = Infinity;
        for (const slot of [GameConfig.WeaponSlot.Primary, GameConfig.WeaponSlot.Secondary]) {
            const weapon = this.local.weapons[slot];
            const type = String(weapon?.type ?? "");
            const def = gameDef(type);
            if (
                def?.type !== "gun" ||
                def.noPotatoSwap ||
                isUtilityOnlyWeapon(type, String(def.name ?? "")) ||
                (Number(weapon?.ammo ?? 0) <= 0 && this.reserveAmmoForWeapon(type) <= 0)
            ) {
                continue;
            }
            const score = gunScore(type, 35) + integratedWeaponTierScore(type, String(def.name ?? ""));
            if (score < lowestScore) {
                lowestScore = score;
                bestSlot = slot;
            }
        }
        return bestSlot;
    }

    private isUnderEquipped(): boolean {
        const guns = this.usableGunCount();
        const helmet = getDefLevel(String(this.getSelf()?.data.helmet ?? ""));
        const chest = getDefLevel(String(this.getSelf()?.data.chest ?? ""));
        return guns < 2 || helmet < 1 || chest < 1;
    }

    private interruptCrateForGroundGun(
        myPos: Vec2,
        enemyDistance: number,
        timestamp: number,
    ): boolean {
        if (!this.currentCrateId || this.usableGunCount() > 0) return false;
        const gun = this.chooseUrgentEquipmentLoot(myPos, enemyDistance, timestamp);
        if (!gun || gameDef(String(gun.object.data.type ?? ""))?.type !== "gun") return false;
        this.squad.releaseCrate(this.currentCrateId, this.id);
        this.currentCrateId = 0;
        this.crateLockUntil = 0;
        this.decisionBrain.reset();
        this.setState("loot");
        this.collectLoot(myPos, gun, timestamp);
        return true;
    }

    private handleCrateThreatMatrix(
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): boolean {
        if (!this.currentCrateId || !enemy?.visible) return false;
        const enemyWeaponType = String(enemy.object.data.activeWeapon ?? "");
        const enemyWeaponDef = gameDef(enemyWeaponType);
        const enemyHasGun =
            enemyWeaponDef?.type === "gun" &&
            !isUtilityOnlyWeapon(enemyWeaponType, String(enemyWeaponDef.name ?? ""));
        const enemyMeleeRadius =
            enemyWeaponDef?.type === "melee"
                ? Number(enemyWeaponDef.attack?.rad ?? 3.2) + 1.8
                : 0;
        const decision = decideCrateThreat({
            enemyMeleeingMe: enemyMeleeRadius > 0 && enemy.distance <= enemyMeleeRadius,
            meHasGun: this.usableGunCount() > 0,
            enemyHasGun,
        });

        if (decision === "continue-crate") {
            const choice = this.chooseCrate(myPos, Infinity, timestamp, true);
            if (!choice) return false;
            this.decisionBrain.reset();
            this.setState("break-crate");
            this.breakCrate(myPos, choice, timestamp);
            return true;
        }

        this.squad.releaseCrate(this.currentCrateId, this.id);
        this.currentCrateId = 0;
        this.crateLockUntil = 0;
        this.decisionBrain.reset();
        if (decision === "combat") {
            this.setState("combat");
            this.combat(myPos, enemy, timestamp, this.currentFactionOrder);
            return true;
        }

        this.setState("retreat");
        const enemyPos = enemy.object.data.pos as Vec2;
        const away = normalize(sub(myPos, enemyPos), fromAngle(randomAngle()));
        this.output.aimDir = normalize(sub(enemyPos, myPos));
        this.moveDirection(
            this.applyAdrenalineMovement(
                myPos,
                away,
                add(myPos, mul(away, 18)),
                "combat",
                timestamp,
                true,
            ),
        );
        return true;
    }

    private handleGeneralFlare(
        myPos: Vec2,
        enemyDistance: number,
        outsideGas: boolean,
        underAirstrike: boolean,
        timestamp: number,
    ): boolean {
        const flareSlot = this.findFlareWeaponSlot();
        if (flareSlot < 0) {
            this.emptyFlareDropState = { key: "", retryAt: 0 };
            return false;
        }
        const flareType = String(this.local.weapons[flareSlot]?.type ?? "flare_gun");
        const clipAmmo = Number(this.local.weapons[flareSlot]?.ammo ?? 0);
        const reserveAmmo = Number(this.local.inventory.flare ?? 0);
        const indoors = !this.isStrictlyOutdoorForFlare(myPos);
        const decision = shouldHandleGeneralFlare({
            hasFlareGun: true,
            flareAmmo: clipAmmo + reserveAmmo,
            enemyDistance,
            outsideGas,
            underAirstrike,
            indoors,
            currentPhase: this.currentMapPhase(),
        });

        if (decision === "drop-empty") {
            const flareKey = `${flareSlot}:${flareType}`;
            const dropPlan = emptyFlareDropDecision(
                this.emptyFlareDropState,
                flareKey,
                timestamp,
            );
            this.emptyFlareDropState = dropPlan.next;
            if (!dropPlan.shouldDrop) {
                // The drop packet is already in flight. Do not keep stealing the
                // entire decision tick and freezing the bot while waiting for the
                // authoritative inventory update.
                return false;
            }
            this.sendDropItem(flareType, flareSlot);
            this.lastGeneralFlareAt = timestamp;
            return true;
        }
        this.emptyFlareDropState = { key: "", retryAt: 0 };
        if (this.currentSpecialRole === "leader") return false;
        if (
            decision === "wait" &&
            indoors &&
            clipAmmo + reserveAmmo > 0 &&
            enemyDistance > 28 &&
            !outsideGas &&
            !underAirstrike &&
            this.currentMapPhase() !== "final"
        ) {
            const circle = this.currentGasCircle();
            return this.ensureOutdoorFlarePosition(
                myPos,
                circle?.center ?? v2.create(this.mapWidth / 2, this.mapHeight / 2),
                timestamp,
            );
        }
        if (decision !== "fire") return false;
        if (timestamp - this.lastGeneralFlareAt < 5000) return false;
        if (this.local.curWeapIdx !== flareSlot) {
            this.equipSlot(flareSlot);
            return true;
        }
        if (clipAmmo <= 0 && reserveAmmo > 0) {
            this.addInput(GameConfig.Input.Reload);
            this.output.movement = EMPTY_MOVEMENT();
            return true;
        }
        if (clipAmmo <= 0) return false;

        const circle = this.currentGasCircle();
        const target = circle?.center ?? v2.create(this.mapWidth / 2, this.mapHeight / 2);
        if (this.ensureOutdoorFlarePosition(myPos, target, timestamp)) return true;
        this.queueSpecialAction("flare", flareType, target, timestamp);
        this.lastGeneralFlareAt = timestamp;
        return this.continueSpecialAction(myPos, timestamp);
    }

    private chooseVaultPanel(
        myPos: Vec2,
        enemyDistance: number,
        timestamp: number,
    ): VaultPanelChoice | null {
        if (this.duelModeActive || this.usableGunCount() > 0 || enemyDistance < 18) return null;
        const phase = this.currentMapPhase();
        if (phase === "late" || phase === "final") return null;

        const locked = this.currentVaultPanelId
            ? this.objectPool.getObjById(this.currentVaultPanelId)
            : undefined;
        if (locked && timestamp < this.vaultPanelLockUntil) {
            const pos = locked.data.pos as Vec2 | undefined;
            const def = gameDef(String(locked.data.type ?? ""));
            if (
                pos &&
                isVaultControlPanel(String(locked.data.type ?? ""), def, locked.data.button)
            ) {
                return { object: locked, distance: distance(myPos, pos), score: 240 };
            }
        }

        let best: VaultPanelChoice | null = null;
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos || Number(object.data.layer ?? 0) !== this.myLayer()) continue;
            if ((this.usedVaultPanelsUntil.get(object.__id) ?? 0) > timestamp) continue;
            const type = String(object.data.type ?? "");
            const def = gameDef(type);
            if (!isVaultControlPanel(type, def, object.data.button)) continue;
            const dist = distance(myPos, pos);
            if (dist > 52) continue;
            if (this.factionModeActive() && this.friendlyClusterAt(pos, 8) >= 4) continue;
            const score = 245 - dist * 2.2 + (/vault|control_panel_01/.test(type) ? 35 : 0);
            if (score <= (best?.score ?? -Infinity)) continue;
            if (dist > 4 && !this.canNavigateResourcePath(myPos, pos, 0, object.__id)) continue;
            best = { object, distance: dist, score };
        }
        if (best) {
            this.currentVaultPanelId = best.object.__id;
            this.vaultPanelLockUntil = timestamp + 6500;
        }
        return best;
    }

    private useVaultPanel(
        myPos: Vec2,
        choice: VaultPanelChoice,
        timestamp: number,
    ): void {
        const pos = choice.object.data.pos as Vec2;
        const type = String(choice.object.data.type ?? "");
        const def = gameDef(type);
        const interactionRad = Number(def?.button?.interactionRad ?? 0.75) +
            GameConfig.player.radius + 0.45;
        this.output.aimDir = normalize(sub(pos, myPos), this.output.aimDir);
        this.output.mouseLen = clamp(choice.distance * 8, 8, net.Constants.MouseMaxDist);
        if (choice.distance > interactionRad) {
            this.moveDirection(this.steerToward(myPos, pos, timestamp, 0, choice.object.__id));
            return;
        }
        this.output.movement = EMPTY_MOVEMENT();
        this.addInput(GameConfig.Input.Interact);
        this.usedVaultPanelsUntil.set(choice.object.__id, timestamp + 15000);
        this.currentVaultPanelId = 0;
        this.vaultPanelLockUntil = 0;
    }

    private chooseUrgentEquipmentLoot(
        myPos: Vec2,
        enemyDistance: number,
        timestamp: number,
    ): LootChoice | null {
        if (this.duelModeActive || !this.modeStrategy.profile.lootEnabled) return null;
        if (timestamp - this.lastDamagedAt < 180) return null;

        const gunSlots = [GameConfig.WeaponSlot.Primary, GameConfig.WeaponSlot.Secondary];
        const ownedGuns = gunSlots
            .map((slot) => this.local.weapons[slot]?.type ?? "")
            .filter((type) => gameDef(type)?.type === "gun");
        const emptyGunSlots = Math.max(0, 2 - ownedGuns.length);
        const usableGuns = this.usableGunCount();
        const noUsableGun = usableGuns === 0;
        const helmetLevel = getDefLevel(String(this.getSelf()?.data.helmet ?? ""));
        const chestLevel = getDefLevel(String(this.getSelf()?.data.chest ?? ""));
        const backpackLevel = getDefLevel(String(this.getSelf()?.data.backpack ?? ""));

        // An unarmed bot must not accept a long fist fight merely because an enemy
        // entered its scan radius. It may cross a larger distance for its first gun.
        // Once armed, ordinary combat safety rules take precedence again.
        if (!noUsableGun && enemyDistance <= 9) return null;

        const evaluate = (object: GameObject): LootChoice | null => {
            if (!this.isValidLoot(object)) return null;
            if ((this.ignoredLootUntil.get(object.__id) ?? 0) > timestamp) return null;
            const type = String(object.data.type ?? "");
            const def = gameDef(type);
            if (!def) return null;

            let urgency = 0;
            let allowedRange = 0;
            if (def.type === "gun" && (emptyGunSlots > 0 || noUsableGun)) {
                if (this.modeStrategy.profile.potatoMode) {
                    urgency = noUsableGun ? 1180 : 520;
                    allowedRange = noUsableGun ? 96 : 48;
                } else {
                    urgency = noUsableGun ? 760 : 330;
                    allowedRange = noUsableGun ? 58 : 27;
                }
            } else if (
                def.type === "ammo" &&
                ownedGuns.some((gun) => gameDef(gun)?.ammo === type)
            ) {
                const current = Number(this.local.inventory[type] ?? 0);
                const loaded = gunSlots.reduce((total, slot) => {
                    const weapon = this.local.weapons[slot];
                    return gameDef(weapon?.type ?? "")?.ammo === type
                        ? total + Number(weapon?.ammo ?? 0)
                        : total;
                }, 0);
                const capacity = this.inventoryCapacity(type);
                const desiredReserve = Math.min(
                    capacity,
                    Math.max(30, this.desiredAmmo(type) * 0.55),
                );
                const desired = desiredReserve + loaded;
                if (current + loaded < desired && current < capacity) {
                    if (this.modeStrategy.profile.potatoMode) {
                        urgency = noUsableGun ? 920 : 420;
                        allowedRange = noUsableGun ? 78 : 42;
                    } else {
                        urgency = noUsableGun ? 610 : 265;
                        allowedRange = noUsableGun ? 46 : 25;
                    }
                }
            } else if (def.type === "helmet" && Number(def.level ?? 0) > helmetLevel) {
                urgency = helmetLevel === 0 ? 260 : 175;
                allowedRange = noUsableGun ? 8 : 19;
            } else if (def.type === "chest" && Number(def.level ?? 0) > chestLevel) {
                urgency = chestLevel === 0 ? 270 : 180;
                allowedRange = noUsableGun ? 8 : 19;
            } else if (
                def.type === "backpack" &&
                Number(def.level ?? 0) > backpackLevel
            ) {
                urgency = backpackLevel === 0 ? 165 : 110;
                allowedRange = noUsableGun ? 6 : 16;
            }
            if (urgency <= 0) return null;

            const pos = object.data.pos as Vec2;
            const dist = distance(myPos, pos);
            if (dist > allowedRange) return null;
            if (
                dist > 3.2 &&
                !this.canNavigateLootPath(myPos, pos, object.__id, timestamp)
            ) {
                return null;
            }
            // Do not run through an enemy for distant armour while unarmed. Guns
            // remain exempt because obtaining one is the escape condition.
            if (
                noUsableGun &&
                def.type !== "gun" &&
                enemyDistance < 7 &&
                dist > Math.max(3.5, enemyDistance * 0.55)
            ) {
                return null;
            }
            const score = urgency + this.scoreLoot(object, dist, timestamp);
            return score > 0 ? { object, distance: dist, score } : null;
        };

        // Strong target commitment: continue toward the same valid item while the
        // lock is active. Without this guard, nearby ammo stacks can exchange
        // score order every update and make the bot zig-zag between them.
        const locked = this.currentLootId
            ? this.objectPool.getObjById(this.currentLootId)
            : undefined;
        if (locked && timestamp < this.lootLockUntil) {
            const lockedChoice = evaluate(locked);
            if (
                lockedChoice &&
                this.squad.reserveLoot(
                    locked.__id,
                    this.id,
                    lockedChoice.score + 120,
                    timestamp,
                )
            ) {
                return lockedChoice;
            }
        }

        const candidates: LootChoice[] = [];
        for (const object of this.objectPool.values(ObjectType.Loot)) {
            const choice = evaluate(object);
            if (choice) candidates.push(choice);
        }

        candidates.sort((a, b) => b.score - a.score);
        for (const candidate of candidates) {
            if (
                this.squad.reserveLoot(
                    candidate.object.__id,
                    this.id,
                    candidate.score,
                    timestamp,
                )
            ) {
                if (this.currentLootId && this.currentLootId !== candidate.object.__id) {
                    this.squad.releaseLoot(this.currentLootId, this.id);
                }
                this.currentLootId = candidate.object.__id;
                // Keep an opening gun target long enough to reach it instead of
                // dropping it whenever another item briefly scores higher.
                this.lootLockUntil = timestamp +
                    (this.modeStrategy.profile.potatoMode
                        ? noUsableGun
                            ? 6500
                            : 3200
                        : noUsableGun
                          ? 3000
                          : 1800);
                return candidate;
            }
        }
        return null;
    }

    private chooseAirdropWeaponLoot(
        myPos: Vec2,
        enemyDistance: number,
        timestamp: number,
    ): LootChoice | null {
        if (this.duelModeActive || !this.modeStrategy.profile.lootEnabled) return null;
        const noUsableGun = this.usableGunCount() === 0;
        if (!noUsableGun && enemyDistance <= 12) return null;

        const candidates: LootChoice[] = [];
        for (const object of this.objectPool.values(ObjectType.Loot)) {
            if (!this.isValidLoot(object)) continue;
            if ((this.ignoredLootUntil.get(object.__id) ?? 0) > timestamp) continue;
            const type = String(object.data.type ?? "");
            const def = gameDef(type);
            if (def?.type !== "gun") continue;
            const source = this.inferLootSourceContext(object, timestamp);
            if (!source.tier.includes("airdrop")) continue;
            const plan = this.gunPickupPlan(type, Boolean(object.data.isPreloadedGun));
            if (!plan) continue;

            const pos = object.data.pos as Vec2;
            const dist = distance(myPos, pos);
            const allowedRange = noUsableGun ? 86 : 54;
            if (dist > allowedRange) continue;
            if (dist > 3.2 && !this.canNavigateLootPath(myPos, pos, object.__id, timestamp)) {
                continue;
            }
            const score =
                760 +
                (noUsableGun ? 620 : 0) +
                source.highValue * 0.52 +
                plan.improvement * 3.1 +
                (object.data.isPreloadedGun ? 70 : 0) +
                this.scoreLoot(object, dist, timestamp) -
                dist * 0.55;
            if (score > 0) candidates.push({ object, distance: dist, score });
        }

        candidates.sort((a, b) => b.score - a.score);
        for (const candidate of candidates) {
            if (
                !this.squad.reserveLoot(
                    candidate.object.__id,
                    this.id,
                    candidate.score,
                    timestamp,
                )
            ) {
                continue;
            }
            if (this.currentLootId && this.currentLootId !== candidate.object.__id) {
                this.squad.releaseLoot(this.currentLootId, this.id);
            }
            this.currentLootId = candidate.object.__id;
            this.lootLockUntil = timestamp + (noUsableGun ? 6200 : 4200);
            return candidate;
        }
        return null;
    }

    private followFactionOrder(
        myPos: Vec2,
        order: FactionOrder,
        timestamp: number,
    ): void {
        const rawTarget = order.formationAnchor ?? order.objective;
        const phase = this.currentMapPhase();
        let target = config.mapAi
            ? this.mapNavigator.factionObjectiveTarget(
                  myPos,
                  rawTarget,
                  phase,
                  this.role,
                  order.objectiveKind,
              )
            : rawTarget;
        const circle = this.currentGasCircle();
        if (config.mapAi && circle && (phase === "late" || phase === "final") && order.objectiveKind !== "rescue") {
            target = this.mapNavigator.ringControlTarget(
                myPos,
                circle.center,
                circle.radius,
                phase,
                this.role,
                order.focusTargetId
                    ? ((this.objectPool.getObjById(order.focusTargetId)?.data.pos as Vec2 | undefined) ?? null)
                    : null,
                target,
            );
        }
        const direct = normalize(sub(target, myPos));
        this.output.aimDir = direct;
        this.output.mouseLen = clamp(distance(myPos, target) * 7, 12, net.Constants.MouseMaxDist);
        if (distance(myPos, target) <= order.holdRadius) {
            this.output.movement = EMPTY_MOVEMENT();
            if (order.focusTargetId) {
                const enemy = this.objectPool.getObjById(order.focusTargetId);
                const enemyPos = enemy?.data.pos as Vec2 | undefined;
                if (enemyPos) this.output.aimDir = normalize(sub(enemyPos, myPos));
            }
            return;
        }
        const direction = config.mapAi
            ? this.mapNavigator.adjustStrategicDirection(
                  myPos,
                  target,
                  this.currentMapPhase(),
                  this.role,
                  timestamp,
              )
            : direct;
        const separation = this.teammateSeparation(myPos);
        const formationDirection = normalize(add(direction, mul(separation, 1.15)));
        this.moveDirection(
            this.applyAdrenalineMovement(
                myPos,
                formationDirection,
                target,
                "faction",
                timestamp,
                order.stance === "attack" || order.objectiveKind === "bridgehead",
            ),
        );
    }

    private findDownedTeammates(myPos: Vec2, enemyDistance: number): DownedReport[] {
        const reports: DownedReport[] = [];
        for (const object of this.objectPool.values(ObjectType.Player)) {
            if (
                object.__id === this.activePlayerId ||
                !this.isTeammate(object.__id) ||
                !object.data.pos ||
                object.data.dead ||
                !object.data.downed ||
                Number(object.data.layer ?? 0) !== this.myLayer()
            ) {
                continue;
            }
            const pos = object.data.pos as Vec2;
            reports.push({
                playerId: object.__id,
                pos,
                outsideGas: this.isOutsideGas(pos),
                enemyDistance,
                updatedAt: now(),
            });
        }
        reports.sort((a, b) => distance(myPos, a.pos) - distance(myPos, b.pos));
        return reports;
    }

    private shouldAttemptRescue(
        rescue: RescueAssignment,
        enemyDistance: number,
        timestamp: number,
    ): boolean {
        const target = this.objectPool.getObjById(rescue.targetPlayerId);
        const myPos = this.getSelf()?.data.pos as Vec2 | undefined;
        if (!target || !myPos || target.data.dead || !target.data.downed || !target.data.pos) return false;
        const targetPos = target.data.pos as Vec2;
        const dist = distance(myPos, targetPos);
        const enemiesNear = this.countEnemiesNear(targetPos, 28);
        const alliesNear = this.countAlliesNear(targetPos, 28);
        const roleRescuePriority = specialRoleRescueMultiplier(
            this.currentSpecialRole,
            enemiesNear,
            alliesNear,
            this.isOutsideGas(targetPos),
            this.local.health,
        );
        if (roleRescuePriority <= 0.18) return false;

        const isMedic = this.currentSpecialRole === "medic";
        const modeRescue = Math.max(0.5, this.modeStrategy.profile.rescueMultiplier);
        if (isMedic) {
            if (dist > 45 * Math.min(1.22, modeRescue) || enemiesNear >= 2 || alliesNear < 1) return false;
        } else {
            if (dist > 30 * Math.min(1.16, modeRescue) || enemiesNear > 0 || this.local.health <= 55) return false;
        }
        const baseRescueFloor = isMedic ? 21 : 29;
        const rescueHealthFloor = (config.mapAi
            ? baseRescueFloor / Math.max(0.75, this.mapNavigator.rescueRisk(roleRescuePriority))
            : baseRescueFloor) / Math.max(0.85, Math.min(1.18, modeRescue));
        if (this.local.health < rescueHealthFloor) return false;
        if (timestamp - this.lastDamagedAt < (isMedic ? 300 : 420) && enemyDistance < 28) return false;
        if (enemyDistance < config.reviveEnemyRange && dist > 4.2) return false;
        return true;
    }

    private reviveTeammate(
        myPos: Vec2,
        rescue: RescueAssignment,
        enemy: TargetChoice | null,
        timestamp: number,
    ): void {
        const target = this.objectPool.getObjById(rescue.targetPlayerId);
        const targetPos = target?.data.pos as Vec2 | undefined;
        if (!target || !targetPos || target.data.dead || !target.data.downed) return;

        const otherReviver = this.objectPool.values(ObjectType.Player).find((player) => {
            if (
                player.__id === this.activePlayerId ||
                player.__id === rescue.targetPlayerId ||
                !this.isTeammate(player.__id) ||
                player.data.dead ||
                player.data.downed ||
                Number(player.data.actionType ?? GameConfig.Action.None) !== GameConfig.Action.Revive
            ) {
                return false;
            }
            const reviverPos = player.data.pos as Vec2 | undefined;
            return Boolean(
                reviverPos &&
                    distance(reviverPos, targetPos) <= GameConfig.player.reviveRange + 1.1,
            );
        });
        if (otherReviver) {
            // The authoritative server has already granted the revive to another
            // teammate. Switch to protection rather than crowding the target and
            // repeatedly sending Revive from every bot process.
            this.coverRescue(myPos, rescue);
            return;
        }

        const dist = distance(myPos, targetPos);
        this.lastRescueTargetId = rescue.targetPlayerId;
        this.lastRescueTargetPos = v2.create(targetPos.x, targetPos.y);
        const enemiesAtTarget = this.countEnemiesNear(targetPos, 28);
        if (
            this.currentSpecialRole === "medic" &&
            dist <= 18 &&
            enemiesAtTarget > 0 &&
            timestamp - this.lastThrowableAt > 9000 &&
            (Number(this.local.inventory.smoke ?? 0) > 0 ||
                this.local.weapons[GameConfig.WeaponSlot.Throwable]?.type === "smoke")
        ) {
            this.queueSpecialAction("throw", "smoke", targetPos, timestamp);
            if (this.continueSpecialAction(myPos, timestamp)) return;
        }
        if (enemy) this.output.aimDir = normalize(sub(enemy.object.data.pos as Vec2, myPos));
        else this.output.aimDir = normalize(sub(targetPos, myPos));
        this.output.mouseLen = clamp(dist * 8, 8, net.Constants.MouseMaxDist);

        if (dist > GameConfig.player.reviveRange - 0.65) {
            let direction = normalize(sub(targetPos, myPos));
            if (enemy && enemy.distance < 24) {
                const away = normalize(sub(myPos, enemy.object.data.pos as Vec2));
                direction = normalize(add(mul(direction, 1.25), mul(away, 0.4)));
            }
            if (config.mapAi) {
                direction = this.mapNavigator.adjustStrategicDirection(
                    myPos,
                    targetPos,
                    this.currentMapPhase(),
                    this.role,
                    timestamp,
                );
            }
            this.moveDirection(
                this.applyAdrenalineMovement(
                    myPos,
                    direction,
                    targetPos,
                    "rescue",
                    timestamp,
                    enemiesAtTarget > 0,
                ),
            );
            return;
        }

        this.output.movement = EMPTY_MOVEMENT();
        this.addInput(GameConfig.Input.Revive);
        if (timestamp - this.lastDamagedAt < 180 && enemy && enemy.distance < 14) {
            this.addInput(GameConfig.Input.Cancel);
        }
    }

    private coverRescue(myPos: Vec2, rescue: RescueAssignment): void {
        const target = rescue.targetPos;
        const roleAngle =
            this.role === "assault" ? 0 : this.role === "support" ? Math.PI : this.role === "scout" ? Math.PI / 2 : -Math.PI / 2;
        const coverRadius = config.mapAi
            ? this.mapNavigator.formationDistance(7.5)
            : 7.5;
        const desired = add(target, mul(fromAngle(roleAngle + this.squad.id * 0.7), coverRadius));
        const dist = distance(myPos, desired);
        if (dist > 2.2) {
            const direction = config.mapAi
                ? this.mapNavigator.adjustStrategicDirection(
                      myPos,
                      desired,
                      this.currentMapPhase(),
                      this.role,
                      now(),
                  )
                : normalize(sub(desired, myPos));
            this.moveDirection(direction);
        }
        this.output.aimDir = normalize(sub(myPos, target));
    }

    private regroup(myPos: Vec2, target: Vec2): void {
        const timestamp = now();
        const direction = config.mapAi
            ? this.mapNavigator.adjustStrategicDirection(
                  myPos,
                  target,
                  this.currentMapPhase(),
                  this.role,
                  timestamp,
              )
            : normalize(sub(target, myPos));
        this.output.aimDir = normalize(sub(target, myPos));
        const boostedDirection = this.applyAdrenalineMovement(
            myPos,
            direction,
            target,
            "regroup",
            timestamp,
            false,
        );
        this.moveDirection(
            this.steerStrategicDirection(
                myPos,
                boostedDirection,
                target,
                timestamp,
                this.squad.id,
            ),
        );
    }

    private handleDowned(myPos: Vec2, timestamp: number): void {
        this.setState("regroup");
        this.output.shootStart = false;
        this.output.shootHold = false;
        if ((this.isOutsideGas(myPos) || this.shouldPreemptivelyEscapeGas(myPos, timestamp)) && this.gasData) {
            const circle = this.currentGasCircle();
            const target = circle
                ? this.selectGasEscapeWaypoint(myPos, circle, true, timestamp)
                : this.gasData.posNew;
            const direction = normalize(sub(target, myPos));
            this.output.aimDir = direction;
            this.moveDirection(direction);
            return;
        }
        const nearest = this.squad.getNearestLivingMember(this.id, timestamp);
        if (nearest) {
            const direction = normalize(sub(nearest.pos, myPos));
            this.output.aimDir = direction;
            if (distance(myPos, nearest.pos) > 2.8) this.moveDirection(direction);
        }
    }

    private setState(state: BotState): void {
        this.state = state;
        if (config.debug && this.lastStateLog !== state) {
            this.lastStateLog = state;
            console.log(`[bot ${this.id}] state=${state}`);
        }
    }

    private getSelf(): GameObject | undefined {
        return this.objectPool.getObjById(this.activePlayerId);
    }

    private myLayer(): number {
        return Number(this.getSelf()?.data.layer ?? 0);
    }

    private isTeammate(playerId: number): boolean {
        if (playerId === this.activePlayerId) return true;
        const mine = this.playerInfos.get(this.activePlayerId);
        const other = this.playerInfos.get(playerId);
        if (!mine || !other) return false;
        if (mine.groupId !== 0 && mine.groupId === other.groupId) return true;
        return mine.teamId !== 0 && mine.teamId === other.teamId;
    }

    private maxScopeViewport(myPos: Vec2): ViewportBounds {
        return viewportForMaxScope(
            myPos,
            Number(this.local.zoom ?? 28),
            String(this.local.scope ?? "1xscope"),
            this.local.inventory,
        );
    }

    private isPointVisibleInMaxScope(myPos: Vec2, point: Vec2, margin = 0): boolean {
        if (!config.scopeOnlyTargets) return true;
        return pointInsideViewport(myPos, point, this.maxScopeViewport(myPos), margin);
    }

    private buildConcealmentZones(): ConcealmentZone[] {
        const zones: ConcealmentZone[] = [];
        const myLayer = this.myLayer();
        const obstacles = this.objectPool.values(ObjectType.Obstacle);

        for (const object of obstacles) {
            const data = object.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || data.dead || Number(data.layer ?? 0) !== myLayer) continue;
            const type = String(data.type ?? "");
            const def = gameDef(type);
            const bush = def?.isBush === true || /(?:^|[_-])(?:bush|shrub|hedge|brush)(?:[_-]|$)/i.test(type);
            if (!bush) continue;
            const scale = Math.max(0.35, Number(data.scale ?? 1));
            const radius = clamp(
                estimateDefinitionRadius(
                    {
                        collision: def?.collision,
                        aabb: def?.aabb,
                        extents: def?.extents,
                        mapObstacleBounds: def?.mapObstacleBounds,
                    },
                    2.5,
                ) * scale,
                1.35,
                8.5,
            );
            zones.push({
                key: `bush:${object.__id}`,
                kind: "bush",
                center: v2.create(pos.x, pos.y),
                radius,
                layer: myLayer,
                objectId: object.__id,
                buildingId: 0,
                destructible: def?.destructible !== false,
                healthT: Number(data.healthT ?? 1),
                ceilingDead: false,
                ceilingDamaged: false,
                occupied: false,
                supportIds: [],
            });
        }

        for (const building of this.objectPool.values(ObjectType.Building)) {
            const data = building.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || Number(data.layer ?? 0) !== myLayer || data.ceilingDead) continue;
            const type = String(data.type ?? "");
            const def = gameDef(type);
            const radius = clamp(
                estimateDefinitionRadius(
                    {
                        ceiling: def?.ceiling?.collision,
                        zoomRegions: def?.ceiling?.zoomRegions,
                        floor: def?.floor?.surfaces,
                        mapObstacleBounds: def?.mapObstacleBounds,
                    },
                    /toilet|outhouse|shed|hut/i.test(type) ? 4.2 : 7.2,
                ),
                3.2,
                24,
            );
            const supportIds: number[] = [];
            for (const obstacle of obstacles) {
                const obstaclePos = obstacle.data.pos as Vec2 | undefined;
                if (
                    !obstaclePos ||
                    obstacle.data.dead ||
                    Number(obstacle.data.layer ?? 0) !== myLayer ||
                    distance(obstaclePos, pos) > radius + 4.5
                ) {
                    continue;
                }
                const obstacleType = String(obstacle.data.type ?? "");
                const obstacleDef = gameDef(obstacleType);
                const explicitParent = Number(obstacle.data.parentBuildingId ?? 0) === building.__id;
                const ceilingSupport = obstacleDef?.damageCeiling === true;
                const toiletFallback =
                    /toilet|outhouse|shed|hut/i.test(type) &&
                    /support|beam|post|board|plank|toilet|outhouse/i.test(obstacleType) &&
                    obstacleDef?.destructible !== false;
                if (explicitParent || ceilingSupport || toiletFallback) supportIds.push(obstacle.__id);
            }
            zones.push({
                key: `roof:${building.__id}`,
                kind: "roof",
                center: v2.create(pos.x, pos.y),
                radius,
                layer: myLayer,
                objectId: 0,
                buildingId: building.__id,
                destructible: supportIds.length > 0 || Boolean(def?.ceiling?.destroy),
                healthT: data.ceilingDamaged ? 0.55 : 1,
                ceilingDead: Boolean(data.ceilingDead),
                ceilingDamaged: Boolean(data.ceilingDamaged),
                occupied: Boolean(data.occupied),
                supportIds,
            });
        }

        for (const smoke of this.objectPool.values(ObjectType.Smoke)) {
            const data = smoke.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || Number(data.layer ?? 0) !== myLayer) continue;
            zones.push({
                key: `smoke:${smoke.__id}`,
                kind: "smoke",
                center: v2.create(pos.x, pos.y),
                radius: Math.max(1, Number(data.rad ?? 1)),
                layer: myLayer,
                objectId: smoke.__id,
                buildingId: 0,
                destructible: false,
                healthT: 1,
                ceilingDead: false,
                ceilingDamaged: false,
                occupied: false,
                supportIds: [],
            });
        }

        return zones;
    }

    private pointHiddenByConcealment(
        observerPos: Vec2,
        point: Vec2,
        zones: ConcealmentZone[] = this.currentConcealmentZones,
    ): boolean {
        for (const zone of zones) {
            if (zone.layer !== this.myLayer() || zone.ceilingDead) continue;
            if (!pointInsideConcealment(point, zone, zone.kind === "roof" ? -0.35 : -0.1)) continue;
            const observerInside = pointInsideConcealment(observerPos, zone, zone.kind === "roof" ? -0.2 : -0.55);
            if (zone.kind === "roof") {
                if (!observerInside) return true;
            } else if (zone.kind === "bush") {
                if (!observerInside && distance(observerPos, point) > 3.8) return true;
            }
        }
        return false;
    }

    private hasVisualLineOfSight(
        from: Vec2,
        to: Vec2,
        ignoredPlayerId = 0,
        zones: ConcealmentZone[] = this.currentConcealmentZones,
    ): boolean {
        if (!this.hasLineOfSight(from, to, ignoredPlayerId)) return false;
        return !this.pointHiddenByConcealment(from, to, zones);
    }

    private updateConcealmentContacts(
        myPos: Vec2,
        zones: ConcealmentZone[],
        timestamp: number,
    ): void {
        const viewport = this.maxScopeViewport(myPos);
        const observations = this.objectPool
            .values(ObjectType.Player)
            .filter(
                (object) =>
                    object.__id !== this.activePlayerId &&
                    !this.isTeammate(object.__id) &&
                    !object.data.dead &&
                    Number(object.data.layer ?? 0) === this.myLayer(),
            )
            .map((object) => {
                const pos = object.data.pos as Vec2 | undefined;
                const onScreen = Boolean(pos && pointInsideViewport(myPos, pos, viewport, 0.8));
                const visible = Boolean(
                    pos &&
                    onScreen &&
                    this.hasVisualLineOfSight(myPos, pos, object.__id, zones),
                );
                return {
                    enemyId: object.__id,
                    visible,
                    pos: visible && pos ? v2.create(pos.x, pos.y) : undefined,
                    velocity: visible
                        ? this.playerMemory.get(object.__id)?.velocity ?? v2.create(0, 0)
                        : undefined,
                    layer: Number(object.data.layer ?? 0),
                };
            });
        const contacts = this.concealmentTracker.update(observations, zones, timestamp);
        if (
            contacts.length > 0 &&
            (config.concealmentDebug || config.debug) &&
            timestamp - this.lastConcealmentLogAt > 650
        ) {
            const best = contacts.sort((a, b) => b.confidence - a.confidence)[0];
            console.log(
                `[bot ${this.id}] hidden-contact enemy=${best.enemyId} zone=${best.kind} ` +
                    `confidence=${best.confidence.toFixed(2)}`,
            );
            this.lastConcealmentLogAt = timestamp;
        }
    }

    private chooseHiddenAreaAttack(
        myPos: Vec2,
        contact: HiddenContact,
        zones: ConcealmentZone[],
        timestamp: number,
    ): HiddenAreaAttack | null {
        const zone = zones.find((candidate) => candidate.key === contact.zoneKey);
        if (!zone || zone.ceilingDead || contact.confidence < 0.34) return null;
        if (!this.isPointVisibleInMaxScope(myPos, zone.center, Math.min(3, zone.radius * 0.3))) return null;
        if (this.countAlliesNear(zone.center, zone.radius + 1.4) > 0) return null;
        if (this.local.health <= this.profile.retreatHealth - 4) return null;

        if (zone.kind === "roof" && zone.supportIds.length > 0) {
            let bestSupport: GameObject | null = null;
            let bestScore = -Infinity;
            for (const supportId of zone.supportIds) {
                const support = this.objectPool.getObjById(supportId);
                const pos = support?.data.pos as Vec2 | undefined;
                if (!support || !pos || support.data.dead || Number(support.data.healthT ?? 1) <= 0.01) continue;
                if (!this.isPointVisibleInMaxScope(myPos, pos, 1.5)) continue;
                if (!this.hasLineOfSight(myPos, pos, 0, support.__id)) continue;
                const def = gameDef(String(support.data.type ?? ""));
                if (def?.destructible === false) continue;
                const dist = distance(myPos, pos);
                const score =
                    contact.confidence * 128 +
                    (1 - Number(support.data.healthT ?? 1)) * 65 +
                    (def?.damageCeiling === true ? 46 : 0) -
                    dist * 0.32;
                if (score > bestScore) {
                    bestSupport = support;
                    bestScore = score;
                }
            }
            if (bestSupport?.data.pos) {
                const aimPos = bestSupport.data.pos as Vec2;
                return {
                    contact,
                    zone,
                    aimPos,
                    distance: distance(myPos, aimPos),
                    score: bestScore,
                    mode: "break-roof-support",
                    targetObject: bestSupport,
                };
            }
        }

        if (zone.kind === "bush" && zone.objectId > 0 && zone.destructible) {
            const bush = this.objectPool.getObjById(zone.objectId);
            const pos = bush?.data.pos as Vec2 | undefined;
            if (
                bush &&
                pos &&
                !bush.data.dead &&
                this.hasLineOfSight(myPos, pos, 0, bush.__id)
            ) {
                return {
                    contact,
                    zone,
                    aimPos: v2.create(pos.x, pos.y),
                    distance: distance(myPos, pos),
                    score: 112 + contact.confidence * 95 + (1 - zone.healthT) * 48,
                    mode: "destroy-bush",
                    targetObject: bush,
                };
            }
        }

        if (!config.blindFireHiddenZones || contact.confidence < 0.46) return null;
        const aimPos = hiddenContactAimPoint(contact, zone, timestamp) as Vec2;
        if (!this.hasLineOfSight(myPos, aimPos)) return null;
        const dist = distance(myPos, aimPos);
        if (dist > Math.hypot(this.maxScopeViewport(myPos).halfWidth, this.maxScopeViewport(myPos).halfHeight) + 4) {
            return null;
        }
        return {
            contact,
            zone,
            aimPos,
            distance: dist,
            score: 62 + contact.confidence * 112 - (timestamp - contact.hiddenAt) * 0.006,
            mode: "blind-fire",
            targetObject: null,
        };
    }

    private engageHiddenArea(
        myPos: Vec2,
        attack: HiddenAreaAttack,
        timestamp: number,
    ): void {
        const healthT = Number(attack.targetObject?.data.healthT ?? attack.zone.healthT ?? 1);
        const targetBehindCover = attack.targetObject !== null;
        const slot = this.chooseCombatWeapon(
            attack.distance,
            -1,
            targetBehindCover,
            healthT,
            1,
            0,
        );
        this.equipSlot(slot);
        const weapon = this.local.weapons[slot];
        const def = gameDef(weapon?.type ?? "");
        this.output.aimDir = normalize(sub(attack.aimPos, myPos));
        this.output.mouseLen = clamp(attack.distance * 8, 12, net.Constants.MouseMaxDist);

        const tangent = mul(perpendicular(this.output.aimDir), this.strafeSign * 0.65);
        if (attack.mode === "blind-fire" && this.local.health > 55) {
            this.moveDirection(tangent);
        } else {
            this.output.movement = EMPTY_MOVEMENT();
        }

        if (!weapon || def?.type !== "gun") return;
        if (weapon.ammo <= 0) {
            if (this.reserveAmmoForWeapon(weapon.type) > 0) this.addInput(GameConfig.Input.Reload);
            return;
        }
        if (attack.distance > gunRange(weapon.type)) return;
        if (
            !this.hasLineOfSight(
                myPos,
                attack.aimPos,
                0,
                attack.targetObject?.__id ?? 0,
            )
        ) {
            return;
        }
        if (this.countAlliesNear(attack.zone.center, attack.zone.radius + 1.4) > 0) return;

        if (timestamp >= this.hiddenBurstUntil && timestamp >= this.nextHiddenBurstAt) {
            const burst =
                attack.mode === "blind-fire"
                    ? clamp(170 + attack.contact.confidence * 260, 180, 430)
                    : clamp(280 + (1 - healthT) * 310, 280, 620);
            this.hiddenBurstUntil = timestamp + burst;
            this.nextHiddenBurstAt = this.hiddenBurstUntil + util.randomInt(240, 620);
        }
        if (timestamp <= this.hiddenBurstUntil) {
            this.output.shootStart = true;
            this.output.shootHold = def.fireMode === "auto" || def.autoAttack === true;
        }

        if (
            (config.concealmentDebug || config.debug) &&
            timestamp - this.lastConcealmentLogAt > 650
        ) {
            console.log(
                `[bot ${this.id}] concealment-attack mode=${attack.mode} zone=${attack.zone.kind} ` +
                    `confidence=${attack.contact.confidence.toFixed(2)}`,
            );
            this.lastConcealmentLogAt = timestamp;
        }
    }

    private shouldSeekConcealment(
        enemyDistance: number,
        outsideGas: boolean,
        inAirstrike: boolean,
        timestamp: number,
    ): boolean {
        if (outsideGas || inAirstrike || enemyDistance < 7.5) return false;
        if (timestamp < this.hideCommitUntil) return true;
        const recentlyDamaged = timestamp - this.lastDamagedAt < 1100;
        const activeWeapon = this.local.weapons[this.local.curWeapIdx];
        const needsReloadCover =
            activeWeapon &&
            gameDef(activeWeapon.type)?.type === "gun" &&
            activeWeapon.ammo <= 0 &&
            this.reserveAmmoForWeapon(activeWeapon.type) > 0 &&
            enemyDistance < 48;
        const ballisticPressure = (this.recentBallisticThreat?.confidence ?? 0) >= 0.58;
        return this.local.health < 56 || recentlyDamaged || needsReloadCover || ballisticPressure;
    }

    private chooseSelfConcealment(
        myPos: Vec2,
        enemy: TargetChoice | null,
        outsideGas: boolean,
        inAirstrike: boolean,
        timestamp: number,
    ): HideChoice | null {
        if (outsideGas || inAirstrike || this.currentConcealmentZones.length === 0) return null;
        const committed = this.currentConcealmentZones.find(
            (zone) => zone.key === this.currentHideZoneKey && !zone.ceilingDead,
        );
        if (committed && timestamp < this.hideCommitUntil) {
            return {
                zone: committed,
                hidePoint: v2.create(committed.center.x, committed.center.y),
                score: 999,
            };
        }
        const circle = this.currentGasCircle();
        const choice = chooseHideZone(myPos, this.currentConcealmentZones, {
            health: this.local.health,
            recentlyDamaged: timestamp - this.lastDamagedAt < 1200,
            enemyPos: (enemy?.object.data.pos as Vec2 | undefined) ?? null,
            circleCenter: circle?.center ?? null,
            circleRadius: circle?.radius ?? null,
            teammateCountAt: (point, radius) => this.countAlliesNear(point as Vec2, radius),
            dangerousAt: (point, radius) =>
                this.concealmentPointDangerous(point as Vec2, radius, timestamp),
        });
        if (
            choice &&
            this.recentHiddenContact?.zoneKey === choice.zone.key &&
            this.recentHiddenContact.confidence > 0.25
        ) {
            return null;
        }
        return choice;
    }

    private concealmentPointDangerous(point: Vec2, radius: number, timestamp: number): boolean {
        if (this.airstrikeThreat(point, timestamp)) return true;
        for (const obstacle of this.spatialGrid.queryRadius(point, radius + 18)) {
            if (obstacle.__type !== ObjectType.Obstacle || !this.isExplosiveObstacle(obstacle)) continue;
            const pos = obstacle.data.pos as Vec2 | undefined;
            if (pos && distance(pos, point) <= radius + this.explosiveSafeRadius(obstacle)) return true;
        }
        for (const contact of this.concealmentTracker.all(timestamp)) {
            const zone = this.currentConcealmentZones.find((candidate) => candidate.key === contact.zoneKey);
            if (zone && distance(zone.center, point) <= zone.radius + radius) return true;
        }
        return false;
    }

    private moveIntoConcealment(
        myPos: Vec2,
        choice: HideChoice,
        enemy: TargetChoice | null,
        timestamp: number,
    ): void {
        this.currentHideZoneKey = choice.zone.key;
        this.hideCommitUntil = Math.max(this.hideCommitUntil, timestamp + 1450);
        const dist = distance(myPos, choice.hidePoint as Vec2);
        if (enemy?.object.data.pos) {
            this.output.aimDir = normalize(sub(enemy.object.data.pos as Vec2, myPos));
        } else if (this.recentBallisticThreat) {
            this.output.aimDir = normalize(sub(this.recentBallisticThreat.estimatedShooterPos as Vec2, myPos));
        } else {
            this.output.aimDir = normalize(sub(choice.zone.center as Vec2, myPos));
        }
        if (dist > Math.max(0.9, choice.zone.radius * 0.24)) {
            const direction = config.mapAi
                ? this.mapNavigator.adjustStrategicDirection(
                      myPos,
                      choice.hidePoint as Vec2,
                      this.currentMapPhase(),
                      this.role,
                      timestamp,
                  )
                : normalize(sub(choice.hidePoint as Vec2, myPos));
            this.moveDirection(direction);
        } else {
            this.output.movement = EMPTY_MOVEMENT();
            const activeWeapon = this.local.weapons[this.local.curWeapIdx];
            if (
                activeWeapon &&
                gameDef(activeWeapon.type)?.type === "gun" &&
                activeWeapon.ammo <= 0 &&
                this.reserveAmmoForWeapon(activeWeapon.type) > 0
            ) {
                this.addInput(GameConfig.Input.Reload);
            }
        }
    }

    private observeBulletEntries(
        bullets: Array<{
            playerId: number;
            pos?: Vec2;
            startPos?: Vec2;
            dir: Vec2;
            bulletType: string;
            layer: number;
        }>,
        timestamp: number,
    ): void {
        const me = this.getSelf();
        const myPos = me?.data.pos as Vec2 | undefined;
        if (!myPos) return;
        const viewport = this.maxScopeViewport(myPos);
        const myLayer = this.myLayer();
        for (const bullet of bullets) {
            if (Number(bullet.layer ?? 0) !== myLayer) continue;
            const pos = (bullet.pos ?? bullet.startPos) as Vec2 | undefined;
            const dir = bullet.dir as Vec2 | undefined;
            const bulletType = String(bullet.bulletType ?? "");
            const def = gameDef(bulletType);
            if (!pos || !dir || !bulletType || !def) continue;
            const threat = this.ballisticInference.observe(
                {
                    playerId: Number(bullet.playerId ?? 0),
                    pos,
                    dir,
                    bulletType,
                    layer: Number(bullet.layer ?? 0),
                    observedAt: timestamp,
                    bulletSpeed: Math.max(20, Number(def.speed ?? 90)),
                    bulletRange: Math.max(12, Number(def.distance ?? 80)),
                    damage: Math.max(0, Number(def.damage ?? 0)),
                    obstacleDamage: Math.max(0, Number(def.obstacleDamage ?? 0)),
                    shrapnel: Boolean(def.shrapnel),
                },
                myPos,
                viewport,
                (playerId) => this.isTeammate(playerId),
            );
            if (
                threat &&
                (config.combatDebug || config.debug) &&
                threat.confidence >= 0.68
            ) {
                console.log(
                    `[bot ${this.id}] ballistic sector=${threat.key} confidence=${threat.confidence.toFixed(2)} ` +
                        `samples=${threat.samples} closest=${threat.closestApproach.toFixed(1)}`,
                );
            }
        }
    }

    private chooseEnemy(
        myPos: Vec2,
        timestamp: number,
        concealmentZones: ConcealmentZone[] = this.currentConcealmentZones,
    ): TargetChoice | null {
        const candidates: TargetChoice[] = [];
        const myLayer = this.myLayer();
        const viewport = this.maxScopeViewport(myPos);
        const sharedTargetId = this.squad.getSharedTargetId(timestamp);
        const factionTargetId = this.factionModeActive()
            ? factionCoordinator.getFocusTargetId(
                  this.myTeamId(),
                  this.id,
                  this.squad.id,
                  myPos,
                  timestamp,
              )
            : 0;
        const mapScanRange = (config.mapAi
            ? this.mapNavigator.combatScanRange(this.profile.combatScanRange)
            : this.profile.combatScanRange) * this.modeStrategy.profile.combatScanMultiplier;
        const maxScreenDistance = Math.hypot(viewport.halfWidth, viewport.halfHeight);
        const nearbyPlayers = this.spatialGrid.queryRadius(
            myPos,
            Math.max(mapScanRange + 80, maxScreenDistance + 2),
        );

        for (const object of nearbyPlayers) {
            if (object.__type !== ObjectType.Player) continue;
            if (object.__id === this.activePlayerId || this.isTeammate(object.__id)) continue;
            const data = object.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || data.dead || Number(data.layer ?? 0) !== myLayer) continue;

            const memory = this.playerMemory.get(object.__id);
            const lineClear = this.hasVisualLineOfSight(
                myPos,
                pos,
                object.__id,
                concealmentZones,
            );
            const memoryAge = memory ? timestamp - memory.seenAt : Infinity;
            const retainedForPeek = Boolean(
                !lineClear &&
                    this.difficulty === "pro" &&
                    object.__id === this.currentEnemyId &&
                    this.combatPeekPhase !== "none" &&
                    memory &&
                    memoryAge <= 1150,
            );
            // A Pro bot may retain the last genuinely visible bearing while it
            // is fully hidden behind cover. That memory is used only to walk to
            // the next peek point; firing remains gated by a fresh visible line.
            if (!lineClear && !retainedForPeek) continue;
            const combatPos = retainedForPeek && memory ? memory.pos : pos;
            const onScreen =
                !config.scopeOnlyTargets || pointInsideViewport(myPos, combatPos, viewport, -0.35);
            if (!onScreen) continue;

            const dist = distance(myPos, combatPos);
            const observationAge = memory ? timestamp - memory.seenAt : Infinity;
            if (!retainedForPeek && !isFreshCombatObservation(dist, observationAge, viewport.scopeLevel)) continue;
            const sharedRangeBonus = object.__id === sharedTargetId ? 28 : 0;
            const factionRangeBonus = object.__id === factionTargetId ? 42 : 0;
            if (dist > Math.max(mapScanRange + sharedRangeBonus + factionRangeBonus, maxScreenDistance)) continue;

            const facing = normalize((data.dir as Vec2 | undefined) ?? v2.create(1, 0));
            const directionToMe = normalize(sub(myPos, combatPos));
            const aimingAtMe = clamp((dot(facing, directionToMe) + 1) * 0.5, 0, 1);
            const weaponThreat = this.weaponThreat(String(data.activeWeapon ?? ""), dist);
            const downedPenalty = data.downed ? 45 : 0;
            const currentBonus = object.__id === this.currentEnemyId ? 18 : 0;
            const sharedBonus = object.__id === sharedTargetId ? 52 : 0;
            const factionBonus = object.__id === factionTargetId ? 46 : 0;
            const ballisticReport = this.ballisticInference.threatForPlayer(object.__id, timestamp);
            const ballisticBonus = ballisticReport ? 22 + ballisticReport.confidence * 42 : 0;
            const specialRoleBonus = specialRoleTargetModifier(
                this.currentSpecialRole,
                String(data.role ?? ""),
                dist,
                Boolean(data.downed),
            );
            const enemyPerks = this.knownPerksForObject(object, timestamp);
            const perkThreatBonus =
                (this.hasPerk(enemyPerks, "explosive_rounds") ? 24 : 0) +
                (this.hasPerk(enemyPerks, "windwalk") && dist < 36 ? 13 : 0) +
                (this.hasPerk(enemyPerks, "cast_ironskin") ? 8 : 0);
            const modeBonus = this.modeStrategy.targetScoreModifier({
                distance: dist,
                downed: Boolean(data.downed),
                enemyRole: String(data.role ?? ""),
                phase: this.currentMapPhase(),
                currentTarget: object.__id === this.currentEnemyId,
            });
            const score =
                130 -
                dist * 1.18 +
                aimingAtMe * 28 +
                weaponThreat +
                currentBonus +
                sharedBonus +
                factionBonus +
                ballisticBonus +
                specialRoleBonus +
                perkThreatBonus +
                modeBonus -
                downedPenalty;

            candidates.push({ object, distance: dist, score, visible: lineClear, onScreen: true });
        }

        candidates.sort((a, b) => b.score - a.score);
        const selected = candidates[0] ?? null;

        if (selected?.object.__id !== this.currentEnemyId) {
            this.currentEnemyId = selected?.object.__id ?? 0;
            this.enemyAcquiredAt = selected ? timestamp : 0;
        }
        if (selected) {
            if (this.duelModeActive) {
                const pos = selected.object.data.pos as Vec2;
                this.duelLastKnownEnemyPos = v2.create(pos.x, pos.y);
                this.duelLastSeenAt = timestamp;
                this.duelFlankTarget = null;
                this.duelFlankUntil = 0;
                this.duelFlankObstacleId = 0;
            }
            this.squad.reportEnemy({
                reporterBotId: this.id,
                targetId: selected.object.__id,
                pos: selected.object.data.pos as Vec2,
                score: selected.score,
                distance: selected.distance,
                visible: true,
                updatedAt: timestamp,
            });
            if (this.factionModeActive() && this.myTeamId() > 0) {
                factionCoordinator.reportEnemy({
                    reporterBotId: this.id,
                    reporterTeamId: this.myTeamId(),
                    targetId: selected.object.__id,
                    pos: selected.object.data.pos as Vec2,
                    score: selected.score,
                    distance: selected.distance,
                    visible: true,
                    downed: Boolean(selected.object.data.downed),
                    updatedAt: timestamp,
                    perks: [...this.knownPerksForObject(selected.object, timestamp)],
                });
            }
        }
        return selected;
    }

    private weaponThreat(type: string, dist: number): number {
        const def = gameDef(type);
        if (!def) return 0;
        if (def.type === "gun") {
            const fit = dist <= gunRange(type) ? 1 : 0.35;
            return clamp(gunScore(type, dist) * 0.16 * fit, 2, 38);
        }
        if (def.type === "melee" && dist < 8) return clamp(Number(def.damage ?? 20) * 0.7, 5, 35);
        return 0;
    }

    private resetCombatCover(): void {
        this.combatCoverObstacleId = 0;
        this.combatCoverAnchor = null;
        this.combatCoverLeftPeek = null;
        this.combatCoverRightPeek = null;
        this.combatPeekPhase = "none";
        this.combatPeekPhaseUntil = 0;
        this.combatPeekFired = false;
        this.combatCoverLockUntil = 0;
        this.combatCoverLastEnemyId = 0;
    }

    private stableCombatAimDirection(
        myPos: Vec2,
        enemyId: number,
        enemyPos: Vec2,
        memory: PlayerMemory | undefined,
        projectileSpeed: number,
        targetDistance: number,
        leadScale: number,
        movingPenalty: number,
        timestamp: number,
    ): { direction: Vec2; point: Vec2 } {
        const targetChanged = this.trackedAimEnemyId !== enemyId;
        const prediction = predictInterceptPoint({
            shooterPos: myPos,
            targetPos: enemyPos,
            targetVelocity: memory?.velocity ?? v2.create(0, 0),
            targetAcceleration: memory?.acceleration ?? v2.create(0, 0),
            projectileSpeed,
            leadFactor: this.profile.leadFactor * clamp(leadScale, 0.72, 1.28),
            reactionSeconds: this.profile.reactionMs / 1000 * 0.28,
            maxLeadSeconds: targetDistance <= 14 ? 0.19 : targetDistance <= 38 ? 0.42 : 0.72,
        });
        const rawPoint = v2.create(prediction.point.x, prediction.point.y);
        if (targetChanged || timestamp - this.trackedAimUpdatedAt > 700) {
            this.trackedAimEnemyId = enemyId;
            this.trackedAimPoint = rawPoint;
            this.trackedAimVelocity = memory?.velocity ?? v2.create(0, 0);
        } else {
            const response = targetDistance <= 14
                ? this.difficulty === "pro" ? 0.84 : 0.72
                : targetDistance >= 42
                  ? this.difficulty === "pro" ? 0.62 : 0.48
                  : 0.68;
            this.trackedAimPoint = lerp(this.trackedAimPoint, rawPoint, response);
            this.trackedAimVelocity = lerp(
                this.trackedAimVelocity,
                memory?.velocity ?? v2.create(0, 0),
                0.55,
            );
        }
        this.trackedAimUpdatedAt = timestamp;

        if (timestamp >= this.stableAimNoiseUntil || targetChanged) {
            const holdMs = this.difficulty === "pro" ? 170 : this.difficulty === "hard" ? 260 : 390;
            const baseJitter = config.mapAi
                ? this.mapNavigator.aimJitter(this.profile.aimJitterRad)
                : this.profile.aimJitterRad;
            this.stableAimNoiseRad = util.random(-baseJitter, baseJitter) * movingPenalty;
            this.stableAimNoiseUntil = timestamp + holdMs;
        }
        const direct = normalize(sub(this.trackedAimPoint, myPos));
        return {
            direction: fromAngle(angleOf(direct) + this.stableAimNoiseRad),
            point: this.trackedAimPoint,
        };
    }

    private chooseCombatCover(
        myPos: Vec2,
        enemyPos: Vec2,
        enemyId: number,
    ): CombatCoverChoice | null {
        let best: CombatCoverChoice | null = null;
        for (const object of this.spatialGrid.queryRadius(myPos, 22)) {
            if (object.__type !== ObjectType.Obstacle || object.data.dead) continue;
            if (Number(object.data.layer ?? 0) !== this.myLayer()) continue;
            if (object.data.isDoor) continue;
            const type = String(object.data.type ?? "").toLowerCase();
            if (/bush|grass|smoke|window|river|water|stair|decal|floor/.test(type)) continue;
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos) continue;
            const radius = this.obstacleRadius(object);
            if (radius < 0.72) continue;
            const geometry = coverGeometry({
                obstaclePos: pos,
                obstacleRadius: radius,
                enemyPos,
                playerRadius: 0.72,
                peekPadding: this.difficulty === "pro" ? 0.34 : 0.5,
            });
            const anchor = v2.create(geometry.anchor.x, geometry.anchor.y);
            const leftPeek = v2.create(geometry.leftPeek.x, geometry.leftPeek.y);
            const rightPeek = v2.create(geometry.rightPeek.x, geometry.rightPeek.y);
            if (this.isPointOutsideMap(anchor) || !this.pointInsideCurrentGas(anchor, 0.7)) continue;
            if (!this.hasClearResourcePath(myPos, anchor, object.__id)) continue;
            if (!obstacleBlocksBody(enemyPos, anchor, pos, radius, 0.72)) continue;
            if (this.hasLineOfSight(enemyPos, anchor, enemyId)) continue;

            const leftValid =
                !this.isPointOutsideMap(leftPeek) &&
                this.pointInsideCurrentGas(leftPeek, 0.5) &&
                this.hasClearResourcePath(anchor, leftPeek, object.__id) &&
                this.hasVisualLineOfSight(leftPeek, enemyPos, enemyId);
            const rightValid =
                !this.isPointOutsideMap(rightPeek) &&
                this.pointInsideCurrentGas(rightPeek, 0.5) &&
                this.hasClearResourcePath(anchor, rightPeek, object.__id) &&
                this.hasVisualLineOfSight(rightPeek, enemyPos, enemyId);
            if (!leftValid && !rightValid) continue;

            const currentCoverBonus = object.__id === this.combatCoverObstacleId ? 34 : 0;
            const travel = distance(myPos, anchor);
            const enemyDistance = distance(enemyPos, anchor);
            const sizeBonus = Math.min(28, radius * 11);
            const twoSidedBonus = leftValid && rightValid ? 14 : 0;
            const score = 140 + sizeBonus + twoSidedBonus + currentCoverBonus - travel * 5.2 + Math.min(16, enemyDistance * 0.18);
            if (!best || score > best.score) {
                best = {
                    obstacle: object,
                    anchor,
                    leftPeek: leftValid ? leftPeek : rightPeek,
                    rightPeek: rightValid ? rightPeek : leftPeek,
                    score,
                };
            }
        }
        return best;
    }

    private applyProPeekTactics(
        myPos: Vec2,
        target: TargetChoice,
        enemyPos: Vec2,
        weaponType: string,
        weaponDef: AnyDef | undefined,
        mastery: ReturnType<typeof scoreWeaponMastery> | null,
        timestamp: number,
    ): { active: boolean; allowFire: boolean; movement: Vec2; atPeek: boolean } {
        const precisionWeapon = Boolean(
            weaponDef?.type === "gun" &&
                (mastery?.stopToShoot || gunRange(weaponType) >= 68 || Number(weaponDef.fireDelay ?? 0) >= 0.36),
        );
        if (
            this.difficulty !== "pro" ||
            !precisionWeapon ||
            target.distance < 17 ||
            this.countEnemiesNear(myPos, 11) > 0 ||
            this.airstrikeThreat(myPos, timestamp) !== null
        ) {
            this.resetCombatCover();
            return { active: false, allowFire: true, movement: v2.create(0, 0), atPeek: false };
        }

        const existing = this.combatCoverObstacleId
            ? this.objectPool.getObjById(this.combatCoverObstacleId)
            : undefined;
        const existingValid = Boolean(
            existing &&
                !existing.data.dead &&
                this.combatCoverAnchor &&
                this.combatCoverLeftPeek &&
                this.combatCoverRightPeek &&
                this.combatCoverLastEnemyId === target.object.__id &&
                timestamp < this.combatCoverLockUntil,
        );
        if (!existingValid) {
            const choice = this.chooseCombatCover(myPos, enemyPos, target.object.__id);
            if (!choice) {
                this.resetCombatCover();
                return { active: false, allowFire: true, movement: v2.create(0, 0), atPeek: false };
            }
            this.combatCoverObstacleId = choice.obstacle.__id;
            this.combatCoverAnchor = choice.anchor;
            this.combatCoverLeftPeek = choice.leftPeek;
            this.combatCoverRightPeek = choice.rightPeek;
            this.combatCoverLastEnemyId = target.object.__id;
            this.combatCoverLockUntil = timestamp + 2600;
            this.combatPeekPhase = "hide";
            this.combatPeekPhaseUntil = timestamp + 320;
            this.combatPeekFired = false;
        }

        const obstacle = this.objectPool.getObjById(this.combatCoverObstacleId);
        const obstaclePos = obstacle?.data.pos as Vec2 | undefined;
        const anchor = this.combatCoverAnchor;
        if (!obstacle || !obstaclePos || !anchor || !this.combatCoverLeftPeek || !this.combatCoverRightPeek) {
            this.resetCombatCover();
            return { active: false, allowFire: true, movement: v2.create(0, 0), atPeek: false };
        }
        if (!obstacleBlocksBody(enemyPos, anchor, obstaclePos, this.obstacleRadius(obstacle), 0.72)) {
            this.resetCombatCover();
            return { active: false, allowFire: true, movement: v2.create(0, 0), atPeek: false };
        }

        const automatic = weaponDef?.fireMode === "auto" || weaponDef?.autoAttack === true;
        const fireDelayMs = Math.max(70, Number(weaponDef?.fireDelay ?? 0.25) * 1000);
        const atAnchor = distance(myPos, anchor) <= 0.78;
        const selectedPeek = this.combatPeekSide >= 0
            ? this.combatCoverLeftPeek
            : this.combatCoverRightPeek;
        const atPeek = distance(myPos, selectedPeek) <= 0.9;

        if (this.combatPeekPhase === "hide" && atAnchor && timestamp >= this.combatPeekPhaseUntil) {
            const transition = nextPeekPhase({
                phase: "hide",
                timestamp,
                phaseUntil: this.combatPeekPhaseUntil,
                alignedForShot: false,
                firedDuringPeek: false,
                automatic,
                fireDelayMs,
            });
            this.combatPeekPhase = transition.phase;
            this.combatPeekPhaseUntil = timestamp + transition.durationMs;
            this.combatPeekFired = false;
        } else if (
            this.combatPeekPhase === "peek" &&
            (timestamp >= this.combatPeekPhaseUntil || (atPeek && this.combatPeekFired))
        ) {
            const transition = nextPeekPhase({
                phase: "peek",
                timestamp,
                phaseUntil: this.combatPeekPhaseUntil,
                alignedForShot: atPeek,
                firedDuringPeek: this.combatPeekFired,
                automatic,
                fireDelayMs,
            });
            this.combatPeekPhase = transition.phase;
            this.combatPeekPhaseUntil = timestamp + transition.durationMs;
        } else if (this.combatPeekPhase === "return" && atAnchor && timestamp >= this.combatPeekPhaseUntil) {
            const transition = nextPeekPhase({
                phase: "return",
                timestamp,
                phaseUntil: this.combatPeekPhaseUntil,
                alignedForShot: false,
                firedDuringPeek: false,
                automatic,
                fireDelayMs,
            });
            this.combatPeekPhase = transition.phase;
            this.combatPeekPhaseUntil = timestamp + transition.durationMs;
            this.combatPeekSide *= -1;
            this.combatPeekFired = false;
        }

        if (this.combatPeekPhase === "peek") {
            return {
                active: true,
                allowFire: atPeek && target.visible,
                movement: normalize(sub(selectedPeek, myPos)),
                atPeek,
            };
        }

        // The hidden anchor is deliberately on the far side of the obstacle.
        // If the straight segment crosses the cover itself, route around one of
        // the two peek shoulders first instead of repeatedly walking into it.
        let hideTarget = anchor;
        if (!atAnchor && !this.hasClearResourcePath(myPos, anchor)) {
            const leftReachable = this.hasClearResourcePath(myPos, this.combatCoverLeftPeek);
            const rightReachable = this.hasClearResourcePath(myPos, this.combatCoverRightPeek);
            if (!leftReachable && !rightReachable) {
                this.resetCombatCover();
                return { active: false, allowFire: true, movement: v2.create(0, 0), atPeek: false };
            }
            hideTarget = leftReachable && rightReachable
                ? distance(myPos, this.combatCoverLeftPeek) <= distance(myPos, this.combatCoverRightPeek)
                    ? this.combatCoverLeftPeek
                    : this.combatCoverRightPeek
                : leftReachable
                  ? this.combatCoverLeftPeek
                  : this.combatCoverRightPeek;
        }
        return {
            active: true,
            allowFire: false,
            movement: atAnchor ? v2.create(0, 0) : normalize(sub(hideTarget, myPos)),
            atPeek: false,
        };
    }

    private combat(
        myPos: Vec2,
        target: TargetChoice,
        timestamp: number,
        factionOrder: FactionOrder | null = null,
    ): void {
        const targetMemory = this.playerMemory.get(target.object.__id);
        const liveEnemyPos = target.object.data.pos as Vec2;
        const enemyPos = target.visible && liveEnemyPos
            ? liveEnemyPos
            : targetMemory?.pos ?? liveEnemyPos;
        if (!enemyPos) return;
        const enemyVelocity = targetMemory?.velocity ?? v2.create(0, 0);
        const enemySpeed = length(enemyVelocity);
        const perkAdaptation = this.perkAdaptation(target.object, timestamp);
        const slot = this.chooseCombatWeapon(target.distance, -1, false, 1, 1, enemySpeed, false, timestamp);
        this.equipSlot(slot);

        const weapon = this.local.weapons[slot];
        const weaponType = weapon?.type ?? "";
        const weaponDef = gameDef(weaponType);
        const isMeleeWeapon = weaponDef?.type === "melee";
        const projectileSpeed = isMeleeWeapon ? 1000 : gunSpeed(weaponType);
        const mastery = weaponDef?.type === "gun"
            ? scoreWeaponMastery(weaponDef as WeaponMasteryDef, getBulletDef(weaponType), {
                  distance: target.distance,
                  targetSpeed: enemySpeed,
                  targetMoving: enemySpeed > 1.2,
                  shooterMoving: this.isMoving(),
                  targetBehindCover: false,
                  coverHealthT: 1,
                  clusteredEnemies: this.countEnemiesNear(enemyPos, 5.5),
                  ammoInClip: Number(this.local.weapons[slot]?.ammo ?? 0),
                  reserveAmmo: this.reserveAmmoForWeapon(weaponType),
                  currentWeapon: slot === this.local.curWeapIdx,
                  maxScopeLevel: maxOwnedScope(String(this.local.scope ?? "1xscope"), this.local.inventory).level,
                  gasPhase: this.currentMapPhase(),
                  underAirstrike: this.airstrikeThreat(myPos, timestamp) !== null,
                  allyCount: this.countAlliesNear(myPos, 16),
                  lastWeaponType: this.local.weapons[this.local.curWeapIdx]?.type ?? "",
                  explosiveEffectiveness: perkAdaptation.enemyHasFlak ? 0.45 : 1,
                  mobilityBonus: perkAdaptation.myHasWindwalk && target.distance < 35 ? 14 : 0,
              })
            : null;
        const movingPenalty = this.isMoving() ? 1.2 : 1;
        const trackedAim = this.stableCombatAimDirection(
            myPos,
            target.object.__id,
            enemyPos,
            targetMemory,
            projectileSpeed,
            target.distance,
            mastery?.leadFactor ?? 1,
            movingPenalty,
            timestamp,
        );
        const predicted = trackedAim.point;
        const predictedLineClear =
            target.visible &&
            this.hasVisualLineOfSight(
                myPos,
                predicted,
                target.object.__id,
                this.currentConcealmentZones,
            );
        const directLineClear =
            target.visible &&
            this.hasVisualLineOfSight(
                myPos,
                enemyPos,
                target.object.__id,
                this.currentConcealmentZones,
            );
        const shotClear = target.visible && (predictedLineClear || directLineClear);
        const observationAge = targetMemory ? timestamp - targetMemory.seenAt : Infinity;
        const currentViewport = this.maxScopeViewport(myPos);
        const freshVisibleShot =
            target.visible &&
            target.onScreen &&
            isFreshCombatObservation(target.distance, observationAge, currentViewport.scopeLevel);
        this.output.aimDir = predictedLineClear
            ? trackedAim.direction
            : normalize(sub(enemyPos, myPos), trackedAim.direction);
        this.output.mouseLen = clamp(target.distance * 8, 12, net.Constants.MouseMaxDist);

        const rawIdealRange = mastery?.idealRange ?? this.idealWeaponRange(weaponType);
        const baseIdealRange = config.mapAi
            ? this.mapNavigator.idealRange(rawIdealRange)
            : rawIdealRange;
        const roleRangeFactor =
            this.role === "assault" ? 0.88 : this.role === "support" ? 1.16 : this.role === "scout" ? 1.28 : 1;
        const specialProfile = specialRoleProfile(this.currentSpecialRole);
        const duelCombatProfile = this.duelModeActive
            ? duelBehaviorProfile(config.duelAdrenalinePolicy, this.getAdrenalineLevel())
            : null;
        const idealRange =
            baseIdealRange *
            roleRangeFactor *
            specialProfile.preferredRangeMultiplier *
            (factionOrder?.preferredRangeMultiplier ?? 1) *
            (duelCombatProfile?.desiredRangeMultiplier ?? 1);
        const toEnemy = normalize(sub(enemyPos, myPos));
        const enemyFacing = normalize(
            (target.object.data.dir as Vec2 | undefined) ?? mul(toEnemy, -1),
            mul(toEnemy, -1),
        );
        const roleSide = this.role === "support" || this.role === "scout" ? -1 : 1;
        const factionFlank = factionOrder?.flankSign ?? 0;
        const tacticalStrafeSign = factionFlank !== 0 ? factionFlank : this.strafeSign;
        const tangent = mul(perpendicular(toEnemy), tacticalStrafeSign * roleSide);
        const enemyAimPressure = clamp(
            (dot(enemyFacing, mul(toEnemy, -1)) - 0.42) / 0.58,
            0,
            1,
        );

        if (timestamp >= this.nextStrafeAt) {
            this.strafeSign *= -1;
            const strafePeriod = config.mapAi
                ? this.mapNavigator.strafePeriod(this.profile.strafePeriodMs)
                : this.profile.strafePeriodMs;
            this.nextStrafeAt =
                timestamp +
                strafePeriod * specialProfile.strafeMultiplier +
                util.random(-100, 140);
        }

        const mapPhase = this.currentMapPhase();
        const phaseAggression = config.mapAi ? this.mapNavigator.phaseAggressionMultiplier(mapPhase) : 1;
        const situationAggression = this.situationAggressionMultiplier(mapPhase, this.estimatedAliveCount());
        const perkAggression = perkAdaptation.myHasWindwalk && target.distance < 35 ? 1.16 : 1;
        const adrenalineCombatPlan = adrenalineMovementPlan({
            level: this.getAdrenalineLevel(),
            phase: mapPhase,
            purpose: "combat",
            distanceToTarget: target.distance,
            lowHealth: this.local.health < 45,
            underBallisticThreat: this.hasRecentBallisticPressure(timestamp),
            factionMode: this.factionModeActive(),
            contestedObjective: true,
        });
        const aggression = clamp(
            (factionOrder?.aggression ?? 0.65) *
                specialProfile.aggressionMultiplier *
                phaseAggression *
                situationAggression *
                perkAggression *
                adrenalineCombatPlan.aggressionMultiplier *
                (duelCombatProfile?.aggressionMultiplier ?? 1),
            0.35,
            this.currentSpecialRole === "last_man" ? 1.72 : 1.55,
        );
        let movementVector = tangent;
        const gasPressureAdvantage =
            (mapPhase === "late" || mapPhase === "final") &&
            !this.isOutsideGas(myPos) &&
            this.isOutsideGas(enemyPos);
        if (
            this.state === "retreat" ||
            factionOrder?.stance === "withdraw" ||
            target.distance < Math.max(4.2, idealRange * (0.38 + (1 - aggression) * 0.12))
        ) {
            movementVector = normalize(add(mul(toEnemy, -1.25), tangent));
        } else if (target.distance > idealRange * (1.2 - aggression * 0.13)) {
            movementVector = normalize(add(mul(toEnemy, 0.82 + aggression * 0.55), mul(tangent, 0.55)));
        } else if (!target.visible) {
            movementVector = normalize(add(toEnemy, mul(tangent, 0.35)));
        }

        if (target.distance <= 15.5) {
            if (timestamp >= this.closeDodgeUntil) {
                const enemyLateral = dot(enemyVelocity, perpendicular(toEnemy));
                if (Math.abs(enemyLateral) > 0.8) {
                    this.closeDodgeSign = enemyLateral > 0 ? -1 : 1;
                } else if (timestamp - this.lastDamagedAt < 620 || Math.random() < 0.24) {
                    this.closeDodgeSign *= -1;
                }
                const baseHold =
                    this.difficulty === "pro" ? 380 : this.difficulty === "hard" ? 470 : 560;
                this.closeDodgeUntil = timestamp + baseHold + util.random(-45, 85);
            }
            const closeDirection = closeRangeCombatDirection({
                myPos,
                enemyPos,
                enemyVelocity,
                enemyFacing,
                desiredDistance: Math.max(4.1, Math.min(10.5, idealRange * 0.55)),
                strafeSign: this.closeDodgeSign,
                health: this.local.health,
                recentlyDamaged: timestamp - this.lastDamagedAt < 720,
                targetDistance: target.distance,
            });
            movementVector = v2.create(closeDirection.x, closeDirection.y);
        }
        const precisionDistanceFight = Boolean(
            weaponDef?.type === "gun" &&
                target.distance >= 22 &&
                (mastery?.stopToShoot || gunRange(weaponType) >= 68),
        );
        if (
            precisionDistanceFight &&
            enemyAimPressure >= 0.72 &&
            timestamp >= this.precisionRepositionUntil &&
            timestamp - this.lastDamagedAt < 1100
        ) {
            this.precisionRepositionSign *= -1;
            this.precisionRepositionUntil = timestamp + (this.difficulty === "pro" ? 320 : 460);
        }
        if (precisionDistanceFight && timestamp < this.precisionRepositionUntil) {
            const repositionSide = mul(perpendicular(toEnemy), this.precisionRepositionSign);
            const rangeCorrection = target.distance < idealRange * 0.78
                ? mul(toEnemy, -0.44)
                : target.distance > idealRange * 1.22
                  ? mul(toEnemy, 0.25)
                  : v2.create(0, 0);
            movementVector = normalize(add(mul(repositionSide, 1.15), rangeCorrection));
        }

        if (gasPressureAdvantage) {
            // Hold the safe edge instead of chasing an opponent already forced by gas.
            const circle = this.currentGasCircle();
            if (circle) {
                const edge = this.mapNavigator.ringControlTarget(
                    myPos,
                    circle.center,
                    circle.radius,
                    mapPhase,
                    this.role,
                    enemyPos,
                    factionOrder?.formationAnchor ?? null,
                );
                movementVector = normalize(
                    add(mul(tangent, 0.72), mul(normalize(sub(edge, myPos)), 0.28)),
                );
            }
        }
        if (factionOrder && distance(myPos, factionOrder.formationAnchor) > factionOrder.holdRadius) {
            const toOrder = normalize(sub(factionOrder.formationAnchor, myPos));
            const orderWeight = factionOrder.objectiveKind === "flank" ? 0.48 : 0.28;
            movementVector = normalize(
                add(mul(movementVector, 1 - orderWeight), mul(toOrder, orderWeight)),
            );
        }
        const separation = this.teammateSeparation(myPos);
        movementVector = normalize(add(movementVector, mul(separation, 0.85)));
        if (perkAdaptation.enemyHasExplosiveRounds) {
            movementVector = this.avoidExplosiveCover(myPos, movementVector);
        }
        if ((mapPhase === "late" || mapPhase === "final") && this.currentGasCircle()) {
            const circle = this.currentGasCircle()!;
            const ringTarget = this.mapNavigator.ringControlTarget(
                myPos,
                circle.center,
                circle.radius,
                mapPhase,
                this.role,
                enemyPos,
                factionOrder?.formationAnchor ?? null,
            );
            const ringDirection = normalize(sub(ringTarget, myPos));
            const ringWeight = mapPhase === "final" ? 0.28 : 0.16;
            movementVector = normalize(add(mul(movementVector, 1 - ringWeight), mul(ringDirection, ringWeight)));
        }
        if (config.mapAi) {
            movementVector = this.mapNavigator.combatMovementDirection(
                myPos,
                enemyPos,
                movementVector,
                this.local.health,
                this.role,
                this.currentMapPhase(),
            );
        }
        movementVector = this.applyAdrenalineMovement(
            myPos,
            movementVector,
            enemyPos,
            "combat",
            timestamp,
            true,
        );
        if (this.duelModeActive) {
            movementVector = duelMovementDirection({
                myPos,
                targetPos: enemyPos,
                baseDirection: movementVector,
                phase: mapPhase,
                distanceToTarget: target.distance,
                underFire: timestamp - this.lastDamagedAt < 850 || this.hasRecentBallisticPressure(timestamp),
                inCombat: true,
                boostLevel: this.getAdrenalineLevel(),
                adrenalinePolicy: config.duelAdrenalinePolicy,
                strafeSign: this.strafeSign,
            });
        }
        const coverTactics = this.applyProPeekTactics(
            myPos,
            target,
            enemyPos,
            weaponType,
            weaponDef,
            mastery,
            timestamp,
        );
        if (coverTactics.active) movementVector = coverTactics.movement;
        this.moveDirection(movementVector);
        if (
            shouldStopForPrecisionShot({
                stopToShoot: Boolean(mastery?.stopToShoot) && target.distance > 20,
                meleeWeapon: isMeleeWeapon,
                targetDistance: target.distance,
                weaponRange: isMeleeWeapon
                    ? Number(weaponDef?.attack?.rad ?? 3.2) + 1.4
                    : gunRange(weaponType),
                lineClear:
                    shotClear &&
                    freshVisibleShot &&
                    (!coverTactics.active || coverTactics.allowFire),
                healthSafe:
                    this.local.health >
                    effectiveCombatRetreatHealth(
                        this.profile.retreatHealth,
                        this.currentSpecialRole,
                        mapPhase,
                    ) +
                        9,
                recentlyDamaged: timestamp - this.lastDamagedAt <= 320,
                underAirstrike: this.airstrikeThreat(myPos, timestamp) !== null,
                nearbyEnemyCount: this.countEnemiesNear(myPos, 10),
            })
        ) {
            this.output.movement = EMPTY_MOVEMENT();
        }

        if (!isMeleeWeapon && weapon && weapon.ammo <= 0) {
            if (this.reserveAmmoForWeapon(weapon.type) > 0) this.addInput(GameConfig.Input.Reload);
            else {
                const fallback = this.chooseCombatWeapon(target.distance, slot, false, 1, 1, enemySpeed, false, timestamp);
                this.equipSlot(fallback);
            }
            return;
        }

        const inRange = isMeleeWeapon
            ? target.distance <= Number(weaponDef?.attack?.rad ?? 3.2) + 1.4
            : target.distance <= gunRange(weaponType);
        const automaticFire = weaponDef?.fireMode === "auto" || weaponDef?.autoAttack === true;
        const fireDelayMs = Math.max(55, Number(weaponDef?.fireDelay ?? 0.18) * 820);
        const cadenceReady = automaticFire || timestamp - this.duelLastTriggerAt >= fireDelayMs;
        const reactionReady = timestamp - this.enemyAcquiredAt >= this.profile.reactionMs;
        const pullTrigger = shouldPullTrigger({
            duelMode: this.duelModeActive,
            reactionReady: reactionReady && (!this.duelModeActive || cadenceReady),
            inRange,
            lineClear:
                shotClear &&
                freshVisibleShot &&
                (!coverTactics.active || coverTactics.allowFire),
            ammoReady: isMeleeWeapon || Number(weapon?.ammo ?? 0) > 0,
            shootConfidence: this.profile.shootConfidence,
            randomRoll: Math.random(),
        });
        if (pullTrigger) {
            this.output.shootStart = true;
            this.output.shootHold = automaticFire;
            if (coverTactics.active && coverTactics.allowFire) this.combatPeekFired = true;
            if (!coverTactics.active && !automaticFire && target.distance >= 22) {
                this.precisionRepositionSign *= -1;
                this.precisionRepositionUntil = timestamp + (this.difficulty === "pro" ? 300 : 420);
            }
            if (this.duelModeActive) this.duelLastTriggerAt = timestamp;
        } else if (this.duelModeActive && !this.isMoving()) {
            // Never remain in the "aiming but doing nothing" state. Close range
            // when the selected weapon cannot reach, or sidestep to recover a
            // blocked firing lane while keeping the opponent tracked.
            const recovery = !inRange
                ? toEnemy
                : normalize(add(mul(toEnemy, 0.35), mul(tangent, 0.9)));
            this.moveDirection(recovery);
        }

        if (!isMeleeWeapon && weapon) {
            const maxClip = Number(weaponDef?.maxClip ?? 30);
            const reloadRatio =
                this.currentSpecialRole === "lieutenant"
                    ? 0.1
                    : this.currentSpecialRole === "last_man"
                      ? 0.08
                      : 0.18;
            const lowClip = weapon.ammo <= Math.max(1, Math.floor(maxClip * reloadRatio));
            if (lowClip && target.distance > idealRange * 0.75 && this.reserveAmmoForWeapon(weapon.type) > 0) {
                this.addInput(GameConfig.Input.Reload);
            }
        }
    }

    private counterfireFromTrajectory(
        myPos: Vec2,
        threat: BallisticThreat,
        timestamp: number,
    ): void {
        const viewport = this.maxScopeViewport(myPos);
        const searchPoint = estimateShooterSearchPoint(threat, myPos, viewport) as Vec2;
        const toSource = normalize(sub(searchPoint, myPos));
        const evadeSign = this.strafeSign * (threat.closestApproach < 3.5 ? 1.35 : 0.85);
        const evade = normalize(add(mul(perpendicular(threat.incomingDir as Vec2), evadeSign), mul(toSource, 0.18)));
        const movement = config.mapAi
            ? this.mapNavigator.combatMovementDirection(
                  myPos,
                  searchPoint,
                  evade,
                  this.local.health,
                  this.role,
                  this.currentMapPhase(),
              )
            : evade;
        this.moveDirection(movement);
        this.output.aimDir = toSource;
        this.output.mouseLen = clamp(distance(myPos, searchPoint) * 8, 12, net.Constants.MouseMaxDist);

        const sourceDistance = distance(myPos, searchPoint);
        const slot = this.chooseCombatWeapon(sourceDistance, -1, false, 1, 1, 0, true, timestamp);
        this.quickSwitchTo(slot, timestamp);
        const weapon = this.local.weapons[slot];
        const weaponDef = gameDef(weapon?.type ?? "");
        if (!weapon || weaponDef?.type !== "gun") return;
        const mastery = scoreWeaponMastery(weaponDef as WeaponMasteryDef, getBulletDef(weapon.type), {
            distance: sourceDistance,
            targetSpeed: 0,
            targetMoving: false,
            shooterMoving: this.isMoving(),
            targetBehindCover: false,
            coverHealthT: 1,
            clusteredEnemies: 1,
            ammoInClip: Number(weapon.ammo ?? 0),
            reserveAmmo: this.reserveAmmoForWeapon(weapon.type),
            currentWeapon: slot === this.local.curWeapIdx,
            maxScopeLevel: maxOwnedScope(String(this.local.scope ?? "1xscope"), this.local.inventory).level,
            gasPhase: this.currentMapPhase(),
            underAirstrike: this.airstrikeThreat(myPos, timestamp) !== null,
            allyCount: this.countAlliesNear(myPos, 16),
            lastWeaponType: this.local.weapons[this.local.curWeapIdx]?.type ?? "",
            explosiveEffectiveness: 1,
            mobilityBonus: this.selfHasPerk("windwalk", timestamp) ? 8 : 0,
        });
        if (
            mastery.stopToShoot &&
            threat.closestApproach <= 5.5 &&
            timestamp - this.lastDamagedAt > 140 &&
            this.airstrikeThreat(myPos, timestamp) === null
        ) {
            this.output.movement = EMPTY_MOVEMENT();
        }
        if (weapon.ammo <= 0) {
            if (this.reserveAmmoForWeapon(weapon.type) > 0) this.addInput(GameConfig.Input.Reload);
            return;
        }

        const safeLine = this.hasLineOfSight(myPos, searchPoint);
        const insideScreen = pointInsideViewport(myPos, searchPoint, viewport, 0.5);
        const confidenceNeeded = this.difficulty === "pro" ? 0.62 : this.difficulty === "hard" ? 0.68 : 0.76;
        const recentlyThreatened = timestamp - threat.updatedAt <= 550;
        const dangerousPass = threat.closestApproach <= 5.2 || timestamp - this.lastDamagedAt <= 650;
        const inRange = sourceDistance <= gunRange(weapon.type);
        if (
            config.suppressiveCounterfire &&
            threat.confidence >= confidenceNeeded &&
            threat.samples >= (this.difficulty === "normal" ? 2 : 1) &&
            recentlyThreatened &&
            dangerousPass &&
            insideScreen &&
            safeLine &&
            inRange
        ) {
            this.output.shootStart = true;
            this.output.shootHold =
                weaponDef.fireMode === "auto" ||
                weaponDef.autoAttack === true ||
                timestamp < this.counterfireBurstUntil;
            this.counterfireBurstUntil = Math.max(
                this.counterfireBurstUntil,
                timestamp + clamp(180 + threat.confidence * 260, 180, 430),
            );
            this.lastCounterfireAt = timestamp;
        }
    }

    private isMetalRicochetObstacle(object: GameObject): boolean {
        const data = object.data;
        const type = String(data.type ?? "").toLowerCase();
        if (!data.pos || data.dead || Number(data.layer ?? 0) !== this.myLayer()) return false;
        if (data.isDoor && data.door?.open) return false;
        return Boolean(data.ricochet || data.reflectBullets || data.metal) ||
            /(?:metal|silo|shipping[_-]?container|hedgehog|vault|armored|steel|locker|meteor[_-]?crate)/i.test(type);
    }

    private weaponSupportsRicochet(type: string): boolean {
        const def = gameDef(type);
        const bullet = getBulletDef(type) as AnyDef | undefined;
        if (!def || def.type !== "gun" || def.isLauncher || bullet?.onHit) return false;
        return Boolean(
            bullet?.ricochet ||
            bullet?.reflect ||
            bullet?.bounce ||
            Number(bullet?.maxRicochets ?? bullet?.ricochetCount ?? 0) > 0 ||
            /lasr|m870|mp220|saiga|spas|usas|super90/i.test(type),
        );
    }

    private chooseRicochetWeapon(distanceToTarget: number): number {
        let bestSlot = -1;
        let bestScore = -Infinity;
        for (let slot = 0; slot < this.local.weapons.length; slot += 1) {
            const weapon = this.local.weapons[slot];
            if (!weapon?.type || !this.weaponSupportsRicochet(weapon.type)) continue;
            if (weapon.ammo <= 0 && this.reserveAmmoForWeapon(weapon.type) <= 0) continue;
            const def = gameDef(weapon.type);
            const bullet = getBulletDef(weapon.type);
            const score =
                gunDamage(weapon.type) * 0.62 +
                gunRange(weapon.type) * 0.2 +
                Number(bullet?.speed ?? 0) * 0.08 -
                Math.max(0, distanceToTarget - gunRange(weapon.type)) * 3 +
                (slot === this.local.curWeapIdx ? 8 : 0) -
                Math.max(0, Number(def?.switchDelay ?? 0)) * 8;
            if (score > bestScore) {
                bestScore = score;
                bestSlot = slot;
            }
        }
        return bestSlot;
    }

    private calculateRicochetPoint(
        shooter: Vec2,
        metal: GameObject,
        enemy: Vec2,
    ): Vec2 | null {
        const center = metal.data.pos as Vec2 | undefined;
        if (!center) return null;
        const radius = Math.max(0.9, this.obstacleRadius(metal));
        let best: Vec2 | null = null;
        let bestAlignment = -Infinity;
        for (let index = 0; index < 24; index += 1) {
            const angle = (index / 24) * Math.PI * 2;
            const normal = fromAngle(angle);
            const point = add(center, mul(normal, radius * 0.94));
            const incoming = normalize(sub(point, shooter));
            const outgoing = normalize(sub(enemy, point));
            const reflected = normalize(sub(incoming, mul(normal, 2 * dot(incoming, normal))));
            const alignment = dot(reflected, outgoing);
            if (alignment < 0.78) continue;
            if (!this.hasLineOfSight(shooter, point, 0, metal.__id)) continue;
            if (this.countAlliesNear(point, 3.5) > 0) continue;
            if (alignment > bestAlignment) {
                bestAlignment = alignment;
                best = point;
            }
        }
        return best;
    }

    private isExplosiveObstacle(object: GameObject): boolean {
        const type = String(object.data.type ?? "").toLowerCase();
        const healthT = Number(object.data.healthT ?? 1);
        if (object.data.dead || healthT <= 0.08) return false;
        return /(?:vat|barrel|oil|fuel|propane|gas[_-]?(?:tank|can)|explosive|stove|boiler)/i.test(type);
    }

    private explosiveInstabilityBonus(object: GameObject): number {
        const type = String(object.data.type ?? "").toLowerCase();
        const healthT = clamp(Number(object.data.healthT ?? 1), 0, 1);
        const visualCue = /smok|damaged|burn|sparking|leak/.test(type) ||
            Boolean(object.data.smoking) || Boolean(object.data.damaged);
        return (1 - healthT) * 44 + (visualCue ? 34 : 0);
    }

    private explosiveSafeRadius(object: GameObject): number {
        const type = String(object.data.type ?? "");
        if (/tank|boiler/i.test(type)) return 10.5;
        if (/stove/i.test(type)) return 6.5;
        if (/barrel|fuel|propane|oil/i.test(type)) return 8.5;
        return 7.5;
    }

    private isDestructibleCover(object: GameObject): boolean {
        const data = object.data;
        const type = String(data.type ?? "");
        if (data.dead || !data.pos || Number(data.healthT ?? 1) <= 0.08) return false;
        if (data.isDoor && data.door?.open) return false;
        if (/bush|grass|smoke|window|water/i.test(type)) return false;
        if (/indestruct|vault|bridge|bunker[_-]?wall|hard[_-]?stone|cliff|river|terrain/i.test(type)) return false;
        return /crate|box|chest|case|wall|door|fence|table|chair|tree|rock|stone|container|locker|toilet|stove|barrel/i.test(type);
    }

    private firstBlockingObstacle(from: Vec2, to: Vec2): GameObject | null {
        const maxCheckDistance = distance(from, to);
        let best: GameObject | null = null;
        let bestAlong = Infinity;
        const ray = sub(to, from);
        const rayLengthSq = lengthSq(ray);
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            const data = object.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || data.dead || Number(data.layer ?? 0) !== this.myLayer()) continue;
            if (data.isDoor && data.door?.open) continue;
            const type = String(data.type ?? "");
            if (/bush|grass|smoke|window/i.test(type)) continue;
            if (distance(from, pos) > maxCheckDistance + 7) continue;
            const radius = this.obstacleRadius(object);
            if (segmentPointDistance(from, to, pos) >= radius) continue;
            const along = rayLengthSq > 0.001 ? clamp(dot(sub(pos, from), ray) / rayLengthSq, 0, 1) : 0;
            if (along < bestAlong) {
                best = object;
                bestAlong = along;
            }
        }
        return best;
    }

    private countEnemiesNear(point: Vec2, radius: number): number {
        let count = 0;
        for (const object of this.spatialGrid.queryRadius(point, radius)) {
            if (object.__type !== ObjectType.Player) continue;
            if (object.__id === this.activePlayerId || this.isTeammate(object.__id)) continue;
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos || object.data.dead || Number(object.data.layer ?? 0) !== this.myLayer()) continue;
            count += 1;
        }
        return count;
    }

    private countAlliesNear(point: Vec2, radius: number): number {
        let count = 0;
        for (const object of this.spatialGrid.queryRadius(point, radius)) {
            if (object.__type !== ObjectType.Player || !this.isTeammate(object.__id)) continue;
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos || object.data.dead || Number(object.data.layer ?? 0) !== this.myLayer()) continue;
            count += 1;
        }
        return count;
    }

    private getTacticalShot(
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): TacticalObjectShot | null {
        const enemyId = enemy?.object.__id ?? 0;
        const cachedObjectId = this.cachedTacticalShot?.object.__id ?? 0;
        const cachedObject = cachedObjectId ? this.objectPool.getObjById(cachedObjectId) : undefined;
        const cacheInvalid =
            this.lastTacticalScanAt === 0 ||
            this.cachedTacticalEnemyId !== enemyId ||
            timestamp - this.lastTacticalScanAt > 120 ||
            Boolean(this.cachedTacticalShot && (!cachedObject || cachedObject.data.dead));
        if (cacheInvalid) {
            this.cachedTacticalShot = this.chooseTacticalObjectShot(myPos, enemy, timestamp);
            this.cachedTacticalEnemyId = enemyId;
            this.lastTacticalScanAt = timestamp;
        }
        return this.cachedTacticalShot;
    }

    private getBestBallisticThreat(myPos: Vec2, timestamp: number): BallisticThreat | null {
        const cacheInvalid =
            this.lastBallisticBestAt === 0 ||
            timestamp - this.lastBallisticBestAt > 80 ||
            Boolean(this.cachedBestThreat && this.cachedBestThreat.expiresAt <= timestamp);
        if (cacheInvalid) {
            this.cachedBestThreat = this.ballisticInference.best(myPos, timestamp);
            this.lastBallisticBestAt = timestamp;
        }
        return this.cachedBestThreat;
    }

    private chooseTacticalObjectShot(
        myPos: Vec2,
        visibleEnemy: TargetChoice | null,
        timestamp: number,
    ): TacticalObjectShot | null {
        const viewport = this.maxScopeViewport(myPos);
        let best: TacticalObjectShot | null = null;
        const nearbyTacticalObjects = this.spatialGrid.queryRadius(myPos, viewport.radius + 20);

        // Prefer an explosive object only when it produces a clear net gain and
        // no teammate is inside the estimated blast radius.
        for (const obstacle of nearbyTacticalObjects) {
            if (obstacle.__type !== ObjectType.Obstacle || !this.isExplosiveObstacle(obstacle)) continue;
            const pos = obstacle.data.pos as Vec2 | undefined;
            if (!pos || !pointInsideViewport(myPos, pos, viewport, 1.5)) continue;
            const dist = distance(myPos, pos);
            const safeRadius = this.explosiveSafeRadius(obstacle);
            if (dist <= safeRadius + 2 || this.countAlliesNear(pos, safeRadius + 1.5) > 0) continue;
            const enemies = this.countEnemiesNear(pos, safeRadius);
            if (enemies <= 0) continue;
            if (!this.hasLineOfSight(myPos, pos, 0, obstacle.__id)) continue;
            const nearestEnemy = this.spatialGrid
                .queryRadius(pos, safeRadius)
                .filter(
                    (player) =>
                        player.__type === ObjectType.Player &&
                        player.__id !== this.activePlayerId &&
                        !this.isTeammate(player.__id) &&
                        player.data.pos &&
                        !player.data.dead &&
                        Number(player.data.layer ?? 0) === this.myLayer(),
                )
                .sort((a, b) => distance(a.data.pos as Vec2, pos) - distance(b.data.pos as Vec2, pos))[0];
            if (!nearestEnemy?.data.pos) continue;
            const healthT = Number(obstacle.data.healthT ?? 1);
            const targetPerks = this.knownPerksForObject(nearestEnemy, timestamp);
            const flakPenalty = this.hasPerk(targetPerks, "flak_jacket") ? 62 : 0;
            const score =
                118 +
                enemies * 54 +
                (1 - healthT) * 36 +
                this.explosiveInstabilityBonus(obstacle) -
                flakPenalty -
                dist * 0.28;
            const choice: TacticalObjectShot = {
                object: obstacle,
                aimPos: pos,
                distance: dist,
                score,
                kind: "explosive",
                enemyId: nearestEnemy.__id,
                enemyPos: nearestEnemy.data.pos as Vec2,
                safeRadius,
            };
            if (!best || choice.score > best.score) best = choice;
        }

        // Detect an on-screen enemy hidden by weak, destructible cover. The bot
        // attacks the first blocking object rather than locking the hidden body.
        for (const enemy of nearbyTacticalObjects) {
            if (enemy.__type !== ObjectType.Player) continue;
            if (enemy.__id === this.activePlayerId || this.isTeammate(enemy.__id)) continue;
            const enemyPos = enemy.data.pos as Vec2 | undefined;
            if (!enemyPos || enemy.data.dead || Number(enemy.data.layer ?? 0) !== this.myLayer()) continue;
            if (!pointInsideViewport(myPos, enemyPos, viewport, 0.8)) continue;
            if (this.pointHiddenByConcealment(myPos, enemyPos, this.currentConcealmentZones)) continue;
            if (this.hasLineOfSight(myPos, enemyPos, enemy.__id)) continue;
            const blocker = this.firstBlockingObstacle(myPos, enemyPos);
            if (!blocker) continue;
            const blockerPos = blocker.data.pos as Vec2;
            if (this.isMetalRicochetObstacle(blocker)) {
                const ricochetSlot = this.chooseRicochetWeapon(distance(myPos, enemyPos));
                const ricochetPoint = ricochetSlot >= 0
                    ? this.calculateRicochetPoint(myPos, blocker, enemyPos)
                    : null;
                if (ricochetPoint) {
                    const ricochetDistance = distance(myPos, ricochetPoint);
                    const roleBonus = this.currentSpecialRole === "marksman" ? 18 : 0;
                    const choice: TacticalObjectShot = {
                        object: blocker,
                        aimPos: ricochetPoint,
                        distance: ricochetDistance,
                        score: 102 + roleBonus + this.countEnemiesNear(enemyPos, 5.5) * 12 - ricochetDistance * 0.22,
                        kind: "ricochet",
                        enemyId: enemy.__id,
                        enemyPos,
                        safeRadius: 0,
                    };
                    if (!best || choice.score > best.score) best = choice;
                    continue;
                }
            }
            if (!this.isDestructibleCover(blocker)) continue;
            if (!this.hasLineOfSight(myPos, blockerPos, 0, blocker.__id)) continue;
            const healthT = Number(blocker.data.healthT ?? 1);
            const dist = distance(myPos, blockerPos);
            const clustered = this.countEnemiesNear(enemyPos, 5.5);
            const weaponSlot = this.chooseCombatWeapon(dist, -1, true, healthT, clustered, 0);
            const weaponType = this.local.weapons[weaponSlot]?.type ?? "";
            const obstaclePower = Number(getBulletDef(weaponType)?.obstacleDamage ?? 0);
            if (obstaclePower <= 0 || healthT > 0.92 && obstaclePower < 1.45) continue;
            const score = 76 + (1 - healthT) * 92 + obstaclePower * 22 + clustered * 14 - dist * 0.25;
            const choice: TacticalObjectShot = {
                object: blocker,
                aimPos: blockerPos,
                distance: dist,
                score,
                kind: "cover",
                enemyId: enemy.__id,
                enemyPos,
                safeRadius: 0,
            };
            if (!best || choice.score > best.score) best = choice;
        }

        if (best) {
            this.currentTacticalObjectId = best.object.__id;
            this.tacticalObjectLockUntil = timestamp + 700;
        } else if (timestamp >= this.tacticalObjectLockUntil) {
            this.currentTacticalObjectId = 0;
        }
        return best;
    }

    private engageTacticalObject(
        myPos: Vec2,
        choice: TacticalObjectShot,
        timestamp: number,
    ): void {
        const healthT = Number(choice.object.data.healthT ?? 1);
        const clustered = this.countEnemiesNear(choice.enemyPos, choice.kind === "explosive" ? choice.safeRadius : 5.5);
        const ricochetSlot = choice.kind === "ricochet"
            ? this.chooseRicochetWeapon(distance(myPos, choice.enemyPos))
            : -1;
        const slot = ricochetSlot >= 0
            ? ricochetSlot
            : this.chooseCombatWeapon(
                  choice.distance,
                  -1,
                  choice.kind === "cover",
                  healthT,
                  clustered,
                  0,
              );
        this.equipSlot(slot);
        const weapon = this.local.weapons[slot];
        const def = gameDef(weapon?.type ?? "");
        this.output.aimDir = normalize(sub(choice.aimPos, myPos));
        this.output.mouseLen = clamp(choice.distance * 8, 12, net.Constants.MouseMaxDist);
        const tangent = mul(perpendicular(this.output.aimDir), this.strafeSign);
        this.moveDirection(tangent);
        if (!weapon || def?.type !== "gun") return;
        if (weapon.ammo <= 0) {
            if (this.reserveAmmoForWeapon(weapon.type) > 0) this.addInput(GameConfig.Input.Reload);
            return;
        }
        if (choice.kind === "explosive" && this.countAlliesNear(choice.aimPos, choice.safeRadius + 1.5) > 0) return;
        const canHitObject =
            choice.distance <= gunRange(weapon.type) &&
            this.hasLineOfSight(myPos, choice.aimPos, 0, choice.object.__id) &&
            (choice.kind !== "ricochet" || this.weaponSupportsRicochet(weapon.type));
        if (canHitObject) {
            this.output.shootStart = true;
            this.output.shootHold = def.fireMode === "auto" || def.autoAttack === true;
            if (config.combatDebug && timestamp - this.lastCounterfireAt > 500) {
                console.log(
                    `[bot ${this.id}] tactical-shot kind=${choice.kind} object=${choice.object.data.type} ` +
                        `score=${choice.score.toFixed(1)} health=${healthT.toFixed(2)}`,
                );
                this.lastCounterfireAt = timestamp;
            }
        }
    }

    private teammateSeparation(myPos: Vec2): Vec2 {
        let result = v2.create(0, 0);
        const separationRange = this.currentFactionOrder
            ? clamp(this.currentFactionOrder.spacing, 5.5, 11)
            : 5.5;
        for (const object of this.spatialGrid.queryRadius(myPos, Math.max(12, separationRange))) {
            if (object.__type !== ObjectType.Player) continue;
            if (
                object.__id === this.activePlayerId ||
                !this.isTeammate(object.__id) ||
                !object.data.pos ||
                object.data.dead
            ) {
                continue;
            }
            const teammatePos = object.data.pos as Vec2;
            const dist = distance(myPos, teammatePos);
            if (dist <= 0.05 || dist > separationRange) continue;
            result = add(
                result,
                mul(normalize(sub(myPos, teammatePos)), (separationRange - dist) / separationRange),
            );
        }
        return lengthSq(result) > 0.001 ? normalize(result) : result;
    }

    private chooseCombatWeapon(
        distanceToEnemy: number,
        excludedSlot = -1,
        targetBehindCover = false,
        coverHealthT = 1,
        clusteredEnemies = 1,
        targetSpeed = 0,
        quickResponse = false,
        timestamp = now(),
    ): number {
        let bestSlot = GameConfig.WeaponSlot.Melee;
        let bestScore = -Infinity;
        const maximumScope = maxOwnedScope(String(this.local.scope ?? "1xscope"), this.local.inventory);
        const myPos = (this.getSelf()?.data.pos as Vec2 | undefined) ?? v2.create(0, 0);
        const gasPhase = this.currentMapPhase();
        const underAirstrike = this.airstrikeThreat(myPos, timestamp) !== null;
        const allyCount = this.countAlliesNear(myPos, 16);
        for (let slot = 0; slot < this.local.weapons.length; slot++) {
            if (slot === excludedSlot) continue;
            const weapon = this.local.weapons[slot];
            if (!weapon?.type) continue;
            const def = gameDef(weapon.type);
            if (!def) continue;

            let score = -1000;
            if (def.type === "gun") {
                const reserveAmmo = this.duelModeActive
                    ? 999
                    : this.reserveAmmoForWeapon(weapon.type);
                const hasAmmo = weapon.ammo > 0 || reserveAmmo > 0 || def.ammoInfinite;
                if (!hasAmmo) continue;
                const bullet = getBulletDef(weapon.type);
                const mastery = scoreWeaponMastery(def as WeaponMasteryDef, bullet, {
                    distance: distanceToEnemy,
                    targetSpeed,
                    targetMoving: targetSpeed > 1.2,
                    shooterMoving: this.isMoving(),
                    targetBehindCover,
                    coverHealthT,
                    clusteredEnemies,
                    ammoInClip: Number(weapon.ammo ?? 0),
                    reserveAmmo,
                    currentWeapon: slot === this.local.curWeapIdx,
                    maxScopeLevel: maximumScope.level,
                    gasPhase,
                    underAirstrike,
                    allyCount,
                    lastWeaponType: this.local.weapons[this.local.curWeapIdx]?.type ?? "",
                    explosiveEffectiveness: this.currentTargetHasPerk("flak_jacket", timestamp) ? 0.45 : 1,
                    mobilityBonus:
                        this.selfHasPerk("windwalk", timestamp) && distanceToEnemy < 35 ? 14 : 0,
                });
                score = mastery.score;
                if (this.selfHasPerk("explosive_rounds", timestamp) && targetBehindCover) score += 24;
                if (quickResponse) {
                    const fireDelay = Math.max(0.035, Number(def.fireDelay ?? 0.25));
                    const readyDps = gunDamage(weapon.type) / fireDelay;
                    score += readyDps * 0.095 + (weapon.ammo > 0 ? 26 : -24);
                    if (slot === this.local.curWeapIdx) score += 4;
                    if (def.isLauncher || Boolean(getBulletDef(weapon.type)?.onHit)) score -= 18;
                }
                const range = gunRange(weapon.type);
                if (config.mapAi) {
                    if (range <= 48) score *= this.mapNavigator.profile.closeWeaponBias;
                    if (range >= 72) score *= this.mapNavigator.profile.longWeaponBias;
                }
                if (distanceToEnemy > range) score -= (distanceToEnemy - range) * 3.2;
                if (weapon.ammo <= 0) score -= 20;
                score += specialRoleWeaponModifier(
                    this.currentSpecialRole,
                    weapon.type,
                    String(def.type ?? ""),
                    range,
                    distanceToEnemy,
                );
                score += this.modeStrategy.weaponScoreModifier({
                    weaponType: weapon.type,
                    defType: String(def.type ?? ""),
                    range,
                    distance: distanceToEnemy,
                    explosive: Boolean(def.isLauncher || getBulletDef(weapon.type)?.onHit),
                    phase: gasPhase,
                    targetBehindCover,
                });
                if (this.factionModeActive()) {
                    if (this.factionDoctrine === "marksman" && range >= 70) score += 38;
                    if (this.factionDoctrine === "vanguard" && range <= 58) score += 26;
                    if (this.factionDoctrine === "fire-support" && /m249|pkp|dp28|qbb|lmg/i.test(weapon.type)) score += 34;
                    if (this.factionDoctrine === "grenadier" && def.isLauncher) score += 42;
                }
            } else if (def.type === "melee") {
                score = distanceToEnemy <= 5.2 ? meleeScore(weapon.type) * 0.45 + 35 : -30;
                if (targetBehindCover && distanceToEnemy <= 4.8) score += meleeScore(weapon.type) * 0.65;
                score += specialRoleWeaponModifier(
                    this.currentSpecialRole,
                    weapon.type,
                    String(def.type ?? ""),
                    0,
                    distanceToEnemy,
                );
            }
            if (score > bestScore) {
                bestScore = score;
                bestSlot = slot;
            }
        }
        return bestSlot;
    }

    private idealWeaponRange(type: string): number {
        const def = gameDef(type);
        if (def?.type === "melee") return 3.2;
        if (def?.type !== "gun") return 18;
        const count = Number(def.bulletCount ?? 1);
        const spread = Number(def.shotSpread ?? 5);
        if (count > 1 || spread > 10) return 11;
        return clamp(gunRange(type) * 0.52, 18, 58);
    }

    private reserveAmmoForWeapon(type: string): number {
        const def = gameDef(type);
        if (!def || def.type !== "gun" || def.ammoInfinite || this.duelModeActive) return 999;
        return Number(this.local.inventory[def.ammo] ?? 0);
    }

    private getAdrenalineLevel(): number {
        // The protocol calls the adrenaline bar `boost`; no separate
        // `adrenaline` field is serialized by UpdateMsg.
        return clampAdrenaline(Number(this.local.boost ?? 0));
    }

    private hasRecentBallisticPressure(timestamp: number): boolean {
        const threat = this.recentBallisticThreat;
        return !!threat && threat.confidence > 0.4 && timestamp - threat.updatedAt < 950;
    }

    private adrenalineObjective(myPos: Vec2): Vec2 {
        if (this.currentFactionOrder) {
            return this.currentFactionOrder.formationAnchor ?? this.currentFactionOrder.objective;
        }
        if (this.currentLootId) {
            const lootPos = this.objectPool.getObjById(this.currentLootId)?.data.pos as Vec2 | undefined;
            if (lootPos) return lootPos;
        }
        if (this.currentCrateId) {
            const cratePos = this.objectPool.getObjById(this.currentCrateId)?.data.pos as Vec2 | undefined;
            if (cratePos) return cratePos;
        }
        if (this.isOutsideGas(myPos)) {
            const circle = this.currentGasCircle();
            if (circle) return this.gasEscapeTarget(myPos, circle.center, circle.radius);
        }
        return this.exploreTarget;
    }

    private adrenalineObjectiveDistance(myPos: Vec2): number {
        return distance(myPos, this.adrenalineObjective(myPos));
    }

    private adrenalineObjectiveContested(myPos: Vec2): boolean {
        const target = this.adrenalineObjective(myPos);
        return (
            this.countEnemiesNear(target, 26) > 0 ||
            this.currentFactionOrder?.stance === "attack" ||
            distance(myPos, target) > 72
        );
    }

    private chooseAdrenalineConsumable(
        myPos: Vec2,
        enemyDistance: number,
        outsideGas: boolean,
        timestamp: number,
    ): "soda" | "painkiller" | "" {
        // Duel rooms define the opening boost. `inherit` preserves that value,
        // while `prohibited` disables boost consumables entirely. Only `build`
        // permits the normal soda/painkiller planner.
        if (this.duelModeActive && config.duelAdrenalinePolicy !== "build") return "";
        const target = this.adrenalineObjective(myPos);
        const actionItem = String(this.getSelf()?.data.actionItem ?? "");
        const item = chooseAdrenalineItem({
            level: this.getAdrenalineLevel(),
            health: this.local.health,
            phase: this.currentMapPhase(),
            enemyNearby: enemyDistance < 30 || this.countEnemiesNear(myPos, 30) > 0,
            underBallisticThreat: this.hasRecentBallisticPressure(timestamp),
            outsideGas,
            underAirstrike: this.airstrikeThreat(myPos, timestamp) !== null,
            recentlyDamaged: timestamp - this.lastDamagedAt < 1150,
            actionActive: actionItem !== "",
            sodaCount: Number(this.local.inventory.soda ?? 0),
            painkillerCount: Number(this.local.inventory.painkiller ?? 0),
            distanceToObjective: distance(myPos, target),
            factionMode: this.factionModeActive(),
            contestedObjective: this.adrenalineObjectiveContested(myPos),
            timestamp,
            lastUseAt: this.lastAdrenalineUseAt,
        });
        if (item && config.debug && timestamp - this.lastAdrenalineLogAt > 1800) {
            this.lastAdrenalineLogAt = timestamp;
            console.log(
                `[bot ${this.id}] adrenaline=${this.getAdrenalineLevel().toFixed(0)} ` +
                    `target=${desiredAdrenalineLevel({
                        phase: this.currentMapPhase(),
                        distanceToObjective: distance(myPos, target),
                        factionMode: this.factionModeActive(),
                        contestedObjective: this.adrenalineObjectiveContested(myPos),
                    })} use=${item}`,
            );
        }
        return item;
    }

    private applyAdrenalineMovement(
        myPos: Vec2,
        baseDirection: Vec2,
        targetPos: Vec2,
        purpose: AdrenalineMovementPurpose,
        timestamp: number,
        contestedObjective: boolean,
    ): Vec2 {
        if (this.duelModeActive && config.duelAdrenalinePolicy === "prohibited") {
            return normalize(baseDirection);
        }
        const targetDistance = distance(myPos, targetPos);
        const plan = adrenalineMovementPlan({
            level: this.getAdrenalineLevel(),
            phase: this.currentMapPhase(),
            purpose,
            distanceToTarget: targetDistance,
            lowHealth: this.local.health < 45,
            underBallisticThreat: this.hasRecentBallisticPressure(timestamp),
            factionMode: this.factionModeActive(),
            contestedObjective,
        });
        if (!plan.active) return normalize(baseDirection);

        // Movement input is digital. The server applies the real boost speed from
        // GameConfig.player.boostMoveSpeed; the bot only commits more directly to
        // the objective instead of pretending a longer vector increases speed.
        const direct = normalize(sub(targetPos, myPos));
        const committed = normalize(
            add(mul(normalize(baseDirection), 1 - plan.directWeight), mul(direct, plan.directWeight)),
        );
        if (plan.preferMeleeForTravel && this.local.curWeapIdx !== GameConfig.WeaponSlot.Melee) {
            this.equipSlot(GameConfig.WeaponSlot.Melee);
        }
        return committed;
    }

    private isMedicineItem(type: string): boolean {
        return type === "bandage" || type === "healthkit" || type === "soda" || type === "painkiller";
    }

    private nearestImmediateHostile(
        myPos: Vec2,
        maxDistance = 36,
    ): { pos: Vec2; distance: number; visible: boolean } | null {
        let best: { pos: Vec2; distance: number; visible: boolean } | null = null;
        for (const object of this.objectPool.values(ObjectType.Player)) {
            const pos = object.data.pos as Vec2 | undefined;
            if (
                !pos ||
                object.__id === this.activePlayerId ||
                object.data.dead ||
                this.isTeammate(object.__id) ||
                Number(object.data.layer ?? this.myLayer()) !== this.myLayer()
            ) {
                continue;
            }
            const dist = distance(myPos, pos);
            if (dist > maxDistance || (best && dist >= best.distance)) continue;
            best = { pos: v2.create(pos.x, pos.y), distance: dist, visible: true };
        }
        return best;
    }

    private recentHealingThreat(
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): { pos: Vec2; distance: number; visible: boolean } | null {
        const immediate = this.nearestImmediateHostile(myPos, 42);
        if (immediate) {
            this.healThreatPos = v2.create(immediate.pos.x, immediate.pos.y);
            this.healThreatUntil = timestamp + 3600;
            return immediate;
        }
        if (enemy?.object.data.pos) {
            const pos = enemy.object.data.pos as Vec2;
            this.healThreatPos = v2.create(pos.x, pos.y);
            this.healThreatUntil = timestamp + 3600;
            return { pos, distance: enemy.distance, visible: true };
        }

        const ballistic = this.recentBallisticThreat;
        if (ballistic && timestamp - ballistic.updatedAt <= 1200 && ballistic.confidence >= 0.45) {
            const pos = ballistic.estimatedShooterPos as Vec2;
            this.healThreatPos = v2.create(pos.x, pos.y);
            this.healThreatUntil = timestamp + 2600;
            return { pos, distance: distance(myPos, pos), visible: false };
        }

        let best: { pos: Vec2; distance: number; visible: boolean; score: number } | null = null;
        for (const [playerId, memory] of this.playerMemory) {
            if (
                playerId === this.activePlayerId ||
                this.isTeammate(playerId) ||
                timestamp - memory.seenAt > 3600
            ) {
                continue;
            }
            const object = this.objectPool.getObjById(playerId);
            if (object?.data.dead || Number(object?.data.layer ?? this.myLayer()) !== this.myLayer()) continue;
            const dist = distance(myPos, memory.pos);
            const age = timestamp - memory.seenAt;
            const score = dist + age * 0.012;
            if (!best || score < best.score) {
                best = {
                    pos: v2.create(memory.pos.x, memory.pos.y),
                    distance: dist,
                    visible: false,
                    score,
                };
            }
        }
        if (best) {
            this.healThreatPos = v2.create(best.pos.x, best.pos.y);
            this.healThreatUntil = timestamp + 2200;
            return { pos: best.pos, distance: best.distance, visible: false };
        }

        if (this.healThreatPos && timestamp < this.healThreatUntil) {
            return {
                pos: this.healThreatPos,
                distance: distance(myPos, this.healThreatPos),
                visible: false,
            };
        }
        return null;
    }

    private healingIndoorsAt(point: Vec2): boolean {
        return this.currentConcealmentZones.some(
            (zone) =>
                zone.kind === "roof" &&
                !zone.ceilingDead &&
                zone.layer === this.myLayer() &&
                pointInsideConcealment(point, zone, -Math.min(0.45, zone.radius * 0.08)),
        );
    }

    private isIndoorsNow(point: Vec2): boolean {
        if (this.hasAuthoritativeIndoorState) return this.local.indoors;
        return Boolean(this.getSelf()?.data.indoors) || this.healingIndoorsAt(point);
    }

    private isStrictlyOutdoorForFlare(point: Vec2): boolean {
        if (this.myLayer() !== 0) return false;
        if (this.hasAuthoritativeIndoorState) return !this.local.indoors;
        return !this.isIndoorsNow(point);
    }

    private currentRoofZoneAt(point: Vec2): ConcealmentZone | null {
        let best: ConcealmentZone | null = null;
        let bestRadius = Infinity;
        for (const zone of this.currentConcealmentZones) {
            if (
                zone.kind !== "roof" ||
                zone.ceilingDead ||
                zone.layer !== this.myLayer() ||
                !pointInsideConcealment(point, zone, -Math.min(0.35, zone.radius * 0.06))
            ) {
                continue;
            }
            if (zone.radius < bestRadius) {
                best = zone;
                bestRadius = zone.radius;
            }
        }
        return best;
    }

    private healingSafetyAt(
        point: Vec2,
        threat: { pos: Vec2; distance: number; visible: boolean } | null,
        outsideGas: boolean,
        underAirstrike: boolean,
        timestamp: number,
        actionAlreadyActive: boolean,
    ): HealSafetyDecision {
        const enemyHasLineOfSight = Boolean(
            threat &&
                this.hasLineOfSight(
                    threat.pos,
                    point,
                    this.activePlayerId,
                ),
        );
        const inHardCover = Boolean(threat && !enemyHasLineOfSight);
        return assessHealSafety({
            health: this.local.health,
            enemyDistance: threat?.distance ?? Infinity,
            enemyHasLineOfSight,
            inHardCover,
            indoors: this.healingIndoorsAt(point),
            outsideGas,
            underAirstrike,
            ballisticPressure: this.hasRecentBallisticPressure(timestamp),
            millisecondsSinceDamage: Math.max(0, timestamp - this.lastDamagedAt),
            actionAlreadyActive,
        });
    }

    private validHealingCoverObstacle(object: GameObject): boolean {
        if (object.__type !== ObjectType.Obstacle) return false;
        const data = object.data;
        const pos = data.pos as Vec2 | undefined;
        if (!pos || data.dead || Number(data.layer ?? 0) !== this.myLayer()) return false;
        if (data.isDoor && data.door?.open) return false;
        const type = String(data.type ?? "");
        if (/bush|grass|smoke|window|water|decal|barrel|tank|explosive/i.test(type)) return false;
        if (this.isExplosiveObstacle(object)) return false;
        if (Number(data.healthT ?? 1) < 0.32) return false;
        return this.obstacleRadius(object) >= 0.65;
    }

    private chooseHealingCoverTarget(
        myPos: Vec2,
        threat: { pos: Vec2; distance: number; visible: boolean } | null,
        timestamp: number,
    ): Vec2 | null {
        if (!threat) return null;
        if (
            this.healCoverTarget &&
            timestamp < this.healCoverUntil &&
            distance(myPos, this.healCoverTarget) > 1.1 &&
            !this.isOutsideGas(this.healCoverTarget)
        ) {
            return this.healCoverTarget;
        }

        let best: Vec2 | null = null;
        let bestScore = Infinity;
        for (const object of this.spatialGrid.queryRadius(myPos, 34)) {
            if (!this.validHealingCoverObstacle(object)) continue;
            const obstaclePos = object.data.pos as Vec2;
            const radius = this.obstacleRadius(object);
            const awayFromEnemy = normalize(sub(obstaclePos, threat.pos));
            const side = perpendicular(awayFromEnemy);
            const clearance = radius + GameConfig.player.radius + 0.75;
            const candidates = [
                add(obstaclePos, mul(awayFromEnemy, clearance)),
                add(add(obstaclePos, mul(awayFromEnemy, clearance)), mul(side, 0.9)),
                add(add(obstaclePos, mul(awayFromEnemy, clearance)), mul(side, -0.9)),
            ];
            for (const raw of candidates) {
                const candidate = v2.create(
                    clamp(raw.x, 2, Math.max(2, this.mapWidth - 2)),
                    clamp(raw.y, 2, Math.max(2, this.mapHeight - 2)),
                );
                if (this.isOutsideGas(candidate)) continue;
                if (distance(candidate, threat.pos) < 8.5) continue;
                if (this.hasLineOfSight(threat.pos, candidate, this.activePlayerId)) continue;
                if (!this.canNavigateResourcePath(myPos, candidate, object.__id, object.__id)) continue;
                const routeDistance = distance(myPos, candidate);
                const score =
                    routeDistance * 1.25 -
                    Math.min(18, distance(candidate, threat.pos) * 0.12) +
                    (Number(object.data.healthT ?? 1) < 0.55 ? 9 : 0);
                if (score < bestScore) {
                    bestScore = score;
                    best = candidate;
                }
            }
        }

        if (!best) {
            const indoor = this.currentConcealmentZones
                .filter(
                    (zone) =>
                        zone.kind === "roof" &&
                        !zone.ceilingDead &&
                        zone.layer === this.myLayer(),
                )
                .map((zone) => ({
                    point: v2.create(zone.center.x, zone.center.y),
                    score: distance(myPos, zone.center),
                }))
                .filter(
                    (choice) =>
                        choice.score <= 34 &&
                        !this.isOutsideGas(choice.point) &&
                        !this.hasLineOfSight(threat.pos, choice.point, this.activePlayerId),
                )
                .sort((a, b) => a.score - b.score)[0];
            best = indoor?.point ?? null;
        }

        if (best) {
            this.healCoverTarget = v2.create(best.x, best.y);
            this.healCoverUntil = timestamp + 2200;
        }
        return best;
    }

    private moveToHealingCover(
        myPos: Vec2,
        target: Vec2 | null,
        threat: { pos: Vec2; distance: number; visible: boolean } | null,
        timestamp: number,
    ): void {
        const threatPos = threat?.pos ?? this.healThreatPos;
        if (target) {
            const direction = this.steerToward(myPos, target, timestamp, 0, this.id + 701);
            this.moveDirection(direction);
            this.output.aimDir = threatPos ? normalize(sub(threatPos, myPos)) : direction;
            return;
        }
        if (threatPos) {
            const away = normalize(sub(myPos, threatPos));
            const evade = normalize(add(mul(away, 1.2), mul(perpendicular(away), this.strafeSign * 0.42)));
            this.moveDirection(evade);
            this.output.aimDir = normalize(sub(threatPos, myPos));
            return;
        }
        this.explore(myPos, timestamp);
    }

    private moveWhileHealing(
        myPos: Vec2,
        target: Vec2 | null,
        threat: { pos: Vec2; distance: number; visible: boolean } | null,
        timestamp: number,
    ): void {
        const threatPos = threat?.pos ?? this.healThreatPos;
        if (target && distance(myPos, target) > 0.8) {
            const towardCover = this.steerToward(myPos, target, timestamp, 0, this.id + 1701);
            this.moveDirection(towardCover);
            this.output.aimDir = threatPos ? normalize(sub(threatPos, myPos)) : towardCover;
            return;
        }
        if (threatPos) {
            const away = normalize(sub(myPos, threatPos));
            // Mostly lateral movement keeps the same cover between the two players
            // while the smaller retreat component makes flanking take longer.
            const lateral = mul(perpendicular(away), this.strafeSign * 0.88);
            const drift = normalize(add(mul(away, 0.36), lateral));
            const safeDrift = this.steerToward(
                myPos,
                add(myPos, mul(drift, 5.5)),
                timestamp,
                0,
                this.id + 1702,
            );
            this.moveDirection(safeDrift);
            this.output.aimDir = normalize(sub(threatPos, myPos));
            return;
        }
        // No known threat: make a short deterministic orbit instead of walking
        // out of cover toward an arbitrary exploration point.
        const facing = normalize(this.output.aimDir, v2.create(1, 0));
        const orbit = mul(perpendicular(facing), this.strafeSign);
        const safeOrbit = this.steerToward(
            myPos,
            add(myPos, mul(orbit, 2.4)),
            timestamp,
            0,
            this.id + 1703,
        );
        this.moveDirection(safeOrbit);
    }

    private chooseMedicine(
        myPos: Vec2,
        enemyDistance: number,
        outsideGas: boolean,
        timestamp: number,
    ): string {
        const health = this.local.health;
        const boost = this.local.boost;
        const safeFromEnemy =
            enemyDistance >=
            (config.mapAi
                ? this.mapNavigator.healEnemyRange(this.profile.healEnemyRange)
                : this.profile.healEnemyRange);
        const recentlyDamaged = timestamp - this.lastDamagedAt < 1150;
        const inventory = this.local.inventory;
        const roleProfile = specialRoleProfile(this.currentSpecialRole);
        const nearbyRoleStats = this.nearbyRoleStats(
            (this.getSelf()?.data.pos as Vec2 | undefined) ?? v2.create(0, 0),
            GameConfig.player.medicHealRange + 1,
            timestamp,
        );
        const recentlyRevived = timestamp < this.recentlyRevivedUntil;

        if (outsideGas && health > 27) return "";

        const medicClusterBonus =
            this.currentSpecialRole === "medic" && nearbyRoleStats.injuredAllies >= 2 ? 12 : 0;
        if (
            recentlyRevived &&
            Number(inventory.healthkit ?? 0) > 0
        ) {
            return "healthkit";
        }
        if (
            health <= roleProfile.healHealthkitAt + medicClusterBonus &&
            Number(inventory.healthkit ?? 0) > 0
        ) {
            return "healthkit";
        }
        if (
            health <= roleProfile.healBandageAt + medicClusterBonus * 0.5 &&
            Number(inventory.bandage ?? 0) > 0
        ) {
            return "bandage";
        }
        if (health <= 58 && Number(inventory.healthkit ?? 0) > 0) return "healthkit";

        if (safeFromEnemy && !recentlyDamaged) {
            const adrenalineItem = this.chooseAdrenalineConsumable(
                myPos,
                enemyDistance,
                outsideGas,
                timestamp,
            );
            if (adrenalineItem) return adrenalineItem;

            // Role thresholds remain a conservative fallback when the strategic
            // target is nearby and the full adrenaline planner preserves stock.
            if (
                (!this.duelModeActive || config.duelAdrenalinePolicy === "build") &&
                boost <= roleProfile.boostSodaAt &&
                Number(inventory.soda ?? 0) > 1 &&
                this.currentMapPhase() !== "early"
            ) {
                return "soda";
            }
        }
        return "";
    }

    private useMedicine(
        item: string,
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): void {
        this.output.useItem = item;
        if (item === "soda" || item === "painkiller") {
            this.lastAdrenalineUseAt = timestamp;
        }
        const itemInput: Partial<Record<string, Input>> = {
            bandage: GameConfig.Input.UseBandage,
            healthkit: GameConfig.Input.UseHealthKit,
            soda: GameConfig.Input.UseSoda,
            painkiller: GameConfig.Input.UsePainkiller,
        };
        const input = itemInput[item];
        if (input !== undefined) this.addInput(input);

        // The server permits movement while using medicine (at reduced speed).
        // Start the action while already shifting toward hard cover rather than
        // presenting a stationary target during the first healing frame.
        const threat = this.recentHealingThreat(myPos, enemy, timestamp);
        const cover = this.chooseHealingCoverTarget(myPos, threat, timestamp);
        this.moveWhileHealing(myPos, cover, threat, timestamp);
    }

    private hasActiveOpeningResourceSweep(timestamp: number): boolean {
        const phase = this.currentMapPhase();
        const active = openingResourceSweepActive(this.openingResourceSweep, phase, timestamp);
        if (!active && this.openingResourceSweep.center) {
            this.openingResourceSweep = emptyOpeningResourceSweep();
        }
        return active;
    }

    private commitOpeningResourceSweep(
        targetPos: Vec2,
        sourceValue: number,
        timestamp: number,
    ): void {
        if (this.duelModeActive) return;
        this.openingResourceSweep = beginOrExtendOpeningResourceSweep(
            this.openingResourceSweep,
            targetPos,
            sourceValue,
            this.currentMapPhase(),
            timestamp,
        );
    }

    private clearOpeningResourceSweep(): void {
        this.openingResourceSweep = emptyOpeningResourceSweep();
    }

    private chooseLoot(myPos: Vec2, timestamp: number): LootChoice | null {
        if (this.duelModeActive || !this.modeStrategy.profile.lootEnabled) return null;
        const phase = this.currentMapPhase();
        const sweepActive = this.hasActiveOpeningResourceSweep(timestamp);
        if (
            this.currentFactionOrder &&
            !this.currentFactionOrder.allowLoot &&
            !this.isUnderEquipped() &&
            !sweepActive
        ) {
            return null;
        }

        const locked = this.currentLootId ? this.objectPool.getObjById(this.currentLootId) : undefined;
        if (locked && timestamp < this.lootLockUntil && this.isValidLoot(locked)) {
            const lockedPos = locked.data.pos as Vec2;
            const lockedInSweep =
                !sweepActive ||
                openingResourceSweepContains(
                    this.openingResourceSweep,
                    lockedPos,
                    phase,
                    timestamp,
                );
            if (lockedInSweep) {
                const dist = distance(myPos, lockedPos);
                const score =
                    this.scoreLoot(locked, dist, timestamp) +
                    openingResourceSweepScoreBonus(
                        this.openingResourceSweep,
                        lockedPos,
                        phase,
                        timestamp,
                    );
                if (
                    score > 0 &&
                    this.squad.reserveLoot(locked.__id, this.id, score + 12, timestamp)
                ) {
                    return { object: locked, distance: dist, score, inOpeningSweep: sweepActive };
                }
            }
        }

        const mapLootRange = (config.mapAi
            ? config.lootScanRange * (0.82 + this.mapNavigator.profile.aggressiveLooting * 0.36)
            : config.lootScanRange) *
            this.modeStrategy.profile.lootRangeMultiplier *
            (this.modeStrategy.profile.potatoMode ? 1.65 : 1);
        const near: LootChoice[] = [];
        const mid: LootChoice[] = [];
        const far: LootChoice[] = [];

        // Stage one is deliberately cheap: inventory/value scoring and distance
        // bucketing only. During the opening sweep, candidates inside the current
        // resource point receive a large locality bonus and outside items are held
        // until the point has no useful loose loot or breakable containers left.
        for (const object of this.objectPool.values(ObjectType.Loot)) {
            if (!this.isValidLoot(object)) continue;
            if ((this.ignoredLootUntil.get(object.__id) ?? 0) > timestamp) continue;
            const pos = object.data.pos as Vec2;
            const dist = distance(myPos, pos);
            if (dist > mapLootRange) continue;

            let score = this.scoreLoot(object, dist, timestamp);
            if (score <= 0) continue;
            if (dist <= 10) score += 16;
            else if (dist <= 32) score += 5;
            else score -= 8;

            const inOpeningSweep = openingResourceSweepContains(
                this.openingResourceSweep,
                pos,
                phase,
                timestamp,
            );
            score += openingResourceSweepScoreBonus(
                this.openingResourceSweep,
                pos,
                phase,
                timestamp,
            );

            const choice: LootChoice = { object, distance: dist, score, inOpeningSweep };
            if (dist <= 10) near.push(choice);
            else if (dist <= 32) mid.push(choice);
            else far.push(choice);
        }

        const sortScore = (a: LootChoice, b: LootChoice): number => b.score - a.score;
        near.sort(sortScore);
        mid.sort(sortScore);
        far.sort(sortScore);

        const allCandidates = [...near, ...mid, ...far];
        const sweepCandidates = allCandidates.filter((candidate) => candidate.inOpeningSweep);
        // Returning null here deliberately hands control to chooseCrate(). That
        // method checks the same resource point for remaining containers and only
        // releases the sweep when both loose loot and containers are exhausted.
        const shortlist = sweepActive
            ? sweepCandidates.sort(sortScore).slice(0, 20)
            : [
                  ...near.slice(0, 10),
                  ...mid.slice(0, 8),
                  ...far.slice(0, 5),
              ].sort(sortScore);

        if (sweepActive && shortlist.length === 0) {
            if (this.currentLootId) this.squad.releaseLoot(this.currentLootId, this.id);
            this.currentLootId = 0;
            this.lootLockUntil = 0;
            return null;
        }

        let best: LootChoice | null = null;
        for (const candidate of shortlist) {
            const pos = candidate.object.data.pos as Vec2;
            if (
                candidate.distance > 3.2 &&
                !this.canNavigateLootPath(myPos, pos, candidate.object.__id, timestamp)
            ) {
                continue;
            }
            if (
                this.squad.reserveLoot(
                    candidate.object.__id,
                    this.id,
                    candidate.score,
                    timestamp,
                )
            ) {
                best = candidate;
                break;
            }
        }

        if (this.currentLootId && this.currentLootId !== best?.object.__id) {
            this.squad.releaseLoot(this.currentLootId, this.id);
        }
        this.currentLootId = best?.object.__id ?? 0;
        if (best) {
            const targetPos = best.object.data.pos as Vec2;
            const source = this.inferLootSourceContext(best.object, timestamp);
            this.commitOpeningResourceSweep(
                source.pos ?? targetPos,
                source.highValue,
                timestamp,
            );
        }
        const retainedSweep = best ? this.hasActiveOpeningResourceSweep(timestamp) : false;
        this.lootLockUntil = best
            ? timestamp + clamp(
                  1250 + best.distance * 72 + (retainedSweep ? 1200 : 0),
                  1400,
                  retainedSweep ? 6800 : 5200,
              )
            : 0;
        return best;
    }

    private isValidLoot(object: GameObject): boolean {
        if (object.__type !== ObjectType.Loot) return false;
        const data = object.data;
        if (!data.pos || !data.type || Number(data.layer ?? 0) !== this.myLayer()) return false;
        if (data.hasOwner && Number(data.ownerId ?? 0) !== this.activePlayerId) return false;
        return Boolean(gameDef(String(data.type)));
    }

    private gunPickupPlan(
        gunType: string,
        isPreloadedGun: boolean,
    ): { slot: number; improvement: number; emptySlot: boolean } | null {
        const gunSlots = [GameConfig.WeaponSlot.Primary, GameConfig.WeaponSlot.Secondary];
        const ownedTypes = gunSlots.map((slot) => this.local.weapons[slot]?.type ?? "");

        const incomingDef = gameDef(gunType);
        if (!incomingDef || incomingDef.type !== "gun") return null;
        const incomingAmmo = String(incomingDef.ammo ?? "");
        const incomingReserve = Number(this.local.inventory[incomingAmmo] ?? 0);

        // A second copy is useful only for definitions that explicitly support
        // dual wielding. One exception is a preloaded ground gun replacing an
        // identical but completely dry copy; rejecting that case leaves the bot
        // staring at usable ammunition packaged inside the dropped gun.
        if (ownedTypes.includes(gunType) && !incomingDef.dualWieldType) {
            const existingSameTypeWorks = gunSlots.some((slot) => {
                const weapon = this.local.weapons[slot];
                return (
                    weapon?.type === gunType &&
                    (Number(weapon.ammo ?? 0) > 0 || incomingReserve > 0)
                );
            });
            if (existingSameTypeWorks || !isPreloadedGun) return null;
        }

        const utilityOnly = isUtilityOnlyWeapon(gunType, String(incomingDef.name ?? ""));
        if (/^flare_gun(?:_dual)?$/.test(gunType)) {
            const visibleFlareAmmo = this.objectPool
                .values(ObjectType.Loot)
                .some((object) => String(object.data.type ?? "") === "flare");
            if (
                Number(this.local.inventory.flare ?? 0) <= 0 &&
                !visibleFlareAmmo &&
                this.currentSpecialRole !== "leader"
            ) {
                return null;
            }
        }

        const emptySlot = gunSlots.find((slot) => {
            const currentType = String(this.local.weapons[slot]?.type ?? "");
            return !currentType || gameDef(currentType)?.type !== "gun";
        });
        if (emptySlot !== undefined) {
            return { slot: emptySlot, improvement: utilityOnly ? 42 : 120, emptySlot: true };
        }
        // F-tier tools are useful only in an empty gun slot. They must never
        // replace a real damage weapon in the main loadout.
        if (utilityOnly) return null;

        const incomingEffective =
            gunScore(gunType, 35) +
            (isPreloadedGun ? 18 : 0) +
            (incomingReserve > 0 ? 8 : -8);

        const functionalSlots = gunSlots.filter((slot) => {
            const weapon = this.local.weapons[slot];
            const currentType = String(weapon?.type ?? "");
            const currentDef = gameDef(currentType);
            if (currentDef?.type !== "gun") return false;
            if (isUtilityOnlyWeapon(currentType, String(currentDef.name ?? ""))) return false;
            const reserve = Number(this.local.inventory[String(currentDef.ammo ?? "")] ?? 0);
            return Number(weapon?.ammo ?? 0) > 0 || reserve > 0;
        });

        // Treat utility tools and completely dry guns as disposable slots while
        // the bot has fewer than two functional firearms. Previously both slots
        // could be technically occupied, causing the pickup planner to reject a
        // nearby real gun and leave the AI effectively unarmed.
        if (functionalSlots.length < 2) {
            let disposableSlot = -1;
            let disposableScore = Infinity;
            for (const slot of gunSlots) {
                if (functionalSlots.includes(slot)) continue;
                const weapon = this.local.weapons[slot];
                const currentType = String(weapon?.type ?? "");
                const currentDef = gameDef(currentType);
                if (currentDef?.noDrop) continue;
                const score = currentDef?.type === "gun" ? gunScore(currentType, 20) : -100;
                if (score < disposableScore) {
                    disposableScore = score;
                    disposableSlot = slot;
                }
            }
            if (disposableSlot >= 0) {
                const improvement = incomingEffective - disposableScore;
                // With no functional weapon, accept any real gun that is not a
                // clear downgrade. With one working gun, fill the dead/utility slot.
                if (functionalSlots.length === 0 || improvement >= -4) {
                    return {
                        slot: disposableSlot,
                        improvement: Math.max(18, improvement),
                        emptySlot: false,
                    };
                }
            }
        }

        let weakestSlot = -1;
        let weakestEffective = Infinity;
        for (const slot of gunSlots) {
            const weapon = this.local.weapons[slot];
            const currentType = weapon?.type ?? "";
            const currentDef = gameDef(currentType);
            if (!currentType || currentDef?.type !== "gun" || currentDef.noDrop) continue;
            const currentAmmo = String(currentDef.ammo ?? "");
            const reserve = Number(this.local.inventory[currentAmmo] ?? 0);
            const effective =
                gunScore(currentType, 35) +
                (Number(weapon?.ammo ?? 0) > 0 ? 12 : reserve > 0 ? 6 : -12);
            if (effective < weakestEffective) {
                weakestEffective = effective;
                weakestSlot = slot;
            }
        }

        if (weakestSlot < 0) return null;
        const improvement = incomingEffective - weakestEffective;
        // Require a material loadout improvement. Small score differences and
        // role/map bonuses must not make two dropped rifles replace each other
        // forever while both have no ammunition.
        const threshold = isPreloadedGun ? 6 : 11;
        return improvement >= threshold
            ? { slot: weakestSlot, improvement, emptySlot: false }
            : null;
    }

    private scoreLoot(object: GameObject, dist: number, timestamp: number): number {
        const type = String(object.data.type ?? "");
        const count = Math.max(1, Number(object.data.count ?? 1));
        const def = gameDef(type);
        if (!def) return -1000;

        let value = 0;
        switch (def.type) {
            case "gun": {
                const plan = this.gunPickupPlan(type, Boolean(object.data.isPreloadedGun));
                if (!plan) return -1000;
                const newScore = gunScore(type, 35);
                const flareTool = /^flare_gun(?:_dual)?$/.test(type);
                value = flareTool
                    ? 175 + (Number(this.local.inventory.flare ?? 0) > 0 ? 70 : 0)
                    : plan.emptySlot
                      ? 155 + newScore * 0.35
                      : 34 + plan.improvement * 2.2;
                break;
            }
            case "ammo": {
                if (type === "flare") {
                    const hasFlareGun = this.local.weapons.some((weapon) =>
                        /^flare_gun(?:_dual)?$/.test(String(weapon?.type ?? "")),
                    );
                    const visibleFlareGun = this.objectPool
                        .values(ObjectType.Loot)
                        .some((loot) => /^flare_gun(?:_dual)?$/.test(String(loot.data.type ?? "")));
                    if (!hasFlareGun && !visibleFlareGun && this.currentSpecialRole !== "leader") {
                        return -100;
                    }
                    const current = Number(this.local.inventory.flare ?? 0);
                    if (current >= this.inventoryCapacity(type)) return -100;
                    value = 190 + Math.min(count, 3) * 45;
                    break;
                }
                const capacity = this.inventoryCapacity(type);
                const desired = Math.min(this.desiredAmmo(type), capacity);
                const current = Number(this.local.inventory[type] ?? 0);
                if (desired <= 0 || current >= capacity) return -100;
                value = 92 * clamp((desired - current) / Math.max(1, desired), -0.7, 1) +
                    Math.min(count, 45) * 0.45;
                break;
            }
            case "helmet":
            case "chest":
            case "backpack": {
                const currentType = String(this.getSelf()?.data[def.type] ?? "");
                const improvement = Number(def.level ?? 0) - getDefLevel(currentType);
                value = improvement > 0 ? 120 + improvement * 42 : -80;
                break;
            }
            case "scope": {
                const level = Number(def.level ?? getDefLevel(type));
                const currentLevel = Number(gameDef(this.local.scope)?.level ?? getDefLevel(this.local.scope));
                value = level > currentLevel ? 72 + (level - currentLevel) * 18 : -55;
                break;
            }
            case "heal": {
                const current = Number(this.local.inventory[type] ?? 0);
                const target = type === "bandage" ? 10 : 3;
                value = (target - current) * 15 + (this.local.health < 75 ? 42 : 0);
                break;
            }
            case "boost": {
                const current = Number(this.local.inventory[type] ?? 0);
                const target = type === "soda" ? 5 : 2;
                value = (target - current) * 14 + (this.local.boost < 45 ? 28 : 0);
                break;
            }
            case "melee": {
                const current = this.local.weapons[GameConfig.WeaponSlot.Melee]?.type ?? "fists";
                value = 36 + (meleeScore(type) - meleeScore(current)) * 0.7;
                break;
            }
            case "throwable": {
                const current = Number(this.local.inventory[type] ?? 0);
                value = current < 4 ? 38 - current * 7 : -20;
                break;
            }
            default:
                value = 4;
        }

        if (this.role === "support" && (def.type === "heal" || def.type === "boost")) value += 34;
        if (this.role === "support" && def.type === "ammo") value += 10;
        if (this.role === "scout" && def.type === "scope") value += 32;
        if (this.role === "scout" && def.type === "gun" && gunRange(type) >= 70) value += 26;
        if (this.role === "assault" && def.type === "gun" && gunRange(type) <= 55) value += 22;
        if (this.role === "assault" && (def.type === "helmet" || def.type === "chest")) value += 16;
        if (this.role === "leader" && def.type === "backpack") value += 12;
        value += specialRoleLootModifier(
            this.currentSpecialRole,
            type,
            String(def.type ?? ""),
            Number(this.local.inventory[type] ?? 0),
            this.local.health,
        );

        if (config.mapAi) {
            const lootSource = this.inferLootSourceContext(object, timestamp);
            value += this.mapNavigator.lootScoreModifier(
                type,
                String(def.type ?? ""),
                this.role,
                this.local.health,
                Number(this.local.inventory[type] ?? 0),
                lootSource,
            );
        }
        if (this.factionModeActive()) {
            value += factionCoordinator.lootScoreModifier(
                this.factionDoctrine,
                type,
                String(def.type ?? ""),
                this.local.health,
                Number(this.local.inventory[type] ?? 0),
            );
        }
        value += this.modeStrategy.lootScoreModifier({
            itemType: type,
            defType: String(def.type ?? ""),
            inventoryCount: Number(this.local.inventory[type] ?? 0),
            health: this.local.health,
            phase: this.currentMapPhase(),
        });
        if (object.data.isOld) value -= 3;
        return value - dist * 1.4;
    }

    private rememberLootSource(pos: Vec2, objectType: string, timestamp: number): void {
        const source = this.mapNavigator.classifyLootSource(objectType, pos);
        const expiresAt = timestamp + lootSourceMemoryMs(source.tier);
        const existing = this.recentLootSources.find(
            (entry) => entry.objectType === objectType && distance(entry.pos, pos) < 3,
        );
        if (existing) {
            existing.pos = v2.create(pos.x, pos.y);
            existing.expiresAt = expiresAt;
        } else {
            this.recentLootSources.push({
                pos: v2.create(pos.x, pos.y),
                objectType,
                expiresAt,
            });
        }
        while (this.recentLootSources.length > 24) this.recentLootSources.shift();
    }

    private inferLootSourceContext(object: GameObject, timestamp: number): LootSourceContext {
        const pos = object.data.pos as Vec2;
        for (let index = this.recentLootSources.length - 1; index >= 0; index -= 1) {
            if (this.recentLootSources[index].expiresAt <= timestamp) this.recentLootSources.splice(index, 1);
        }

        let bestType = "";
        let bestDistance = Infinity;
        for (const nearby of this.spatialGrid.queryRadius(pos, 12)) {
            if (nearby.__type !== ObjectType.Obstacle || nearby.data.dead) continue;
            const nearbyPos = nearby.data.pos as Vec2 | undefined;
            if (!nearbyPos) continue;
            const source = this.mapNavigator.classifyLootSource(String(nearby.data.type ?? ""), nearbyPos);
            if (source.tier === "unknown") continue;
            const dist = distance(pos, nearbyPos);
            const adjusted = dist - source.highValue * 0.018;
            if (adjusted < bestDistance) {
                bestDistance = adjusted;
                bestType = String(nearby.data.type ?? "");
            }
        }
        for (const remembered of this.recentLootSources) {
            const dist = distance(pos, remembered.pos);
            const source = this.mapNavigator.classifyLootSource(remembered.objectType, remembered.pos);
            if (dist > lootSourceAssociationRadius(source.tier)) continue;
            const adjusted = dist - source.highValue * 0.022;
            if (adjusted < bestDistance) {
                bestDistance = adjusted;
                bestType = remembered.objectType;
            }
        }
        return this.mapNavigator.lootSourceContextAt(pos, bestType);
    }

    private inventoryCapacity(itemType: string): number {
        const levels = GameConfig.bagSizes[itemType];
        if (!levels) return Number.POSITIVE_INFINITY;
        const backpackLevel = getDefLevel(String(this.getSelf()?.data.backpack ?? "backpack00"));
        const capacity = Number(levels[backpackLevel] ?? levels[0] ?? 0);
        return Number.isFinite(capacity) ? Math.max(0, capacity) : 0;
    }

    private desiredAmmo(ammoType: string): number {
        let desired = 0;
        for (const weapon of this.local.weapons) {
            const def = gameDef(weapon?.type ?? "");
            if (def?.type !== "gun" || def.ammo !== ammoType) continue;
            const maxClip = Number(def.maxClip ?? 30);
            desired += Math.max(45, maxClip * 3);
        }
        let multiplier = config.mapAi ? this.mapNavigator.ammoReserveMultiplier() : 1;
        multiplier *= this.modeStrategy.profile.ammoReserveMultiplier;
        multiplier *= specialRoleProfile(this.currentSpecialRole).ammoMultiplier;
        if (this.factionModeActive()) {
            if (this.factionDoctrine === "fire-support") multiplier *= 1.38;
            if (this.factionDoctrine === "marksman") multiplier *= 1.2;
            if (this.factionDoctrine === "medic") multiplier *= 0.9;
        }
        return Math.ceil(desired * multiplier);
    }

    private ammoUsage(ammoType: string): { uses: boolean; maxClip: number } {
        let uses = false;
        let maxClip = 0;
        for (const weapon of this.local.weapons) {
            const type = String(weapon?.type ?? "");
            const def = gameDef(type);
            if (def?.type !== "gun" || String(def.ammo ?? "") !== ammoType) continue;
            if (isUtilityOnlyWeapon(type, String(def.name ?? "")) && type !== "flare_gun") continue;
            uses = true;
            maxClip = Math.max(maxClip, Number(def.maxClip ?? 1));
        }
        return { uses, maxClip: Math.max(1, maxClip) };
    }

    private currentAmmoNeedType(): string | null {
        let bestType: string | null = null;
        let bestRatio = Infinity;
        for (const weapon of this.local.weapons.slice(0, 2)) {
            const type = String(weapon?.type ?? "");
            const def = gameDef(type);
            if (def?.type !== "gun" || isUtilityOnlyWeapon(type, String(def.name ?? ""))) {
                continue;
            }
            const ammoType = String(def.ammo ?? "");
            if (!ammoType) continue;
            const maxClip = Math.max(1, Number(def.maxClip ?? 30));
            const total = Number(weapon?.ammo ?? 0) + Number(this.local.inventory[ammoType] ?? 0);
            const ratio = total / maxClip;
            if (ratio < 1.25 && ratio < bestRatio) {
                bestRatio = ratio;
                bestType = ammoType;
            }
        }
        return bestType;
    }

    private shareableAmmoTypes(): Set<string> {
        const result = new Set<string>();
        for (const [ammoType, rawCount] of Object.entries(this.local.inventory)) {
            const def = gameDef(ammoType);
            if (def?.type !== "ammo") continue;
            const count = Number(rawCount ?? 0);
            const usage = this.ammoUsage(ammoType);
            if (
                canDropRequestedAmmo({
                    inventoryCount: count,
                    ownWeaponUsesAmmo: usage.uses,
                    ownMagazineSize: usage.maxClip,
                    minStackSize: Number(def.minStackSize ?? 0),
                })
            ) {
                result.add(ammoType);
            }
        }
        return result;
    }

    private sendDropItem(item: string, weaponSlot = 0): void {
        const msg = new net.DropItemMsg();
        msg.item = item;
        msg.weapIdx = weaponSlot;
        this.sendMsg(net.MsgType.DropItem, msg);
    }

    private sendGiftMarker(pos: Vec2, timestamp: number): void {
        if (timestamp - this.lastGiftMarkerAt < 1800) return;
        const msg = new net.EmoteMsg();
        msg.type = "ping_coming";
        msg.pos = v2.create(pos.x, pos.y);
        msg.isPing = true;
        this.sendMsg(net.MsgType.Emote, msg);
        this.lastGiftMarkerAt = timestamp;
    }

    private handleAmmoSharing(
        myPos: Vec2,
        enemyDistance: number,
        outsideGas: boolean,
        underAirstrike: boolean,
        usingMedicine: boolean,
        reviving: boolean,
        timestamp: number,
    ): boolean {
        for (const [key, expiry] of this.servedAmmoRequests) {
            if (expiry <= timestamp) this.servedAmmoRequests.delete(key);
        }
        if (
            (this.factionModeActive() && this.usableGunCount() === 0) ||
            outsideGas ||
            underAirstrike ||
            usingMedicine ||
            reviving ||
            this.pendingSpecialAction ||
            enemyDistance < 14 ||
            timestamp - this.lastDamagedAt < 800
        ) {
            return false;
        }

        const available = this.shareableAmmoTypes();
        if (available.size === 0) return false;
        const excluded = new Set(this.servedAmmoRequests.keys());
        const factionTeamId = this.myTeamId();
        const factionSharing = this.factionModeActive() && factionTeamId > 0;
        const assignment = factionSharing
            ? factionCoordinator.claimAmmoShare({
                  teamId: factionTeamId,
                  donorBotId: this.id,
                  donorPos: myPos,
                  availableAmmoTypes: available,
                  timestamp,
                  allowMultipleHumanDonors: true,
                  excludedKeys: excluded,
              })
            : this.squad.claimAmmoShare(
                  this.id,
                  myPos,
                  available,
                  timestamp,
                  false,
                  excluded,
              );
        if (!assignment) {
            this.pendingAmmoShareKey = "";
            return false;
        }

        this.pendingAmmoShareKey = assignment.key;
        const target = this.objectPool.getObjById(assignment.requesterPlayerId);
        const targetPos = (target?.data.pos as Vec2 | undefined) ?? assignment.pos;
        const targetDistance = distance(myPos, targetPos);
        this.output.aimDir = normalize(sub(targetPos, myPos), this.output.aimDir);
        this.output.mouseLen = clamp(targetDistance * 8, 8, net.Constants.MouseMaxDist);
        if (targetDistance > 5.2) {
            this.moveDirection(
                this.steerToward(myPos, targetPos, timestamp, 0, assignment.requesterPlayerId),
            );
            return true;
        }

        this.output.movement = EMPTY_MOVEMENT();
        if (timestamp - this.lastAmmoShareAt < 650) return true;
        const count = Number(this.local.inventory[assignment.ammoType] ?? 0);
        const def = gameDef(assignment.ammoType);
        const usage = this.ammoUsage(assignment.ammoType);
        if (
            !canDropRequestedAmmo({
                inventoryCount: count,
                ownWeaponUsesAmmo: usage.uses,
                ownMagazineSize: usage.maxClip,
                minStackSize: Number(def?.minStackSize ?? 0),
            })
        ) {
            this.servedAmmoRequests.set(assignment.key, timestamp + 4500);
            factionSharing
                ? factionCoordinator.releaseAmmoShare(factionTeamId, assignment.key, this.id)
                : this.squad.releaseAmmoShare(assignment.key, this.id);
            return false;
        }

        const amount = predictedAmmoDropAmount(count, Number(def?.minStackSize ?? 0));
        this.sendDropItem(assignment.ammoType);
        this.lastAmmoShareAt = timestamp;
        if (assignment.human) this.sendGiftMarker(myPos, timestamp);

        const remaining = Math.max(0, count - amount);
        const canContinueDump = canDropRequestedAmmo({
            inventoryCount: remaining,
            ownWeaponUsesAmmo: usage.uses,
            ownMagazineSize: usage.maxClip,
            minStackSize: Number(def?.minStackSize ?? 0),
        });
        if (!canContinueDump || usage.uses) {
            this.servedAmmoRequests.set(assignment.key, timestamp + 4500);
            factionSharing
                ? factionCoordinator.releaseAmmoShare(factionTeamId, assignment.key, this.id)
                : this.squad.releaseAmmoShare(assignment.key, this.id);
            this.pendingAmmoShareKey = "";
        }
        return true;
    }

    private collectLoot(myPos: Vec2, choice: LootChoice, timestamp: number): void {
        const targetPos = choice.object.data.pos as Vec2;
        const directDirection = normalize(sub(targetPos, myPos));
        const itemType = String(choice.object.data.type ?? "");
        const itemDef = gameDef(itemType);
        const pickupDistance = lootPickupDistance(itemType);
        const approachDistance = lootApproachDistance(itemType);
        this.output.aimDir = directDirection;
        this.output.mouseLen = clamp(choice.distance * 8, 8, net.Constants.MouseMaxDist);

        // Loot spawned inside a shipping container must be approached through the
        // open end. Direct steering treats the metal side panel as if it could be
        // walked through and makes bots stare at a gun through the wall. If a
        // destructible plank/barricade blocks the mouth, clear it first.
        if (this.routeToContainerLoot(myPos, targetPos, choice.object.__id, timestamp)) {
            return;
        }

        if (this.lastLootAttemptId !== choice.object.__id) {
            this.lastLootAttemptId = choice.object.__id;
            this.lastLootAttemptAt = 0;
            this.lootAttemptCount = 0;
        } else if (
            this.lootAttemptCount >= (itemDef?.type === "gun" ? 10 : 4) &&
            this.lastLootAttemptAt > 0 &&
            timestamp - this.lastLootAttemptAt >= 650
        ) {
            // The nearest-loot protocol can fail when another stack steals the
            // interaction or the server rejects a full inventory. Do not freeze
            // forever on one object: blacklist it briefly and re-plan.
            this.ignoredLootUntil.set(
                choice.object.__id,
                timestamp + (itemDef?.type === "gun" ? 900 : 2200),
            );
            this.squad.releaseLoot(choice.object.__id, this.id);
            if (this.currentLootId === choice.object.__id) this.currentLootId = 0;
            this.lastLootAttemptId = 0;
            this.lastLootAttemptAt = 0;
            this.lootAttemptCount = 0;
            return;
        }

        if (itemDef?.type === "gun") {
            const plan = this.gunPickupPlan(
                itemType,
                Boolean(choice.object.data.isPreloadedGun),
            );
            if (!plan) {
                this.ignoredLootUntil.set(choice.object.__id, timestamp + 3500);
                this.squad.releaseLoot(choice.object.__id, this.id);
                if (this.currentLootId === choice.object.__id) this.currentLootId = 0;
                return;
            }
            if (!plan.emptySlot && this.local.curWeapIdx !== plan.slot) {
                // The authoritative pickup code replaces the active gun when both
                // gun slots are occupied. Select the planned weakest slot first,
                // then pick the upgrade on the next acknowledged update.
                this.equipSlot(plan.slot);
                this.output.movement = EMPTY_MOVEMENT();
                return;
            }
        }

        // The protocol cannot identify a specific loot object: Input.Loot always
        // picks the nearest object. Walk almost on top of the selected item so a
        // nearby bandage/ammo stack cannot steal a gun pickup from this action.
        if (choice.distance > approachDistance) {
            this.moveDirection(
                this.steerToward(
                    myPos,
                    targetPos,
                    timestamp,
                    0,
                    choice.object.__id,
                ),
            );
        } else if (choice.distance <= pickupDistance) {
            this.output.movement = EMPTY_MOVEMENT();
            // Loot is deliberately sent without Interact. Interact can open a door
            // or start a revive instead of picking up the selected ground item.
            if (timestamp - this.lastLootAttemptAt >= 120) {
                this.addInput(GameConfig.Input.Loot);
                this.lastLootAttemptAt = timestamp;
                this.lootAttemptCount += 1;
            }
            this.squad.releaseLoot(choice.object.__id, this.id);
        }
    }

    private chooseCrate(
        myPos: Vec2,
        enemyDistance: number,
        timestamp: number,
        urgentWeaponSearch = false,
    ): CrateChoice | null {
        // Duel wooden boxes and rocks are tactical cover, never loot sources.
        if (this.duelModeActive || !this.modeStrategy.profile.crateLootEnabled) return null;
        const phase = this.currentMapPhase();
        const sweepActive = this.hasActiveOpeningResourceSweep(timestamp);
        if (
            this.currentFactionOrder &&
            !this.currentFactionOrder.allowCrates &&
            !sweepActive
        ) {
            return null;
        }
        if (urgentWeaponSearch) {
            if (enemyDistance < 3.2 || this.local.health < 24) return null;
        } else if (enemyDistance < 6.5 || this.local.health < 30) {
            return null;
        }

        const meleeSlot = GameConfig.WeaponSlot.Melee;
        const meleeType = this.local.weapons[meleeSlot]?.type || "fists";
        const locked = this.currentCrateId
            ? this.objectPool.getObjById(this.currentCrateId)
            : undefined;
        if (locked && timestamp < this.crateLockUntil && this.isLootCrate(locked)) {
            const lockedPos = locked.data.pos as Vec2;
            const lockedInSweep =
                !sweepActive ||
                openingResourceSweepContains(
                    this.openingResourceSweep,
                    lockedPos,
                    phase,
                    timestamp,
                );
            if (lockedInSweep) {
                const dist = distance(myPos, lockedPos);
                const remainingHealth = clamp(Number(locked.data.healthT ?? 1), 0.01, 1);
                const plan = resourceBreakPlan(
                    meleeType,
                    String(locked.data.type ?? ""),
                    remainingHealth,
                    Number(locked.data.scale ?? 1),
                );
                if (plan?.feasible) {
                    const score =
                        100 +
                        plan.expectedLootValue * 1.25 +
                        plan.priorityBias -
                        dist * 1.25 -
                        plan.estimatedHits * 4.5 +
                        openingResourceSweepScoreBonus(
                            this.openingResourceSweep,
                            lockedPos,
                            phase,
                            timestamp,
                        );
                    if (
                        score > 0 &&
                        this.squad.reserveCrate(locked.__id, this.id, score + 12, timestamp)
                    ) {
                        return {
                            object: locked,
                            distance: dist,
                            score,
                            estimatedHits: plan.estimatedHits,
                            expectedValue: plan.expectedLootValue,
                            searchBand: dist <= 12 ? "near" : dist <= 34 ? "mid" : "far",
                            inOpeningSweep: sweepActive,
                        };
                    }
                }
            }
        }

        const mapCrateRange = (config.mapAi
            ? config.crateScanRange * (0.82 + this.mapNavigator.profile.aggressiveLooting * 0.35)
            : config.crateScanRange) *
            this.modeStrategy.profile.crateRangeMultiplier *
            (this.modeStrategy.profile.potatoMode ? 1.85 : 1) *
            (urgentWeaponSearch ? 1.35 : 1);
        const near: CrateChoice[] = [];
        const mid: CrateChoice[] = [];
        const far: CrateChoice[] = [];

        // Per-candidate hit limits let bots smash a one-hit deposit box while an
        // enemy is moderately close, without committing to a 10-hit tree/rock in
        // the same situation. Sixteen hits is the absolute rule from the supplied
        // integrated AI specification.
        const contextualHitLimit = (dist: number): number => {
            let limit = 16;
            if (phase === "final") limit = Math.min(limit, 4);
            else if (phase === "late") limit = Math.min(limit, 8);
            if (this.local.health < 45) limit = Math.min(limit, 5);
            if (enemyDistance < 12) limit = Math.min(limit, 2);
            else if (enemyDistance < 24) limit = Math.min(limit, 5);
            if (dist > 42) limit = Math.min(limit, 10);
            if (urgentWeaponSearch && enemyDistance >= 12) limit = Math.max(limit, 12);
            return limit;
        };

        // Stage one performs only definition, damage and value math. Navigation
        // checks are applied later to a small shortlist instead of every visible
        // obstacle, which materially reduces search cost in towns and 50v50.
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            if (!this.isLootCrate(object)) continue;
            if ((this.ignoredCratesUntil.get(object.__id) ?? 0) > timestamp) continue;
            const cratePos = object.data.pos as Vec2;
            const dist = distance(myPos, cratePos);
            if (dist > mapCrateRange) continue;

            const remainingHealth = clamp(Number(object.data.healthT ?? 1), 0.01, 1);
            const plan = resourceBreakPlan(
                meleeType,
                String(object.data.type ?? ""),
                remainingHealth,
                Number(object.data.scale ?? 1),
            );
            if (!plan?.feasible) continue;

            const hitLimit = contextualHitLimit(dist);
            const exceptionalValue = plan.expectedLootValue + plan.priorityBias >= 95;
            if (plan.estimatedHits > hitLimit && !exceptionalValue) continue;
            if (plan.estimatedHits > Math.min(INTEGRATED_MAX_RESOURCE_HITS, hitLimit + (exceptionalValue ? 3 : 0))) continue;

            const mapBonus = config.mapAi
                ? this.mapNavigator.crateScoreModifier(
                      String(object.data.type ?? ""),
                      remainingHealth,
                      this.role,
                  )
                : 0;
            const factionBonus = this.factionModeActive()
                ? factionCoordinator.crateScoreModifier(
                      this.factionDoctrine,
                      String(object.data.type ?? ""),
                  )
                : 0;
            const modeBonus = this.modeStrategy.crateScoreModifier(String(object.data.type ?? ""));
            const potatoSwapBonus =
                this.modeStrategy.profile.potatoMode &&
                plan.swapWeaponOnDestroy &&
                this.potatoSwapGunSlot() >= 0
                    ? 620
                    : this.modeStrategy.profile.potatoMode && plan.swapWeaponOnDestroy
                      ? -120
                      : 0;
            const efficiency = plan.expectedLootValue / Math.max(1, plan.estimatedHits);
            const searchBand: CrateChoice["searchBand"] =
                dist <= 12 ? "near" : dist <= 34 ? "mid" : "far";
            const bandBonus = searchBand === "near" ? 20 : searchBand === "mid" ? 6 : -10;
            const distanceRate = searchBand === "near" ? 1.05 : searchBand === "mid" ? 1.55 : 2.15;
            const inOpeningSweep = openingResourceSweepContains(
                this.openingResourceSweep,
                cratePos,
                phase,
                timestamp,
            );
            const score =
                72 +
                plan.expectedLootValue * 1.45 +
                plan.priorityBias +
                efficiency * 4.2 +
                (1 - remainingHealth) * 24 -
                plan.estimatedHits * 5.6 -
                plan.estimatedSeconds * 2.2 -
                dist * distanceRate +
                bandBonus +
                mapBonus +
                factionBonus +
                modeBonus +
                potatoSwapBonus +
                (urgentWeaponSearch ? 190 : 0) +
                openingResourceSweepScoreBonus(
                    this.openingResourceSweep,
                    cratePos,
                    phase,
                    timestamp,
                );

            const choice: CrateChoice = {
                object,
                distance: dist,
                score,
                estimatedHits: plan.estimatedHits,
                expectedValue: plan.expectedLootValue,
                searchBand,
                inOpeningSweep,
            };
            if (searchBand === "near") near.push(choice);
            else if (searchBand === "mid") mid.push(choice);
            else far.push(choice);
        }

        const sortScore = (a: CrateChoice, b: CrateChoice): number => b.score - a.score;
        near.sort(sortScore);
        mid.sort(sortScore);
        far.sort(sortScore);
        const allCandidates = [...near, ...mid, ...far];
        const sweepCandidates = allCandidates.filter((candidate) => candidate.inOpeningSweep);
        const shortlist = sweepActive
            ? sweepCandidates.sort(sortScore).slice(0, 20)
            : [
                  ...near.slice(0, 10),
                  ...mid.slice(0, 8),
                  ...far.slice(0, 4),
              ].sort(sortScore);

        let best: CrateChoice | null = null;
        for (const candidate of shortlist) {
            const cratePos = candidate.object.data.pos as Vec2;
            if (
                candidate.distance > 4.5 &&
                !this.canNavigateResourcePath(
                    myPos,
                    cratePos,
                    candidate.object.__id,
                    candidate.object.__id,
                )
            ) {
                continue;
            }
            if (
                this.squad.reserveCrate(
                    candidate.object.__id,
                    this.id,
                    candidate.score,
                    timestamp,
                )
            ) {
                best = candidate;
                break;
            }
        }

        if (sweepActive && !best) {
            // chooseLoot() already found no useful loose items in this area. No
            // reachable/reservable container remains either, so the resource point
            // is considered cleared and normal global search may resume immediately.
            if (this.currentCrateId) this.squad.releaseCrate(this.currentCrateId, this.id);
            this.currentCrateId = 0;
            this.crateLockUntil = 0;
            this.clearOpeningResourceSweep();
            return null;
        }

        if (this.currentCrateId && this.currentCrateId !== best?.object.__id) {
            this.squad.releaseCrate(this.currentCrateId, this.id);
        }
        this.currentCrateId = best?.object.__id ?? 0;
        if (best) {
            const cratePos = best.object.data.pos as Vec2;
            const source = this.mapNavigator.classifyLootSource(
                String(best.object.data.type ?? ""),
                cratePos,
            );
            this.commitOpeningResourceSweep(
                source.pos ?? cratePos,
                source.highValue,
                timestamp,
            );
        }
        const retainedSweep = best ? this.hasActiveOpeningResourceSweep(timestamp) : false;
        this.crateLockUntil = best
            ? timestamp +
              clamp(
                  1400 + best.estimatedHits * 430 + best.distance * 72 +
                      (retainedSweep ? 1200 : 0),
                  1700,
                  urgentWeaponSearch ? 10000 : retainedSweep ? 9200 : 7800,
              )
            : 0;
        return best;
    }

    private isLootCrate(object: GameObject): boolean {
        if (object.__type !== ObjectType.Obstacle) return false;
        const data = object.data;
        if (
            !data.pos ||
            !data.type ||
            data.dead ||
            Number(data.layer ?? 0) !== this.myLayer()
        ) {
            return false;
        }
        const profile = lootBreakableProfile(String(data.type), Number(data.scale ?? 1));
        return Boolean(profile && !profile.dangerous);
    }

    private breakCrate(myPos: Vec2, choice: CrateChoice, timestamp: number): void {
        const cratePos = choice.object.data.pos as Vec2;
        const crateType = String(choice.object.data.type ?? "resource");
        const direction = normalize(sub(cratePos, myPos));
        this.output.aimDir = direction;
        this.output.mouseLen = clamp(choice.distance * 8, 8, net.Constants.MouseMaxDist);
        const meleeSlot = GameConfig.WeaponSlot.Melee;
        const meleeType = this.local.weapons[meleeSlot]?.type || "fists";
        const currentHealthT = clamp(Number(choice.object.data.healthT ?? 1), 0, 1);
        const resourceProfile = lootBreakableProfile(
            crateType,
            Number(choice.object.data.scale ?? 1),
        );

        if (
            this.modeStrategy.profile.potatoMode &&
            resourceProfile?.swapWeaponOnDestroy
        ) {
            const gunSlot = this.potatoSwapGunSlot();
            if (gunSlot >= 0) {
                const weapon = this.local.weapons[gunSlot];
                const gunType = String(weapon?.type ?? "");
                const range = Math.max(7, Math.min(gunRange(gunType) - 2, 42));
                const clearShot = this.hasLineOfSight(
                    myPos,
                    cratePos,
                    0,
                    choice.object.__id,
                );
                if (choice.distance > range || !clearShot) {
                    this.moveDirection(
                        this.steerToward(
                            myPos,
                            cratePos,
                            timestamp,
                            choice.object.__id,
                            choice.object.__id,
                        ),
                    );
                    return;
                }
                this.output.movement = EMPTY_MOVEMENT();
                if (this.local.curWeapIdx !== gunSlot) {
                    this.equipSlot(gunSlot);
                    return;
                }
                if (Number(weapon?.ammo ?? 0) <= 0) {
                    if (this.reserveAmmoForWeapon(gunType) > 0) {
                        this.addInput(GameConfig.Input.Reload);
                    }
                    return;
                }
                this.rememberLootSource(cratePos, crateType, timestamp);
                this.output.shootStart = true;
                const gunDef = gameDef(gunType);
                this.output.shootHold = gunDef?.fireMode === "auto" || gunDef?.autoAttack === true;
                if (this.crateLastSwingAt === 0) this.crateLastSwingAt = timestamp;
                return;
            }
        }
        const plan = resourceBreakPlan(
            meleeType,
            crateType,
            Math.max(0.01, currentHealthT),
            Number(choice.object.data.scale ?? 1),
        );

        if (!plan?.feasible) {
            this.ignoredCratesUntil.set(choice.object.__id, timestamp + 6000);
            this.squad.releaseCrate(choice.object.__id, this.id);
            if (this.currentCrateId === choice.object.__id) this.currentCrateId = 0;
            return;
        }

        if (this.crateProgressId !== choice.object.__id) {
            this.crateProgressId = choice.object.__id;
            this.crateLastHealthT = currentHealthT;
            this.crateNoProgressSwings = 0;
            this.crateLastSwingAt = 0;
        } else if (currentHealthT < this.crateLastHealthT - 0.002) {
            this.crateLastHealthT = currentHealthT;
            this.crateNoProgressSwings = 0;
        } else if (
            this.crateLastSwingAt > 0 &&
            timestamp - this.crateLastSwingAt >= 650
        ) {
            this.crateNoProgressSwings += 1;
            this.crateLastSwingAt = 0;
        }

        if (this.crateNoProgressSwings >= 3) {
            // The obstacle may be visually present but unreachable, protected by a
            // hidden collider, or immune to the current melee. Stop feeding inputs
            // forever and allow the search layer to choose a different resource.
            this.ignoredCratesUntil.set(choice.object.__id, timestamp + 8500);
            this.squad.releaseCrate(choice.object.__id, this.id);
            if (this.currentCrateId === choice.object.__id) this.currentCrateId = 0;
            this.crateProgressId = 0;
            return;
        }

        const attackDistance = meleeBreakDistance(
            meleeType,
            crateType,
            Number(choice.object.data.scale ?? 1),
        );
        const clearAttackPath = this.hasClearResourcePath(
            myPos,
            cratePos,
            choice.object.__id,
        );

        if (choice.distance > attackDistance || !clearAttackPath) {
            // Target the resource itself as the ignored collider, while retaining
            // every wall/furniture collider between the bot and the stand point.
            this.moveDirection(
                this.steerToward(
                    myPos,
                    cratePos,
                    timestamp,
                    choice.object.__id,
                    choice.object.__id,
                ),
            );
            return;
        }

        this.output.movement = EMPTY_MOVEMENT();
        if (this.local.curWeapIdx !== meleeSlot) {
            this.equipSlot(meleeSlot);
            return;
        }

        this.rememberLootSource(cratePos, crateType, timestamp);
        this.output.shootStart = true;
        this.output.shootHold = Boolean(gameDef(meleeType)?.autoAttack);
        if (this.crateLastSwingAt === 0) this.crateLastSwingAt = timestamp;

        if (currentHealthT <= 0.01 || choice.object.data.dead) {
            this.ignoredCratesUntil.set(choice.object.__id, timestamp + 5000);
            this.squad.releaseCrate(choice.object.__id, this.id);
            this.currentCrateId = 0;
            this.crateProgressId = 0;
            this.crateLastSwingAt = 0;
        }
    }

    private airstrikeThreat(
        pos: Vec2,
        timestamp: number,
    ): { pos: Vec2; rad: number; expiresAt: number } | null {
        let nearest: { pos: Vec2; rad: number; expiresAt: number } | null = null;
        let nearestEdge = Infinity;
        for (const zone of this.airstrikeZones) {
            if (zone.expiresAt <= timestamp) continue;
            const edge = distance(pos, zone.pos) - zone.rad;
            if (edge <= 8 && edge < nearestEdge) {
                nearest = zone;
                nearestEdge = edge;
            }
        }
        return nearest;
    }

    private evadeAirstrike(
        myPos: Vec2,
        zone: { pos: Vec2; rad: number; expiresAt: number },
        enemy: TargetChoice | null,
        timestamp: number,
    ): void {
        let away = normalize(sub(myPos, zone.pos));
        if (lengthSq(away) < 0.01) away = fromAngle(randomAngle());
        const safeTarget = add(zone.pos, mul(away, zone.rad + 13));
        let direction = config.mapAi
            ? this.mapNavigator.adjustStrategicDirection(
                  myPos,
                  safeTarget,
                  this.currentMapPhase(),
                  this.role,
                  timestamp,
              )
            : normalize(sub(safeTarget, myPos));
        const circle = this.currentGasCircle();
        if (circle && this.isOutsideGas(safeTarget)) {
            direction = normalize(add(mul(direction, 1.2), mul(normalize(sub(circle.center, myPos)), 0.8)));
        }
        if (enemy) this.output.aimDir = normalize(sub(enemy.object.data.pos as Vec2, myPos));
        else this.output.aimDir = away;
        this.output.shootStart = false;
        this.output.shootHold = false;
        this.moveDirection(direction);
    }

    private normalizePerk(value: string): string {
        const key = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
        if (key === "flak" || key === "flakjacket") return "flak_jacket";
        if (key === "explosiverounds") return "explosive_rounds";
        if (key === "castironskin" || key === "ironskin") return "cast_ironskin";
        if (key === "combatmedic") return "combat_medic";
        return key;
    }

    private extractPerks(data: AnyObjectData): Set<string> {
        const result = new Set<string>();
        const addValue = (value: unknown): void => {
            if (typeof value === "string") {
                for (const part of value.split(/[,|]/g)) {
                    const normalized = this.normalizePerk(part);
                    if (normalized) result.add(normalized);
                }
            } else if (Array.isArray(value)) {
                for (const entry of value) addValue(entry);
            } else if (value && typeof value === "object") {
                for (const [key, enabled] of Object.entries(value as Record<string, unknown>)) {
                    if (enabled) addValue(key);
                }
            }
        };
        addValue(data.perks);
        addValue(data.perkIds);
        addValue(data.activePerks);
        addValue(data.rolePerks);
        addValue(data.perk);
        return result;
    }

    private knownPerksForObject(object: GameObject, timestamp: number): Set<string> {
        const direct = this.extractPerks(object.data);
        if (direct.size > 0) {
            this.perkMemory.set(object.__id, { perks: new Set(direct), updatedAt: timestamp });
            return direct;
        }
        const cached = this.perkMemory.get(object.__id);
        if (cached && timestamp - cached.updatedAt <= 8000) return new Set(cached.perks);
        if (this.factionModeActive() && this.factionTeamId > 0) {
            const shared = this.isTeammate(object.__id)
                ? factionCoordinator.getPlayerPerks(this.factionTeamId, object.__id, timestamp)
                : factionCoordinator.getEnemyPerks(this.factionTeamId, object.__id, timestamp);
            if (shared.length > 0) return new Set(shared.map((perk) => this.normalizePerk(perk)));
        }
        return new Set();
    }

    private selfPerks(timestamp: number): Set<string> {
        const me = this.getSelf();
        const result = me ? this.knownPerksForObject(me, timestamp) : new Set<string>();
        for (const key of Object.keys(this.local.inventory ?? {})) {
            if (/flak|windwalk|explosive.*round|ironskin|combat.*medic/i.test(key)) {
                result.add(this.normalizePerk(key));
            }
        }
        return result;
    }

    private hasPerk(perks: ReadonlySet<string>, perk: string): boolean {
        return perks.has(this.normalizePerk(perk));
    }

    private selfHasPerk(perk: string, timestamp: number): boolean {
        return this.hasPerk(this.selfPerks(timestamp), perk);
    }

    private currentTargetHasPerk(perk: string, timestamp: number): boolean {
        const target = this.currentEnemyId ? this.objectPool.getObjById(this.currentEnemyId) : undefined;
        return target ? this.hasPerk(this.knownPerksForObject(target, timestamp), perk) : false;
    }

    private perkAdaptation(target: GameObject, timestamp: number): PerkAdaptation {
        const myPerks = this.selfPerks(timestamp);
        const enemyPerks = this.knownPerksForObject(target, timestamp);
        return {
            myPerks,
            enemyPerks,
            enemyHasFlak: this.hasPerk(enemyPerks, "flak_jacket"),
            enemyHasExplosiveRounds: this.hasPerk(enemyPerks, "explosive_rounds"),
            myHasWindwalk: this.hasPerk(myPerks, "windwalk"),
            myHasFlak: this.hasPerk(myPerks, "flak_jacket"),
            myHasExplosiveRounds: this.hasPerk(myPerks, "explosive_rounds"),
        };
    }

    private avoidExplosiveCover(myPos: Vec2, baseDirection: Vec2): Vec2 {
        let avoidance = v2.create(0, 0);
        for (const object of this.spatialGrid.queryRadius(myPos, 14)) {
            if (object.__type !== ObjectType.Obstacle || !this.isExplosiveObstacle(object)) continue;
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos) continue;
            const dist = distance(myPos, pos);
            if (dist <= 0.1) continue;
            avoidance = add(avoidance, mul(normalize(sub(myPos, pos)), clamp((14 - dist) / 14, 0, 1)));
        }
        return lengthSq(avoidance) > 0.001
            ? normalize(add(mul(baseDirection, 1.05), mul(normalize(avoidance), 0.9)))
            : baseDirection;
    }

    private handlePostReviveRetreat(
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): boolean {
        if (this.lastRescueTargetId) {
            const target = this.objectPool.getObjById(this.lastRescueTargetId);
            if (target && !target.data.dead && !target.data.downed) {
                this.postReviveRetreatUntil = Math.max(this.postReviveRetreatUntil, timestamp + 1600);
                this.lastRescueTargetPos = (target.data.pos as Vec2 | undefined) ?? this.lastRescueTargetPos;
                this.lastRescueTargetId = 0;
            } else if (!target || target.data.dead) {
                this.lastRescueTargetId = 0;
            }
        }
        if (timestamp >= this.postReviveRetreatUntil || !this.lastRescueTargetPos) return false;
        const circle = this.currentGasCircle();
        const enemyPos = enemy ? (enemy.object.data.pos as Vec2) : null;
        let safeTarget = config.mapAi
            ? this.mapNavigator.medicineCoverTarget(myPos, enemyPos, this.role)
            : null;
        if (!safeTarget) {
            const away = enemyPos
                ? normalize(sub(myPos, enemyPos))
                : normalize(sub(myPos, this.lastRescueTargetPos), this.output.aimDir);
            safeTarget = add(myPos, mul(away, 9));
        }
        if (circle && distance(safeTarget, circle.center) > circle.radius - 5) {
            safeTarget = add(circle.center, mul(normalize(sub(safeTarget, circle.center)), Math.max(0, circle.radius - 7)));
        }
        this.output.aimDir = enemyPos ? normalize(sub(enemyPos, myPos)) : normalize(sub(safeTarget, myPos));
        const direction = config.mapAi
            ? this.mapNavigator.adjustStrategicDirection(myPos, safeTarget, this.currentMapPhase(), this.role, timestamp)
            : normalize(sub(safeTarget, myPos));
        this.moveDirection(direction);
        return true;
    }

    private refreshDuelMode(timestamp: number): void {
        if (timestamp < this.duelNextDetectionAt) return;
        this.duelNextDetectionAt = timestamp + (this.duelModeActive ? 1800 : 450);

        let sandbagCount = 0;
        let arenaBreakableCount = 0;
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            const type = String(object.data.type ?? "");
            if (object.data.dead) continue;
            if (isDuelSandbagType(type)) sandbagCount += 1;
            if (duelBreakableMaterial(type)) arenaBreakableCount += 1;
        }
        const detected = detectDuelMode({
            setting: config.duelMode,
            mapName: this.mapName || this.mapNavigator.snapshot.mapName,
            mapWidth: this.mapWidth,
            mapHeight: this.mapHeight,
            aliveCount: this.estimatedAliveCount(),
            sandbagCount,
            arenaBreakableCount,
            groundLootCount: this.objectPool.values(ObjectType.Loot).length,
            factionMode: this.factionModeActive(),
        });

        if (detected !== this.duelModeActive) {
            this.duelModeActive = detected;
            this.duelInitialized = false;
            this.duelCoverTarget = null;
            this.duelCoverUntil = 0;
            this.resetDuelRoundSearch();
            this.currentLootId = 0;
            this.currentCrateId = 0;
        }
        if (!this.duelModeActive || this.duelInitialized) return;

        this.duelInitialized = true;
        this.duelInitialBoost = this.getAdrenalineLevel();
        const selfPos = this.getSelf()?.data.pos as Vec2 | undefined;
        if (selfPos) {
            this.duelOpponentSpawn = inferDuelOpponentSpawn(selfPos, this.mapWidth, this.mapHeight);
            this.duelFlankSign = selfPos.y <= this.mapHeight * 0.5 ? 1 : -1;
        }
        this.openingResourceTargetChosen = true;
        this.currentLootId = 0;
        this.currentCrateId = 0;
        if (config.duelAdrenalinePolicy === "prohibited" && this.getAdrenalineLevel() > 0.5) {
            // A client cannot authoritatively remove boost. The room should start
            // players at zero; the bot merely refuses all boost consumables.
            console.warn(
                `[bot ${this.id}] duel prohibits adrenaline but server reported boost=${this.getAdrenalineLevel().toFixed(0)}; ` +
                    `set the custom room starting boost to 0 for a strict no-adrenaline duel`,
            );
        }
        if (config.duelDebug || config.debug) {
            console.log(
                `[bot ${this.id}] duel AI enabled map=${this.mapName} sandbags=${sandbagCount} ` +
                    `breakables=${arenaBreakableCount} boostPolicy=${config.duelAdrenalinePolicy} ` +
                    `startingBoost=${this.duelInitialBoost?.toFixed(0) ?? "unknown"}`,
            );
        }
    }

    private resetDuelRoundSearch(): void {
        this.duelCoverTarget = null;
        this.duelCoverUntil = 0;
        this.duelLastKnownEnemyPos = null;
        this.duelLastSeenAt = 0;
        this.duelFlankTarget = null;
        this.duelFlankUntil = 0;
        this.duelFlankObstacleId = 0;
        const selfPos = this.getSelf()?.data.pos as Vec2 | undefined;
        this.duelOpponentSpawn = selfPos
            ? inferDuelOpponentSpawn(selfPos, this.mapWidth, this.mapHeight)
            : null;
    }

    private duelSearchPoint(myPos: Vec2, timestamp: number): Vec2 {
        if (this.duelLastKnownEnemyPos && timestamp - this.duelLastSeenAt <= 5200) {
            return this.duelLastKnownEnemyPos;
        }
        if (!this.duelOpponentSpawn) {
            this.duelOpponentSpawn = inferDuelOpponentSpawn(myPos, this.mapWidth, this.mapHeight);
        }
        return this.duelOpponentSpawn;
    }

    private findBlockingDuelSandbag(from: Vec2, to: Vec2): GameObject | null {
        const midpoint = mul(add(from, to), 0.5);
        const radius = distance(from, to) * 0.55 + 6;
        let best: GameObject | null = null;
        let bestDistance = Infinity;
        for (const object of this.spatialGrid.queryRadius(midpoint, radius)) {
            if (object.__type !== ObjectType.Obstacle || object.data.dead) continue;
            if (!isDuelSandbagType(String(object.data.type ?? ""))) continue;
            if (Number(object.data.layer ?? 0) !== this.myLayer()) continue;
            const pos = object.data.pos as Vec2 | undefined;
            if (!pos) continue;
            const objectRadius = Math.max(0.9, this.obstacleRadius(object));
            if (segmentPointDistance(from, to, pos) > objectRadius + 1.05) continue;
            const dist = distance(from, pos);
            if (dist < bestDistance) {
                best = object;
                bestDistance = dist;
            }
        }
        return best;
    }

    private duelPursuitTarget(myPos: Vec2, searchPoint: Vec2, timestamp: number): Vec2 {
        if (
            this.duelFlankTarget &&
            timestamp < this.duelFlankUntil &&
            distance(myPos, this.duelFlankTarget) > 1.7
        ) {
            return this.duelFlankTarget;
        }
        const sandbag = this.findBlockingDuelSandbag(myPos, searchPoint);
        if (!sandbag) {
            this.duelFlankTarget = null;
            this.duelFlankObstacleId = 0;
            return searchPoint;
        }
        const sandbagPos = sandbag.data.pos as Vec2;
        if (sandbag.__id !== this.duelFlankObstacleId || timestamp >= this.duelFlankUntil) {
            const preferredSign = this.duelFlankSign;
            const first = duelFlankPoint({
                myPos,
                targetPos: searchPoint,
                obstaclePos: sandbagPos,
                obstacleRadius: this.obstacleRadius(sandbag),
                mapWidth: this.mapWidth,
                mapHeight: this.mapHeight,
                flankSign: preferredSign,
            });
            const second = duelFlankPoint({
                myPos,
                targetPos: searchPoint,
                obstaclePos: sandbagPos,
                obstacleRadius: this.obstacleRadius(sandbag),
                mapWidth: this.mapWidth,
                mapHeight: this.mapHeight,
                flankSign: -preferredSign,
            });
            const firstValid = this.pointInsideCurrentGas(first, 0.8) && !this.isPointOutsideMap(first);
            const secondValid = this.pointInsideCurrentGas(second, 0.8) && !this.isPointOutsideMap(second);
            if (!firstValid && secondValid) this.duelFlankSign *= -1;
            else if (firstValid && secondValid && distance(myPos, second) + 2 < distance(myPos, first)) {
                this.duelFlankSign *= -1;
            }
            this.duelFlankTarget = this.duelFlankSign === preferredSign ? first : second;
            this.duelFlankObstacleId = sandbag.__id;
            this.duelFlankUntil = timestamp + 1650;
        }
        return this.duelFlankTarget ?? searchPoint;
    }

    private pointInsideCurrentGas(point: Vec2, margin = 2): boolean {
        const circle = this.currentGasCircle();
        return !circle || distance(point, circle.center) <= Math.max(0, circle.radius - margin);
    }

    private findBestDuelSandbagCover(
        myPos: Vec2,
        enemyPos: Vec2,
        timestamp: number,
    ): Vec2 | null {
        const phase = this.currentMapPhase();
        let best: Vec2 | null = null;
        let bestScore = -Infinity;
        for (const object of this.spatialGrid.queryRadius(myPos, 90)) {
            if (object.__type !== ObjectType.Obstacle) continue;
            const pos = object.data.pos as Vec2 | undefined;
            const type = String(object.data.type ?? "");
            if (!pos || object.data.dead || !isDuelSandbagType(type)) continue;
            if (Number(object.data.layer ?? 0) !== this.myLayer()) continue;
            const radius = Math.max(0.9, this.obstacleRadius(object));
            const coverPos = sandbagCoverPoint(pos, enemyPos, radius);
            if (this.isPointOutsideMap(coverPos)) continue;
            const lineBlocked = segmentPointDistance(myPos, enemyPos, pos) <= radius + 0.9;
            const score = scoreSandbagCover({
                myPos,
                enemyPos,
                coverPos,
                sandbagPos: pos,
                insideGas: this.pointInsideCurrentGas(coverPos, phase === "final" ? 1.2 : 2.5),
                lineBlocked,
                underFire: timestamp - this.lastDamagedAt < 900 || this.hasRecentBallisticPressure(timestamp),
                adrenalinePolicy: config.duelAdrenalinePolicy,
                phase,
            });
            if (score > bestScore) {
                bestScore = score;
                best = coverPos;
            }
        }
        return bestScore > 20 ? best : null;
    }

    private tryDuelThrowable(
        myPos: Vec2,
        enemy: TargetChoice,
        timestamp: number,
    ): boolean {
        if (!config.duelAllowThrowables || timestamp - this.lastThrowableAt < 5200) return false;
        if (this.pendingSpecialAction) return this.continueSpecialAction(myPos, timestamp);
        if (this.isOutsideGas(myPos) || this.airstrikeThreat(myPos, timestamp) !== null) return false;

        const enemyPos = enemy.object.data.pos as Vec2;
        const enemyDistance = distance(myPos, enemyPos);
        const throwableSlot = GameConfig.WeaponSlot.Throwable;
        const equippedThrowable = String(this.local.weapons[throwableSlot]?.type ?? "");
        const hasSmoke = Number(this.local.inventory.smoke ?? 0) > 0 || equippedThrowable === "smoke";
        const hasFrag = Number(this.local.inventory.frag ?? 0) > 0 || equippedThrowable === "frag";
        const hasMirv = Number(this.local.inventory.mirv ?? 0) > 0 || equippedThrowable === "mirv";

        // Defensive smoke is valid in 1v1 when the bot is critically exposed.
        if (
            hasSmoke &&
            this.local.health < 43 &&
            enemyDistance >= 9 &&
            enemyDistance <= 30 &&
            (timestamp - this.lastDamagedAt < 950 || this.hasRecentBallisticPressure(timestamp))
        ) {
            const smokePoint = add(myPos, mul(normalize(sub(enemyPos, myPos)), Math.min(5.5, enemyDistance * 0.35)));
            this.queueSpecialAction("throw", "smoke", smokePoint, timestamp);
            return this.continueSpecialAction(myPos, timestamp);
        }

        if (enemyDistance < 11 || enemyDistance > 34 || timestamp - this.lastDamagedAt < 320) return false;
        let coverNearEnemy = false;
        for (const object of this.spatialGrid.queryRadius(enemyPos, 5.5)) {
            if (object.__type !== ObjectType.Obstacle || object.data.dead) continue;
            const type = String(object.data.type ?? "");
            if (isDuelSandbagType(type) || duelBreakableMaterial(type)) {
                coverNearEnemy = true;
                break;
            }
        }
        if (!coverNearEnemy && enemyDistance < 18) return false;

        const grenade = hasMirv && enemyDistance >= 19 ? "mirv" : hasFrag ? "frag" : "";
        if (!grenade) return false;
        this.queueSpecialAction("throw", grenade, enemyPos, timestamp);
        return this.continueSpecialAction(myPos, timestamp);
    }

    private chooseDuelCoverShot(myPos: Vec2, timestamp: number): TacticalObjectShot | null {
        const viewport = this.maxScopeViewport(myPos);
        let best: TacticalObjectShot | null = null;
        for (const player of this.spatialGrid.queryRadius(myPos, viewport.radius + 12)) {
            if (player.__type !== ObjectType.Player) continue;
            if (player.__id === this.activePlayerId || this.isTeammate(player.__id)) continue;
            const memory = this.playerMemory.get(player.__id);
            const enemyPos = memory?.pos;
            if (
                !enemyPos ||
                timestamp - memory.seenAt > 3400 ||
                player.data.dead ||
                Number(player.data.layer ?? 0) !== this.myLayer()
            ) continue;
            if (!pointInsideViewport(myPos, enemyPos, viewport, -0.25)) continue;
            if (this.hasLineOfSight(myPos, enemyPos, player.__id)) continue;

            const midpoint = mul(add(myPos, enemyPos), 0.5);
            const searchRadius = distance(myPos, enemyPos) * 0.55 + 8;
            for (const obstacle of this.spatialGrid.queryRadius(midpoint, searchRadius)) {
                if (obstacle.__type !== ObjectType.Obstacle) continue;
                const obstaclePos = obstacle.data.pos as Vec2 | undefined;
                const material = duelBreakableMaterial(String(obstacle.data.type ?? ""));
                if (!obstaclePos || !material || obstacle.data.dead) continue;
                if (Number(obstacle.data.layer ?? 0) !== this.myLayer()) continue;
                const healthT = clamp(Number(obstacle.data.healthT ?? 1), 0, 1);
                if (healthT <= 0.08) continue;
                const radius = Math.max(0.8, this.obstacleRadius(obstacle));
                const blocks = segmentPointDistance(myPos, enemyPos, obstaclePos) <= radius + 0.6;
                if (!blocks || !this.hasLineOfSight(myPos, obstaclePos, 0, obstacle.__id)) continue;
                const dist = distance(myPos, obstaclePos);
                const score = scoreDuelBreakable({
                    healthT,
                    distanceFromBot: dist,
                    distanceFromEnemy: distance(enemyPos, obstaclePos),
                    blocksEnemy: blocks,
                    material,
                    phase: this.currentMapPhase(),
                });
                const choice: TacticalObjectShot = {
                    object: obstacle,
                    aimPos: obstaclePos,
                    distance: dist,
                    score,
                    kind: "cover",
                    enemyId: player.__id,
                    enemyPos,
                    safeRadius: 0,
                };
                if (!best || choice.score > best.score) best = choice;
            }
        }
        return best;
    }

    private handleDuelPositioning(
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): void {
        const phase = this.currentMapPhase();
        const visibleEnemyPos = enemy ? (enemy.object.data.pos as Vec2) : null;
        const searchPoint = visibleEnemyPos ?? this.duelSearchPoint(myPos, timestamp);

        // When the opponent is hidden behind a sandbag, commit to one flank for
        // long enough to clear the obstacle. Do not alternate generic strafing
        // every think tick; that was the source of the visible twitching.
        if (!visibleEnemyPos) {
            const pursuitTarget = this.duelPursuitTarget(myPos, searchPoint, timestamp);
            const direct = duelSearchDirection(
                myPos,
                pursuitTarget,
                timestamp - this.lastDamagedAt < 850 || this.hasRecentBallisticPressure(timestamp),
                this.duelFlankSign,
            );
            this.output.aimDir = normalize(sub(searchPoint, myPos));
            this.moveDirection(direct);
            if (distance(myPos, searchPoint) < 5.5 && timestamp - this.duelLastSeenAt > 1800) {
                // Sweep the central lane after checking the known spawn/last
                // contact. The sign stays stable until the next obstruction.
                this.duelOpponentSpawn = v2.create(
                    this.mapWidth * 0.5,
                    this.mapHeight * (this.duelFlankSign > 0 ? 0.32 : 0.68),
                );
            }
            return;
        }

        if (phase === "late" || phase === "final" || timestamp - this.lastDamagedAt < 900) {
            if (!this.duelCoverTarget || timestamp >= this.duelCoverUntil || distance(myPos, this.duelCoverTarget) < 2) {
                this.duelCoverTarget = this.findBestDuelSandbagCover(myPos, visibleEnemyPos, timestamp);
                this.duelCoverUntil = timestamp + 1250;
            }
            if (this.duelCoverTarget) {
                const base = config.mapAi
                    ? this.mapNavigator.adjustStrategicDirection(
                          myPos,
                          this.duelCoverTarget,
                          phase,
                          this.role,
                          timestamp,
                      )
                    : normalize(sub(this.duelCoverTarget, myPos));
                const movement = duelMovementDirection({
                    myPos,
                    targetPos: this.duelCoverTarget,
                    baseDirection: base,
                    phase,
                    distanceToTarget: distance(myPos, this.duelCoverTarget),
                    underFire: timestamp - this.lastDamagedAt < 900 || this.hasRecentBallisticPressure(timestamp),
                    inCombat: true,
                    boostLevel: this.getAdrenalineLevel(),
                    adrenalinePolicy: config.duelAdrenalinePolicy,
                    strafeSign: this.strafeSign,
                });
                this.output.aimDir = normalize(sub(visibleEnemyPos, myPos));
                this.moveDirection(movement);
                return;
            }
        }

        const circle = this.currentGasCircle();
        if (circle) {
            const ringTarget = config.mapAi
                ? this.mapNavigator.ringControlTarget(
                      myPos,
                      circle.center,
                      circle.radius,
                      phase,
                      this.role,
                      visibleEnemyPos,
                      null,
                  )
                : circle.center;
            const base = config.mapAi
                ? this.mapNavigator.adjustStrategicDirection(myPos, ringTarget, phase, this.role, timestamp)
                : normalize(sub(ringTarget, myPos));
            this.output.aimDir = normalize(sub(visibleEnemyPos, myPos));
            this.moveDirection(base);
            return;
        }

        this.output.aimDir = normalize(sub(visibleEnemyPos, myPos));
        this.moveDirection(normalize(sub(visibleEnemyPos, myPos)));
    }

    private currentGasCircle(): { center: Vec2; radius: number } | null {
        if (!this.gasData) return null;
        // During the waiting stage the server keeps the current circle at
        // posOld/radOld. Only the moving stage interpolates toward posNew/radNew.
        const t = this.gasData.mode === GasMode.Moving ? clamp(this.gasT, 0, 1) : 0;
        return {
            center: lerp(this.gasData.posOld, this.gasData.posNew, t),
            radius: this.gasData.radOld + (this.gasData.radNew - this.gasData.radOld) * t,
        };
    }

    private futureGasCircle(): GasEscapeCircle | null {
        if (!this.gasData || this.gasData.mode === GasMode.Inactive) return null;
        return {
            center: v2.copy(this.gasData.posNew),
            radius: Math.max(0, Number(this.gasData.radNew ?? 0)),
        };
    }

    private shouldPreemptivelyEscapeGas(myPos: Vec2, timestamp: number): boolean {
        if (!this.gasData || this.gasData.mode === GasMode.Inactive) return false;
        const future = this.futureGasCircle();
        if (!future || future.radius <= 2) return false;
        const phase = this.currentMapPhase();
        if (isInsideGasCircle(myPos, future, phase, 2)) return false;

        const remainingSeconds = Math.max(0, (1 - clamp(this.gasT, 0, 1)) * Math.max(0, this.gasData.duration));
        const margin = phase === "final" ? 8 : phase === "late" ? 10 : 13;
        const distanceToSafety = Math.max(
            0,
            distance(myPos, future.center) - Math.max(2, future.radius - margin),
        );
        const travelSeconds = distanceToSafety / Math.max(3.6, GameConfig.player.moveSpeed);
        const recentlyStuck = this.stuckSince > 0 && timestamp - this.stuckSince > 650;

        if (this.gasData.mode === GasMode.Moving) {
            return (
                this.gasT >= 0.18 ||
                remainingSeconds <= travelSeconds + (recentlyStuck ? 6 : 3.5)
            );
        }
        return (
            this.gasT >= 0.68 ||
            remainingSeconds <= travelSeconds + (recentlyStuck ? 8 : 5)
        );
    }

    private resetGasEscapeRoute(): void {
        this.gasEscapeWaypoint = null;
        this.gasEscapeWaypointUntil = 0;
        this.gasEscapeProgressAt = 0;
        this.gasEscapeLastDistance = Number.POSITIVE_INFINITY;
    }

    private selectGasEscapeWaypoint(
        myPos: Vec2,
        current: GasEscapeCircle,
        urgent: boolean,
        timestamp: number,
    ): Vec2 {
        const phase = this.currentMapPhase();
        const future = this.futureGasCircle();
        const requireFutureSafety = !urgent && Boolean(future);
        const currentWaypoint = this.gasEscapeWaypoint;
        if (currentWaypoint && timestamp < this.gasEscapeWaypointUntil) {
            const waypointDistance = distance(myPos, currentWaypoint);
            const waypointSafe =
                isInsideGasCircle(currentWaypoint, current, phase) &&
                (!requireFutureSafety || !future || isInsideGasCircle(currentWaypoint, future, phase, 2));
            if (waypointSafe) {
                if (waypointDistance < this.gasEscapeLastDistance - 0.55) {
                    this.gasEscapeLastDistance = waypointDistance;
                    this.gasEscapeProgressAt = timestamp;
                } else if (this.gasEscapeProgressAt <= 0) {
                    this.gasEscapeProgressAt = timestamp;
                    this.gasEscapeLastDistance = waypointDistance;
                }
                if (timestamp - this.gasEscapeProgressAt <= 1250) return currentWaypoint;
            }
            this.gasEscapeCandidateSeed += 1;
            this.resetGasEscapeRoute();
        }

        const target = selectGasEscapeTarget({
            myPos,
            current,
            future,
            phase,
            urgent,
            mapWidth: this.mapWidth,
            mapHeight: this.mapHeight,
            candidateSeed: this.gasEscapeCandidateSeed,
            pathPenalty: (candidate) => {
                if (this.hasClearResourcePath(myPos, candidate)) return 0;
                if (this.canNavigateResourcePath(myPos, candidate, 0, 0x6a5 + this.gasEscapeCandidateSeed)) {
                    return 0.42;
                }
                return 1.35;
            },
        });
        this.gasEscapeWaypoint = target;
        this.gasEscapeWaypointUntil = timestamp + (urgent ? 1450 : 2100);
        this.gasEscapeProgressAt = timestamp;
        this.gasEscapeLastDistance = distance(myPos, target);
        return target;
    }

    private updateGasExposure(outsideGas: boolean, timestamp: number): void {
        if (outsideGas) {
            if (this.gasExposureStartedAt <= 0) this.gasExposureStartedAt = timestamp;
        } else {
            this.gasExposureStartedAt = 0;
        }
    }

    private estimatedGasDamagePerSecond(phase: MapPhase, timestamp: number): number {
        // AI risk estimate only; the server remains authoritative for damage.
        // Final gas is modelled at 12 DPS (24 damage per 2-second tick).
        const base = phase === "final" ? 12 : phase === "late" ? 5.5 : phase === "mid" ? 2.4 : 1.1;
        const exposureSeconds = this.gasExposureStartedAt > 0
            ? Math.max(0, timestamp - this.gasExposureStartedAt) / 1000
            : 0;
        const prolongedExposure = this.factionModeActive()
            ? 1 + clamp((exposureSeconds - 3) / 14, 0, 0.65)
            : 1;
        return base * prolongedExposure;
    }

    private gasEscapeTarget(myPos: Vec2, center: Vec2, radius: number): Vec2 {
        const radial = normalize(sub(myPos, center), { x: 1, y: 0 });
        const margin = this.currentMapPhase() === "final" ? 8 : 12;
        return add(center, mul(radial, Math.max(0, radius - margin)));
    }

    private currentMapPhase(): MapPhase {
        const circle = this.currentGasCircle();
        if (!circle) return "early";
        if (config.mapAi) return this.mapNavigator.phase(circle.radius);
        const maximum = Math.max(this.mapWidth, this.mapHeight) * 0.54;
        const ratio = circle.radius / Math.max(1, maximum);
        if (ratio > 0.65) return "early";
        if (ratio > 0.35) return "mid";
        if (ratio > 0.12) return "late";
        return "final";
    }

    private estimatedAliveCount(): number {
        let count = 0;
        for (const player of this.objectPool.values(ObjectType.Player)) {
            if (!player.data.dead) count += 1;
        }
        return Math.max(1, count);
    }

    private situationAggressionMultiplier(phase: MapPhase, aliveCount: number): number {
        let base = 1;
        if (this.currentSpecialRole === "last_man") base = phase === "final" ? 1.42 : 1.28;
        else if (phase === "final") base = aliveCount <= 8 ? 1.35 : 1.1;
        else if (phase === "late" && aliveCount <= 18) base = 1.12;
        return base * this.modeStrategy.aggressionMultiplier(phase, aliveCount);
    }

    private situationalRetreatHealth(phase: MapPhase, aliveCount: number): number {
        let base = this.profile.retreatHealth;
        if (this.currentSpecialRole === "last_man") base = 24;
        else if (phase === "final") base = aliveCount <= 8 ? 28 : 34;
        else if (phase === "late") base = Math.min(this.profile.retreatHealth, 38);
        return this.modeStrategy.retreatHealth(base, phase);
    }

    private shouldControlLateRing(myPos: Vec2, phase: MapPhase, enemyDistance: number): boolean {
        const circle = this.currentGasCircle();
        if (!circle || (phase !== "late" && phase !== "final")) return false;
        if (enemyDistance < 30 || this.local.health < this.situationalRetreatHealth(phase, this.estimatedAliveCount())) return false;
        const edgeDistance = circle.radius - distance(myPos, circle.center);
        const desired = (phase === "final" ? 10 : 16) * this.modeStrategy.profile.gasEdgePreference;
        return edgeDistance > desired + 7 || edgeDistance < Math.max(3, desired - 6);
    }

    private controlLateGamePosition(
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): void {
        const circle = this.currentGasCircle();
        if (!circle) return;
        const phase = this.currentMapPhase();
        const enemyPos = enemy ? (enemy.object.data.pos as Vec2) : null;
        if (!this.finalPositionTarget || timestamp >= this.finalPositionUntil || this.isOutsideGas(this.finalPositionTarget)) {
            this.finalPositionTarget =
                (config.mapAi
                    ? this.mapNavigator.lateGamePositionTarget(
                          myPos,
                          circle.center,
                          circle.radius,
                          this.role,
                          enemyPos,
                      )
                    : null) ??
                (config.mapAi
                    ? this.mapNavigator.ringControlTarget(
                          myPos,
                          circle.center,
                          circle.radius,
                          phase,
                          this.role,
                          enemyPos,
                          this.currentFactionOrder?.formationAnchor ?? null,
                      )
                    : circle.center);
            this.finalPositionUntil = timestamp + 1800;
        }
        const target = this.finalPositionTarget;
        let direction = config.mapAi
            ? this.mapNavigator.adjustStrategicDirection(myPos, target, phase, this.role, timestamp)
            : normalize(sub(target, myPos));
        if (this.recentBallisticThreat && this.recentBallisticThreat.confidence > 0.5) {
            const avoid = normalize(sub(myPos, this.recentBallisticThreat.estimatedShooterPos as Vec2));
            direction = normalize(add(mul(direction, 1.1), mul(avoid, 0.6)));
        }
        this.output.aimDir = enemyPos ? normalize(sub(enemyPos, myPos)) : normalize(sub(circle.center, myPos));
        if (distance(myPos, target) > 2.6) {
            this.moveDirection(
                this.applyAdrenalineMovement(
                    myPos,
                    direction,
                    target,
                    "position",
                    timestamp,
                    enemy !== null,
                ),
            );
        } else this.output.movement = EMPTY_MOVEMENT();
    }

    private isOutsideGas(pos: Vec2): boolean {
        const circle = this.currentGasCircle();
        if (!circle) return false;
        const earlyRotationMargin = config.mapAi
            ? 2.5 + this.mapNavigator.profile.rotateEarly * 4.5
            : 2.5;
        return distance(pos, circle.center) > Math.max(2, circle.radius - earlyRotationMargin);
    }

    private runToGas(myPos: Vec2, enemy: TargetChoice | null): void {
        const circle = this.currentGasCircle();
        if (!circle) return;
        const phase = this.currentMapPhase();
        const timestamp = now();
        const gasDps = this.estimatedGasDamagePerSecond(phase, timestamp);
        const edgeDistance = Math.max(0, distance(myPos, circle.center) - Math.max(0, circle.radius - 5));
        const estimatedTravelSeconds = edgeDistance / Math.max(4, GameConfig.player.moveSpeed);
        const estimatedSurvivalSeconds = this.local.health / Math.max(0.1, gasDps);
        const currentlyOutside = this.isOutsideGas(myPos);
        const urgentEscape =
            currentlyOutside &&
            (estimatedSurvivalSeconds <= estimatedTravelSeconds + 3.2 ||
                phase === "final" ||
                this.gasExposureStartedAt > 0 && timestamp - this.gasExposureStartedAt > 2400);
        const gasTarget = this.selectGasEscapeWaypoint(myPos, circle, urgentEscape, timestamp);
        let direction = config.mapAi
            ? this.mapNavigator.adjustStrategicDirection(
                  myPos,
                  gasTarget,
                  phase,
                  this.role,
                  timestamp,
              )
            : normalize(sub(gasTarget, myPos));
        if (this.recentBallisticThreat && this.recentBallisticThreat.confidence > 0.5) {
            const threatAvoid = normalize(sub(myPos, this.recentBallisticThreat.estimatedShooterPos as Vec2));
            direction = normalize(add(direction, mul(threatAvoid, 0.6)));
        }
        if (enemy && enemy.distance < 22) {
            const enemyPos = enemy.object.data.pos as Vec2;
            const away = normalize(sub(myPos, enemyPos));
            direction = normalize(add(mul(direction, 1.5), mul(away, 0.65)));
            this.output.aimDir = normalize(sub(enemyPos, myPos));
        } else {
            this.output.aimDir = normalize(sub(gasTarget, myPos));
        }
        if (currentlyOutside && urgentEscape && this.local.curWeapIdx !== GameConfig.WeaponSlot.Melee) {
            this.equipSlot(GameConfig.WeaponSlot.Melee);
        }
        const committedDirection = this.applyAdrenalineMovement(
            myPos,
            direction,
            gasTarget,
            "gas",
            timestamp,
            enemy !== null,
        );
        this.moveDirection(
            this.steerStrategicDirection(
                myPos,
                committedDirection,
                gasTarget,
                timestamp,
                0x6a5,
            ),
        );
    }

    private searchForFactionWeapon(
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): void {
        if (
            timestamp >= this.exploreTargetUntil ||
            distance(myPos, this.exploreTarget) < 5 ||
            this.isPointOutsideMap(this.exploreTarget)
        ) {
            this.chooseExploreTarget(false, 2.25);
        }

        let direction = config.mapAi
            ? this.mapNavigator.adjustStrategicDirection(
                  myPos,
                  this.exploreTarget,
                  this.currentMapPhase(),
                  this.role,
                  timestamp,
              )
            : normalize(sub(this.exploreTarget, myPos));
        if (enemy && enemy.distance < 22) {
            const enemyPos = enemy.object.data.pos as Vec2;
            const away = normalize(sub(myPos, enemyPos));
            const dangerWeight = clamp((22 - enemy.distance) / 14, 0.35, 1.15);
            direction = normalize(add(mul(direction, 1.35), mul(away, dangerWeight)));
            this.output.aimDir = normalize(sub(enemyPos, myPos));
        } else {
            this.output.aimDir = normalize(sub(this.exploreTarget, myPos));
        }

        if (this.local.curWeapIdx !== GameConfig.WeaponSlot.Melee) {
            this.equipSlot(GameConfig.WeaponSlot.Melee);
        }
        const committedDirection = this.applyAdrenalineMovement(
            myPos,
            direction,
            this.exploreTarget,
            "explore",
            timestamp,
            enemy !== null,
        );
        this.moveDirection(
            this.steerStrategicDirection(
                myPos,
                committedDirection,
                this.exploreTarget,
                timestamp,
                0x50f,
            ),
        );
    }

    private explore(myPos: Vec2, timestamp: number): void {
        if (
            timestamp >= this.exploreTargetUntil ||
            distance(myPos, this.exploreTarget) < 5 ||
            this.isPointOutsideMap(this.exploreTarget)
        ) {
            this.chooseExploreTarget(false);
        }
        const direct = normalize(sub(this.exploreTarget, myPos));
        const direction = config.mapAi
            ? this.mapNavigator.adjustStrategicDirection(
                  myPos,
                  this.exploreTarget,
                  this.currentMapPhase(),
                  this.role,
                  timestamp,
              )
            : direct;
        this.output.aimDir = direct;
        const committedDirection = this.applyAdrenalineMovement(
            myPos,
            direction,
            this.exploreTarget,
            "explore",
            timestamp,
            this.adrenalineObjectiveContested(myPos),
        );
        this.moveDirection(
            this.steerStrategicDirection(
                myPos,
                committedDirection,
                this.exploreTarget,
                timestamp,
                Math.round(this.exploreTarget.x + this.exploreTarget.y),
            ),
        );
    }

    private chooseExploreTarget(forceCenter: boolean, resourcePriority = 0): void {
        const circle = this.currentGasCircle();
        if (forceCenter) {
            this.exploreTarget = v2.create(this.mapWidth / 2, this.mapHeight / 2);
        } else if (config.mapAi) {
            this.exploreTarget = this.mapNavigator.chooseExploreTarget(
                (this.getSelf()?.data.pos as Vec2 | undefined) ??
                    v2.create(this.mapWidth / 2, this.mapHeight / 2),
                this.role,
                this.currentMapPhase(),
                circle?.center ?? null,
                circle?.radius ?? null,
                now(),
                this.squadSlot,
                resourcePriority,
            );
        } else {
            const margin = 18;
            if (circle) {
                const radius = Math.max(12, circle.radius * 0.72);
                const angle = randomAngle();
                const rad = Math.sqrt(Math.random()) * radius;
                this.exploreTarget = v2.create(
                    clamp(circle.center.x + Math.cos(angle) * rad, margin, this.mapWidth - margin),
                    clamp(circle.center.y + Math.sin(angle) * rad, margin, this.mapHeight - margin),
                );
            } else {
                this.exploreTarget = v2.create(
                    util.random(margin, Math.max(margin, this.mapWidth - margin)),
                    util.random(margin, Math.max(margin, this.mapHeight - margin)),
                );
            }
        }
        this.exploreTargetUntil =
            now() +
            (resourcePriority > 0
                ? util.randomInt(7000, 12000)
                : util.randomInt(4500, 11000));
        if (config.mapDebug) {
            console.log(
                `[bot ${this.id}] map target=${this.mapNavigator.nearestTacticalLabel(this.exploreTarget)} ` +
                    `x=${this.exploreTarget.x.toFixed(1)} y=${this.exploreTarget.y.toFixed(1)} phase=${this.currentMapPhase()}`,
            );
        }
    }

    private isPointOutsideMap(point: Vec2): boolean {
        return point.x < 0 || point.y < 0 || point.x > this.mapWidth || point.y > this.mapHeight;
    }

    private steerStrategicDirection(
        myPos: Vec2,
        strategicDirection: Vec2,
        finalTarget: Vec2,
        timestamp: number,
        targetSeed = 0,
    ): Vec2 {
        const direction = normalize(strategicDirection);
        const lookahead = Math.min(14, Math.max(4, distance(myPos, finalTarget)));
        const localTarget = add(myPos, mul(direction, lookahead));
        return this.steerToward(myPos, localTarget, timestamp, 0, targetSeed);
    }

    private navigationBlockers(
        from: Vec2,
        to: Vec2,
        ignoredObstacleId = 0,
    ): NavigationBlocker[] {
        const midpoint = mul(add(from, to), 0.5);
        const searchRadius = distance(from, to) * 0.55 + 10;
        const blockers: NavigationBlocker[] = [];
        for (const object of this.spatialGrid.queryRadius(midpoint, searchRadius)) {
            if (object.__type !== ObjectType.Obstacle || object.__id === ignoredObstacleId) continue;
            const data = object.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || data.dead || Number(data.layer ?? 0) !== this.myLayer()) continue;
            if (data.isDoor && data.door?.open) continue;
            const type = String(data.type ?? "");
            if (/bush|grass|smoke|window|water|decal/i.test(type)) continue;
            blockers.push({
                id: object.__id,
                pos,
                radius: this.obstacleRadius(object),
                openableDoor: Boolean(
                    data.isDoor && data.door?.canUse && !data.door?.locked,
                ),
            });
        }
        return blockers;
    }

    private containerRouteForLoot(from: Vec2, target: Vec2): ContainerRoute | null {
        let best: ContainerRoute | null = null;
        let bestDistance = Infinity;
        for (const building of this.objectPool.values(ObjectType.Building)) {
            const data = building.data;
            const center = data.pos as Vec2 | undefined;
            const type = String(data.type ?? "");
            if (
                !center ||
                Number(data.layer ?? 0) !== this.myLayer() ||
                !/^container_(?:0[1-6]|01x)$/i.test(type)
            ) {
                continue;
            }
            const geometry = shippingContainerRoute(
                type,
                center,
                Number(data.ori ?? data.orientation ?? 0),
                from,
                target,
            );
            if (!geometry) continue;
            const centerDistance = distance(target, center);
            if (centerDistance < bestDistance) {
                bestDistance = centerDistance;
                best = {
                    building,
                    ...geometry,
                };
            }
        }
        return best;
    }

    private isBreakableContainerEntryBlocker(object: GameObject): boolean {
        if (object.__type !== ObjectType.Obstacle || object.data.dead) return false;
        const type = String(object.data.type ?? "");
        const def = MapObjectDefs[type] as AnyDef | undefined;
        if (
            !def ||
            def.type !== "obstacle" ||
            def.destructible !== true ||
            def.door ||
            def.button ||
            def.explosion ||
            def.armorPlated ||
            def.stonePlated
        ) {
            return false;
        }
        return isSafeContainerEntryBlocker(type, def);
    }

    private canNavigateLootPath(
        from: Vec2,
        target: Vec2,
        targetId: number,
        timestamp: number,
    ): boolean {
        const route = this.containerRouteForLoot(from, target);
        if (!route || route.botInside) {
            return this.canNavigateResourcePath(from, target, 0, targetId);
        }
        const waypoint = distance(from, route.entranceOutside) > 2
            ? route.entranceOutside
            : route.entranceInside;
        const blocker = this.firstBlockingObstacle(from, waypoint);
        if (blocker) {
            if ((this.ignoredCratesUntil.get(blocker.__id) ?? 0) > timestamp) return false;
            if (this.isBreakableContainerEntryBlocker(blocker)) return true;
        }
        return this.canNavigateResourcePath(from, waypoint, 0, targetId);
    }

    private breakContainerEntryBlocker(
        myPos: Vec2,
        blocker: GameObject,
        timestamp: number,
    ): boolean {
        if (!this.isBreakableContainerEntryBlocker(blocker)) return false;
        const pos = blocker.data.pos as Vec2 | undefined;
        if (!pos) return false;
        const healthT = clamp(Number(blocker.data.healthT ?? 1), 0, 1);
        if (this.currentContainerBlockerId !== blocker.__id) {
            this.currentContainerBlockerId = blocker.__id;
            this.containerBlockerLockUntil = timestamp + 5500;
            this.containerBlockerLastHealthT = healthT;
            this.containerBlockerNoProgressSwings = 0;
            this.containerBlockerLastSwingAt = 0;
        } else if (healthT < this.containerBlockerLastHealthT - 0.002) {
            this.containerBlockerLastHealthT = healthT;
            this.containerBlockerNoProgressSwings = 0;
        } else if (
            this.containerBlockerLastSwingAt > 0 &&
            timestamp - this.containerBlockerLastSwingAt >= 650
        ) {
            this.containerBlockerNoProgressSwings += 1;
            this.containerBlockerLastSwingAt = 0;
        }
        if (this.containerBlockerNoProgressSwings >= 3 || timestamp > this.containerBlockerLockUntil) {
            this.ignoredCratesUntil.set(blocker.__id, timestamp + 7000);
            this.currentContainerBlockerId = 0;
            return false;
        }

        const meleeSlot = GameConfig.WeaponSlot.Melee;
        const meleeType = String(this.local.weapons[meleeSlot]?.type || "fists");
        const meleeDef = gameDef(meleeType);
        const attackRadius = Math.max(1.1, Number(meleeDef?.attack?.rad ?? 1.5));
        const offset = meleeDef?.attack?.offset as Vec2 | undefined;
        const offsetLength = offset ? Math.hypot(Number(offset.x ?? 0), Number(offset.y ?? 0)) : 0;
        const attackDistance = clamp(
            this.obstacleRadius(blocker) + GameConfig.player.radius + attackRadius + offsetLength * 0.35 - 0.2,
            2.1,
            6.5,
        );
        const dist = distance(myPos, pos);
        this.output.aimDir = normalize(sub(pos, myPos), this.output.aimDir);
        this.output.mouseLen = clamp(dist * 8, 8, net.Constants.MouseMaxDist);
        if (dist > attackDistance || !this.hasClearResourcePath(myPos, pos, blocker.__id)) {
            this.moveDirection(this.steerToward(myPos, pos, timestamp, blocker.__id, blocker.__id, true));
            return true;
        }
        this.output.movement = EMPTY_MOVEMENT();
        if (this.local.curWeapIdx !== meleeSlot) {
            this.equipSlot(meleeSlot);
            return true;
        }
        this.output.shootStart = true;
        this.output.shootHold = Boolean(meleeDef?.autoAttack);
        if (!this.containerBlockerLastSwingAt) this.containerBlockerLastSwingAt = timestamp;
        return true;
    }

    private routeToContainerLoot(
        myPos: Vec2,
        targetPos: Vec2,
        lootId: number,
        timestamp: number,
    ): boolean {
        const route = this.containerRouteForLoot(myPos, targetPos);
        if (!route) return false;

        if (route.botInside) {
            const blocker = this.firstBlockingObstacle(myPos, targetPos);
            if (blocker && this.isBreakableContainerEntryBlocker(blocker)) {
                if (this.breakContainerEntryBlocker(myPos, blocker, timestamp)) return true;
                this.ignoredLootUntil.set(lootId, timestamp + 3500);
                return true;
            }
            return false;
        }

        const outsideDistance = distance(myPos, route.entranceOutside);
        const waypoint = outsideDistance > 1.9
            ? route.entranceOutside
            : route.entranceInside;
        const blocker = this.firstBlockingObstacle(myPos, waypoint);
        if (blocker) {
            if (this.isBreakableContainerEntryBlocker(blocker)) {
                if (this.breakContainerEntryBlocker(myPos, blocker, timestamp)) return true;
            }
            this.ignoredLootUntil.set(lootId, timestamp + 4000);
            this.squad.releaseLoot(lootId, this.id);
            if (this.currentLootId === lootId) this.currentLootId = 0;
            return true;
        }
        this.output.aimDir = normalize(sub(targetPos, myPos), this.output.aimDir);
        this.moveDirection(this.steerToward(myPos, waypoint, timestamp, 0, route.building.__id, true));
        return true;
    }

    private canNavigateResourcePath(
        from: Vec2,
        to: Vec2,
        ignoredObstacleId = 0,
        targetSeed = 0,
    ): boolean {
        if (this.hasClearResourcePath(from, to, ignoredObstacleId)) return true;
        const plan = planLocalSteering(
            from,
            to,
            this.navigationBlockers(from, to, ignoredObstacleId),
            {
                clearance: GameConfig.player.radius + 0.18,
                preferredSide: (this.id + targetSeed) % 2 === 0 ? 1 : -1,
                bounds: {
                    minX: 1,
                    minY: 1,
                    maxX: Math.max(1, this.mapWidth - 1),
                    maxY: Math.max(1, this.mapHeight - 1),
                },
            },
        );
        if (!plan.blocked || plan.approachDoor) return true;
        return this.hasClearResourcePath(
            from,
            v2.create(plan.waypoint.x, plan.waypoint.y),
            plan.blockerId,
        );
    }

    private steerToward(
        from: Vec2,
        to: Vec2,
        timestamp: number,
        ignoredObstacleId = 0,
        targetSeed = 0,
        bypassIndoorRouting = false,
    ): Vec2 {
        if (!bypassIndoorRouting) {
            const routedDoor = this.routeIndoorTargetThroughDoor(from, to, timestamp);
            if (routedDoor) {
                to = routedDoor.data.pos as Vec2;
                ignoredObstacleId = routedDoor.__id;
                targetSeed = routedDoor.__id;
            }
        }
        const preliminary = planLocalSteering(
            from,
            to,
            this.navigationBlockers(from, to, ignoredObstacleId),
            {
                clearance: GameConfig.player.radius + 0.18,
                preferredSide: (this.id + targetSeed) % 2 === 0 ? 1 : -1,
                bounds: {
                    minX: 1,
                    minY: 1,
                    maxX: Math.max(1, this.mapWidth - 1),
                    maxY: Math.max(1, this.mapHeight - 1),
                },
            },
        );

        if (preliminary.blockerId !== this.lastNavigationBlockerId) {
            this.lastNavigationBlockerId = preliminary.blockerId;
            this.navigationBlockerSince = preliminary.blockerId ? timestamp : 0;
        }
        const blockedTooLong =
            preliminary.blockerId > 0 &&
            this.navigationBlockerSince > 0 &&
            timestamp - this.navigationBlockerSince > 1250;
        const preferredSide: -1 | 1 =
            (this.id + targetSeed + (blockedTooLong ? 1 : 0)) % 2 === 0 ? 1 : -1;
        const plan = blockedTooLong
            ? planLocalSteering(
                  from,
                  to,
                  this.navigationBlockers(from, to, ignoredObstacleId),
                  {
                      clearance: GameConfig.player.radius + 0.18,
                      preferredSide,
                      bounds: {
                          minX: 1,
                          minY: 1,
                          maxX: Math.max(1, this.mapWidth - 1),
                          maxY: Math.max(1, this.mapHeight - 1),
                      },
                  },
              )
            : preliminary;

        if (plan.approachDoor) {
            const door = this.objectPool.getObjById(plan.blockerId);
            const doorPos = door?.data.pos as Vec2 | undefined;
            if (
                doorPos &&
                distance(from, doorPos) <= GameConfig.player.maxInteractionRad + 0.85
            ) {
                this.requestDoorInteraction(door, timestamp);
            }
        }
        return v2.create(plan.direction.x, plan.direction.y);
    }

    private hasClearResourcePath(
        from: Vec2,
        to: Vec2,
        ignoredObstacleId = 0,
    ): boolean {
        const maxCheckDistance = distance(from, to);
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            if (object.__id === ignoredObstacleId) continue;
            const data = object.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || data.dead || Number(data.layer ?? 0) !== this.myLayer()) continue;
            if (data.isDoor && data.door?.open) continue;
            const type = String(data.type ?? "");
            if (/bush|grass|smoke|window/i.test(type)) continue;
            if (distance(from, pos) > maxCheckDistance + 8) continue;
            // Add most of the player radius: a visually clear center line can
            // still be physically impassable for the player collider.
            const radius = this.obstacleRadius(object) + 0.72;
            if (segmentPointDistance(from, to, pos) < radius) return false;
        }
        return true;
    }

    private hasLineOfSight(
        from: Vec2,
        to: Vec2,
        ignoredPlayerId = 0,
        ignoredObstacleId = 0,
    ): boolean {
        const maxCheckDistance = distance(from, to);
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            if (object.__id === ignoredObstacleId) continue;
            const data = object.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || data.dead || Number(data.layer ?? 0) !== this.myLayer()) continue;
            if (data.isDoor && data.door?.open) continue;
            const type = String(data.type ?? "");
            if (/bush|grass|smoke|window/i.test(type)) continue;
            if (distance(from, pos) > maxCheckDistance + 7) continue;
            const radius = this.obstacleRadius(object);
            if (segmentPointDistance(from, to, pos) < radius) return false;
        }
        for (const smoke of this.objectPool.values(ObjectType.Smoke)) {
            const data = smoke.data;
            const pos = data.pos as Vec2 | undefined;
            if (!pos || Number(data.layer ?? 0) !== this.myLayer()) continue;
            const radius = Math.max(0.5, Number(data.rad ?? 0));
            if (segmentPointDistance(from, to, pos) < radius) return false;
        }
        for (const object of this.objectPool.values(ObjectType.Player)) {
            if (
                object.__id === this.activePlayerId ||
                object.__id === ignoredPlayerId ||
                object.data.dead ||
                !object.data.pos
            ) {
                continue;
            }
            if (segmentPointDistance(from, to, object.data.pos as Vec2) < 0.75) return false;
        }
        return true;
    }

    private obstacleRadius(object: GameObject): number {
        const scale = Number(object.data.scale ?? 1);
        const type = String(object.data.type ?? "");
        const resource = lootBreakableProfile(type, scale);
        if (resource) return Math.max(0.55, resource.contactRadius);
        if (/wall/i.test(type)) return 2.1 * scale;
        if (/tree|rock|stone/i.test(type)) return 1.8 * scale;
        if (/crate|box|chest|case|locker|deposit|vending|toilet|planter/i.test(type)) {
            return 1.15 * scale;
        }
        return 1.1 * scale;
    }

    private movementDirectionFromOutput(): Vec2 | null {
        const movement = this.output.movement;
        const x = Number(movement.right) - Number(movement.left);
        const y = Number(movement.up) - Number(movement.down);
        if (Math.abs(x) + Math.abs(y) <= 0) return null;
        return normalize(v2.create(x, y));
    }

    private requestDoorInteraction(door: GameObject | undefined, timestamp: number): boolean {
        if (!door || door.__type !== ObjectType.Obstacle) return false;
        const data = door.data;
        if (
            !data.isDoor ||
            !data.door ||
            data.dead ||
            data.door.open ||
            !data.door.canUse ||
            data.door.locked ||
            Number(data.layer ?? 0) !== this.myLayer()
        ) {
            return false;
        }
        if ((this.doorInteractCooldownUntil.get(door.__id) ?? 0) > timestamp) {
            return false;
        }
        // A single Interact input is enough. Repeating it before the authoritative
        // door update arrives can immediately close the same door and produces the
        // rapid open/close shaking seen around narrow rooms.
        this.addInput(GameConfig.Input.Interact);
        this.doorInteractCooldownUntil.set(door.__id, timestamp + 1600);
        this.lastDoorInteractId = door.__id;
        this.lastDoorInteractAt = timestamp;
        return true;
    }

    private nearestUsableDoor(myPos: Vec2, maxDistance: number): GameObject | null {
        let best: GameObject | null = null;
        let bestDistance = maxDistance;
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            const data = object.data;
            const pos = data.pos as Vec2 | undefined;
            if (
                !pos ||
                !data.isDoor ||
                !data.door ||
                data.dead ||
                !data.door.canUse ||
                data.door.locked ||
                Number(data.layer ?? 0) !== this.myLayer()
            ) {
                continue;
            }
            const dist = distance(myPos, pos);
            if (dist < bestDistance) {
                best = object;
                bestDistance = dist;
            }
        }
        return best;
    }

    private bestIndoorProbeDirection(myPos: Vec2, finalTarget: Vec2): Vec2 {
        const targetDir = normalize(sub(finalTarget, myPos), this.lastCommandDirection);
        const roof = this.currentRoofZoneAt(myPos);
        const awayFromCenter = roof
            ? normalize(sub(myPos, roof.center), targetDir)
            : targetDir;
        const desiredDirection = normalize(
            add(mul(targetDir, 0.55), mul(awayFromCenter, 0.85)),
            targetDir,
        );
        const localTarget = add(myPos, mul(desiredDirection, 10));
        const plan = planStuckRecovery(
            myPos,
            this.navigationBlockers(myPos, localTarget),
            {
                desiredDirection,
                previousDirection:
                    length(this.lastRecoveryDirection) > 0.1
                        ? this.lastRecoveryDirection
                        : undefined,
                attempt: Math.max(1, this.stuckRecoveryLevel),
                clearance: GameConfig.player.radius + 0.28,
                maxProbeDistance: 9.5,
                bounds: {
                    minX: 1,
                    minY: 1,
                    maxX: Math.max(1, this.mapWidth - 1),
                    maxY: Math.max(1, this.mapHeight - 1),
                },
            },
        );
        return v2.create(plan.direction.x, plan.direction.y);
    }

    private bestUsableDoorToward(
        myPos: Vec2,
        target: Vec2,
        maxDistance: number,
        timestamp: number,
    ): GameObject | null {
        let best: GameObject | null = null;
        let bestScore = Infinity;
        const targetDir = normalize(sub(target, myPos), this.output.aimDir);
        const currentRoof = this.currentRoofZoneAt(myPos);
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            const data = object.data;
            const pos = data.pos as Vec2 | undefined;
            if (
                !pos ||
                !data.isDoor ||
                !data.door ||
                data.dead ||
                !data.door.canUse ||
                data.door.locked ||
                Number(data.layer ?? 0) !== this.myLayer() ||
                (this.ignoredDoorsUntil.get(object.__id) ?? 0) > timestamp
            ) {
                continue;
            }
            const dist = distance(myPos, pos);
            if (dist > maxDistance) continue;
            // When inside a building, ignore doors belonging to a nearby building.
            // Large towns often expose several doors in the same viewport.
            if (
                currentRoof &&
                distance(pos, currentRoof.center) > currentRoof.radius + 5
            ) {
                continue;
            }
            const toDoor = normalize(sub(pos, myPos), targetDir);
            const alignment = dot(toDoor, targetDir);
            // Distance to the final target is deliberately down-weighted. A nearby
            // interior door is often required before an exterior door can be reached.
            const score = dist * 1.35 + distance(pos, target) * 0.28 - alignment * 4.5;
            if (score < bestScore) {
                bestScore = score;
                best = object;
            }
        }
        return best;
    }

    private beginRoomEscape(
        door: GameObject,
        myPos: Vec2,
        finalTarget: Vec2,
        timestamp: number,
    ): void {
        const doorPos = door.data.pos as Vec2;
        const approach = normalize(sub(doorPos, myPos), this.output.aimDir);
        const towardFinal = normalize(sub(finalTarget, doorPos), approach);
        // Map door orientation is not reliable for every custom building. Base the
        // crossing direction on the actual approach vector and only bend it toward
        // the final target when both directions agree.
        const crossing = dot(approach, towardFinal) > 0.25
            ? normalize(add(mul(approach, 0.78), mul(towardFinal, 0.22)), approach)
            : approach;
        this.roomEscapeDoorId = door.__id;
        this.roomEscapeUntil = timestamp + 9000;
        this.roomEscapeDirection = crossing;
        this.roomEscapeLastDistance = distance(myPos, doorPos);
        this.roomEscapeLastProgressAt = timestamp;
    }

    private routeIndoorTargetThroughDoor(
        myPos: Vec2,
        target: Vec2,
        timestamp: number,
    ): GameObject | null {
        if (!this.isIndoorsNow(myPos) || this.roomEscapeDoorId) return null;
        const roof = this.currentRoofZoneAt(myPos);
        const targetInSameRoof = Boolean(
            roof && pointInsideConcealment(target, roof, -Math.min(0.2, roof.radius * 0.04)),
        );
        const directBlocked = !this.hasClearResourcePath(myPos, target);
        if (targetInSameRoof && !directBlocked) return null;

        const door = this.bestUsableDoorToward(myPos, target, 34, timestamp);
        if (!door) return null;
        this.beginRoomEscape(door, myPos, target, timestamp);
        return door;
    }

    private autoOpenDoor(myPos: Vec2, timestamp: number): void {
        const movementDirection = this.movementDirectionFromOutput();
        if (!movementDirection) return;

        let bestDoor: GameObject | null = null;
        let bestScore = Number.POSITIVE_INFINITY;
        for (const object of this.objectPool.values(ObjectType.Obstacle)) {
            const data = object.data;
            const doorPos = data.pos as Vec2 | undefined;
            if (
                !doorPos ||
                !data.isDoor ||
                !data.door ||
                data.dead ||
                data.door.open ||
                !data.door.canUse ||
                data.door.locked ||
                Number(data.layer ?? 0) !== this.myLayer()
            ) {
                continue;
            }
            const offset = sub(doorPos, myPos);
            const dist = length(offset);
            if (dist > GameConfig.player.maxInteractionRad + 0.8 || dist <= 0.05) continue;
            const alignment = dot(movementDirection, normalize(offset));
            // Ignore doors beside or behind the current route. The old scan opened
            // every nearby door, including doors the bot had just passed.
            if (alignment < 0.22) continue;
            const score = dist - alignment * 1.8;
            if (score < bestScore) {
                bestScore = score;
                bestDoor = object;
            }
        }
        if (bestDoor) this.requestDoorInteraction(bestDoor, timestamp);
    }

    private quickSwitchTo(slot: number, timestamp: number): void {
        if (slot === this.local.curWeapIdx) return;
        if (timestamp - this.lastQuickSwitchAt < 90) return;
        this.lastQuickSwitchAt = timestamp;
        this.equipSlot(slot);
    }

    private equipSlot(slot: number): void {
        if (slot === this.local.curWeapIdx) return;
        const input = inputForSlot(slot);
        if (input !== null) this.addInput(input);
    }

    private addInput(input: Input): void {
        if (!this.output.inputs.includes(input) && this.output.inputs.length < 7) {
            this.output.inputs.push(input);
        }
    }

    private moveDirection(direction: Vec2): void {
        const timestamp = now();
        const emergencyMovement =
            this.state === "gas" ||
            this.state === "airstrike" ||
            this.state === "retreat" ||
            this.state === "counterfire" ||
            timestamp < this.unstuckUntil;
        if (this.movementCommitState !== this.state) {
            this.movementCommitState = this.state;
            this.movementCommitUntil = 0;
        }
        const holdMs =
            this.state === "combat"
                ? 260
                : this.state === "loot" || this.state === "break-crate"
                  ? 460
                  : this.state === "explore"
                    ? 520
                    : this.state === "regroup" || this.state === "cover"
                      ? 420
                      : 300;
        const stable = stabilizeMovementDirection(
            direction,
            this.movementCommitDirection,
            {
                timestamp,
                lockUntil: this.movementCommitUntil,
                holdMs,
                allowImmediate: emergencyMovement,
            },
        );
        this.movementCommitDirection = v2.create(stable.direction.x, stable.direction.y);
        this.movementCommitUntil = stable.lockUntil;
        this.output.movement = movementInputFromDirection(stable.direction);
    }

    private isMoving(): boolean {
        const movement = this.output.movement;
        return movement.up || movement.down || movement.left || movement.right;
    }

    private abandonResourceCommitmentsForEscape(): void {
        if (this.currentLootId) this.squad.releaseLoot(this.currentLootId, this.id);
        if (this.currentCrateId) this.squad.releaseCrate(this.currentCrateId, this.id);
        this.currentLootId = 0;
        this.lootLockUntil = 0;
        this.currentCrateId = 0;
        this.crateLockUntil = 0;
        this.decisionBrain.reset();
    }

    private currentRecoveryTarget(pos: Vec2): Vec2 {
        const loot = this.currentLootId
            ? this.objectPool.getObjById(this.currentLootId)?.data.pos as Vec2 | undefined
            : undefined;
        if (loot) return loot;
        const crate = this.currentCrateId
            ? this.objectPool.getObjById(this.currentCrateId)?.data.pos as Vec2 | undefined
            : undefined;
        if (crate) return crate;
        const tactical = this.currentTacticalObjectId
            ? this.objectPool.getObjById(this.currentTacticalObjectId)?.data.pos as Vec2 | undefined
            : undefined;
        if (tactical) return tactical;
        if (this.flareStagingPoint) return this.flareStagingPoint;
        if (this.finalPositionTarget) return this.finalPositionTarget;
        if (this.roomEscapeDoorId) {
            const doorPos = this.objectPool.getObjById(this.roomEscapeDoorId)?.data.pos as Vec2 | undefined;
            if (doorPos) return doorPos;
        }
        if (distance(pos, this.exploreTarget) > 1) return this.exploreTarget;
        return add(pos, mul(this.lastCommandDirection, 18));
    }

    private triggerStuckRecovery(pos: Vec2, timestamp: number): void {
        const repeated = timestamp - this.lastStuckRecoveryAt < 6500;
        this.stuckRecoveryLevel = repeated
            ? Math.min(5, this.stuckRecoveryLevel + 1)
            : 1;
        this.lastStuckRecoveryAt = timestamp;

        const indoors = this.isIndoorsNow(pos);
        const recoveryTarget = this.currentRecoveryTarget(pos);
        const desiredDirection = normalize(
            sub(recoveryTarget, pos),
            this.lastCommandDirection,
        );
        const flareExitActive =
            this.pendingSpecialAction?.kind === "flare" ||
            (this.currentSpecialRole === "leader" && !this.leaderOpeningFlareDone);
        const canUseRoomEscape =
            !["combat", "counterfire", "retreat", "heal", "revive", "gas", "airstrike"].includes(
                this.state,
            ) &&
            (this.state !== "special" || flareExitActive);

        if (indoors && canUseRoomEscape && this.stuckRecoveryLevel <= 2) {
            const exitDoor = this.bestUsableDoorToward(
                pos,
                recoveryTarget,
                36,
                timestamp,
            );
            if (exitDoor) {
                this.beginRoomEscape(exitDoor, pos, recoveryTarget, timestamp);
                this.stuckSince = 0;
                return;
            }
        }

        // Repeatedly pushing toward an unreachable loot/crate is the most common
        // source of permanent corner stalls. Escalate by releasing the commitment
        // and temporarily blacklisting it before choosing a new escape direction.
        if (this.stuckRecoveryLevel >= 3) {
            if (this.currentLootId) {
                this.ignoredLootUntil.set(this.currentLootId, timestamp + 6000);
            }
            if (this.currentCrateId) {
                this.ignoredCratesUntil.set(this.currentCrateId, timestamp + 6000);
            }
            this.abandonResourceCommitmentsForEscape();
            this.currentContainerBlockerId = 0;
            this.containerBlockerLockUntil = 0;
        }
        if (this.stuckRecoveryLevel >= 5) {
            this.chooseExploreTarget(false);
        }

        const localTarget = add(pos, mul(desiredDirection, 11));
        const recovery = planStuckRecovery(
            pos,
            this.navigationBlockers(pos, localTarget),
            {
                desiredDirection,
                previousDirection:
                    length(this.lastRecoveryDirection) > 0.1
                        ? this.lastRecoveryDirection
                        : undefined,
                attempt: this.stuckRecoveryLevel,
                clearance: GameConfig.player.radius + 0.28,
                maxProbeDistance: this.stuckRecoveryLevel >= 3 ? 11 : 8.5,
                bounds: {
                    minX: 1,
                    minY: 1,
                    maxX: Math.max(1, this.mapWidth - 1),
                    maxY: Math.max(1, this.mapHeight - 1),
                },
            },
        );
        this.unstuckDirection = v2.create(
            recovery.direction.x,
            recovery.direction.y,
        );
        this.lastRecoveryDirection = v2.create(
            recovery.direction.x,
            recovery.direction.y,
        );
        this.recoveryStartPosition = v2.create(pos.x, pos.y);
        this.unstuckUntil =
            timestamp +
            util.randomInt(
                950 + this.stuckRecoveryLevel * 140,
                1250 + this.stuckRecoveryLevel * 190,
            );
        this.stuckSince = 0;
    }

    private updateStuckDetection(pos: Vec2, timestamp: number): void {
        if (this.lastPositionAt === 0) {
            this.lastPosition = v2.create(pos.x, pos.y);
            this.lastPositionAt = timestamp;
            return;
        }
        if (timestamp - this.lastPositionAt < 600) return;

        const moved = distance(pos, this.lastPosition);
        const loopDetectionAllowed = ![
            "combat",
            "counterfire",
            "retreat",
            "heal",
            "revive",
            "gas",
            "airstrike",
        ].includes(this.state);
        if (!this.lastCommandMoving || !loopDetectionAllowed) {
            this.navigationProgressAnchor = v2.create(pos.x, pos.y);
            this.navigationProgressAt = timestamp;
        } else if (!this.navigationProgressAt) {
            this.navigationProgressAnchor = v2.create(pos.x, pos.y);
            this.navigationProgressAt = timestamp;
        } else if (timestamp - this.navigationProgressAt >= 3200) {
            const netProgress = distance(pos, this.navigationProgressAnchor);
            this.navigationProgressAnchor = v2.create(pos.x, pos.y);
            this.navigationProgressAt = timestamp;
            // Catch two-point oscillation around corners and doors. Such bots are
            // moving every sample, so the ordinary zero-motion detector never fires.
            if (netProgress < 1.45) {
                this.triggerStuckRecovery(pos, timestamp);
            }
        }

        if (moved >= 0.72) {
            this.stuckSince = 0;
            if (timestamp < this.unstuckUntil && distance(pos, this.recoveryStartPosition) >= 1.15) {
                this.unstuckUntil = 0;
            }
            if (moved >= 1.25 && timestamp - this.lastStuckRecoveryAt < 5000) {
                this.stuckRecoveryLevel = Math.max(0, this.stuckRecoveryLevel - 1);
            }
        } else if (this.lastCommandMoving) {
            if (!this.stuckSince) this.stuckSince = timestamp;
            if (timestamp - this.stuckSince >= 650) {
                this.triggerStuckRecovery(pos, timestamp);
            }
        } else {
            this.stuckSince = 0;
        }

        this.lastPosition = v2.create(pos.x, pos.y);
        this.lastPositionAt = timestamp;
    }

    private updateIndoorIdleEscape(
        me: GameObject,
        myPos: Vec2,
        enemy: TargetChoice | null,
        timestamp: number,
    ): void {
        const indoors = Boolean(me.data.indoors) || this.healingIndoorsAt(myPos);
        const protectedState = [
            "combat",
            "counterfire",
            "retreat",
            "heal",
            "revive",
            "gas",
            "airstrike",
            "special",
        ].includes(this.state);
        const meaningfulAction =
            this.isMoving() ||
            this.output.shootStart ||
            this.output.shootHold ||
            this.output.useItem.length > 0 ||
            this.output.inputs.length > 0;
        if (!indoors || enemy || protectedState || meaningfulAction) {
            this.indoorIdleSince = 0;
            return;
        }
        if (!this.indoorIdleSince) this.indoorIdleSince = timestamp;
        if (timestamp - this.indoorIdleSince < 1500) return;
        const exitDoor = this.bestUsableDoorToward(
            myPos,
            this.exploreTarget,
            30,
            timestamp,
        );
        if (!exitDoor) {
            this.unstuckDirection = this.bestIndoorProbeDirection(myPos, this.exploreTarget);
            this.unstuckUntil = timestamp + util.randomInt(1250, 1750);
            this.indoorIdleSince = timestamp;
            return;
        }
        this.beginRoomEscape(exitDoor, myPos, this.exploreTarget, timestamp);
        this.indoorIdleSince = 0;
    }

    private applyUnstuckOverride(timestamp: number): void {
        const flareExitActive =
            this.pendingSpecialAction?.kind === "flare" ||
            (this.currentSpecialRole === "leader" && !this.leaderOpeningFlareDone);
        const roomEscapeAllowed = ![
            "combat",
            "counterfire",
            "retreat",
            "heal",
            "revive",
            "gas",
            "airstrike",
        ].includes(this.state) && (this.state !== "special" || flareExitActive);
        if (roomEscapeAllowed && timestamp < this.roomEscapeUntil && this.roomEscapeDoorId) {
            const me = this.getSelf();
            const myPos = me?.data.pos as Vec2 | undefined;
            const door = this.objectPool.getObjById(this.roomEscapeDoorId);
            const doorPos = door?.data.pos as Vec2 | undefined;
            if (myPos && door && doorPos && !door.data.dead) {
                const approachDirection = normalize(sub(doorPos, myPos), this.roomEscapeDirection);
                const target = door.data.door?.open
                    ? add(doorPos, mul(this.roomEscapeDirection, 6.5))
                    : doorPos;
                const direction = this.steerToward(
                    myPos,
                    target,
                    timestamp,
                    door.__id,
                    door.__id,
                    true,
                );
                this.moveDirection(direction);
                this.output.aimDir = door.data.door?.open
                    ? this.roomEscapeDirection
                    : approachDirection;
                this.output.shootStart = false;
                this.output.shootHold = false;
                if (
                    !door.data.door?.open &&
                    distance(myPos, doorPos) <= GameConfig.player.maxInteractionRad + 0.85
                ) {
                    this.requestDoorInteraction(door, timestamp);
                }
                const currentDoorDistance = distance(myPos, doorPos);
                if (currentDoorDistance + 0.22 < this.roomEscapeLastDistance) {
                    this.roomEscapeLastDistance = currentDoorDistance;
                    this.roomEscapeLastProgressAt = timestamp;
                } else if (timestamp - this.roomEscapeLastProgressAt > 2300) {
                    // A selected door may be behind an unmodelled wall or belong to
                    // an adjacent room. Temporarily blacklist it and allow the next
                    // decision tick to choose another exit instead of vibrating forever.
                    this.ignoredDoorsUntil.set(door.__id, timestamp + 6000);
                    if (this.state === "loot" || this.state === "break-crate") {
                        this.abandonResourceCommitmentsForEscape();
                    }
                    this.roomEscapeDoorId = 0;
                    this.roomEscapeUntil = 0;
                    this.unstuckDirection = this.bestIndoorProbeDirection(
                        myPos,
                        add(myPos, mul(this.roomEscapeDirection, 18)),
                    );
                    this.unstuckUntil = timestamp + 1500;
                    return;
                }
                const passedDoor = dot(
                    sub(myPos, doorPos),
                    this.roomEscapeDirection,
                );
                const authoritativeOutside =
                    this.hasAuthoritativeIndoorState && !this.local.indoors;
                if (
                    door.data.door?.open &&
                    (passedDoor >= 4.4 ||
                        (authoritativeOutside && distance(myPos, doorPos) >= 4.2))
                ) {
                    this.roomEscapeDoorId = 0;
                    this.roomEscapeUntil = 0;
                    this.roomEscapeLastDistance = Infinity;
                }
                return;
            }
            this.roomEscapeDoorId = 0;
            this.roomEscapeUntil = 0;
            this.roomEscapeLastDistance = Infinity;
        }

        if (timestamp >= this.unstuckUntil) return;
        this.moveDirection(this.unstuckDirection);
        this.output.aimDir = this.unstuckDirection;
        this.output.shootStart = false;
        this.output.shootHold = false;
    }

    private cleanupExpiringMaps(timestamp: number): void {
        for (const [id, expiry] of this.ignoredLootUntil) {
            if (expiry <= timestamp) this.ignoredLootUntil.delete(id);
        }
        for (const [id, expiry] of this.ignoredCratesUntil) {
            if (expiry <= timestamp) this.ignoredCratesUntil.delete(id);
        }
        for (const [id, expiry] of this.doorInteractCooldownUntil) {
            if (expiry <= timestamp) this.doorInteractCooldownUntil.delete(id);
        }
        for (const [id, expiry] of this.ignoredDoorsUntil) {
            if (expiry <= timestamp) this.ignoredDoorsUntil.delete(id);
        }
        this.airstrikeZones = this.airstrikeZones.filter((zone) => zone.expiresAt > timestamp);
    }

    private isReloadingNow(): boolean {
        const actionType = Number(this.getSelf()?.data.actionType ?? GameConfig.Action.None);
        return actionType === GameConfig.Action.Reload || actionType === GameConfig.Action.ReloadAlt;
    }

    private reloadTrackingAim(
        timestamp: number,
    ): { direction: Vec2; mouseLen: number } | null {
        if (!this.isReloadingNow()) {
            if (timestamp >= this.reloadAimHoldUntil) this.reloadAimHoldDir = null;
            return null;
        }

        const me = this.getSelf();
        const myPos = me?.data.pos as Vec2 | undefined;
        if (!myPos) return null;

        const target = this.currentEnemyId
            ? this.objectPool.getObjById(this.currentEnemyId)
            : undefined;
        const memory = this.currentEnemyId
            ? this.playerMemory.get(this.currentEnemyId)
            : undefined;
        const targetValid = Boolean(
            target &&
                target.__type === ObjectType.Player &&
                !target.data.dead &&
                !this.isTeammate(target.__id) &&
                Number(target.data.layer ?? 0) === this.myLayer(),
        );

        // PlayerMemory is only refreshed for enemies that are actually visible
        // through the bot's owned scope and line-of-sight checks. Track that
        // recent visual contact during the reload instead of turning toward loot,
        // movement objectives, or a default direction.
        if (targetValid && memory && timestamp - memory.seenAt <= 900) {
            const targetDistance = distance(myPos, memory.pos);
            const leadSeconds = clamp(targetDistance / 520, 0.025, 0.12);
            const direction = predictTrackedAimDirection(
                myPos,
                memory.pos,
                memory.velocity,
                leadSeconds,
                this.transmittedAimDir,
            ) as Vec2;
            const mouseLen = clamp(targetDistance * 8, 12, net.Constants.MouseMaxDist);
            this.reloadAimHoldDir = direction;
            this.reloadAimHoldMouseLen = mouseLen;
            this.reloadAimHoldUntil = timestamp + 850;
            return { direction, mouseLen };
        }

        // Briefly preserve the last legitimate combat bearing when the opponent
        // crosses a doorway or the update packet momentarily omits them. This is
        // a directional hold only; it never fires or reveals a hidden position.
        if (this.reloadAimHoldDir && timestamp < this.reloadAimHoldUntil) {
            return {
                direction: this.reloadAimHoldDir,
                mouseLen: this.reloadAimHoldMouseLen,
            };
        }
        return null;
    }

    private aimTurnRateRadians(reloading: boolean): number {
        let degreesPerSecond = this.state === "combat" ? 545 : 350;
        if (reloading) degreesPerSecond = 420;
        if (this.duelModeActive) degreesPerSecond += 75;
        if (this.profile.reactionMs <= 100) degreesPerSecond += 65;
        else if (this.profile.reactionMs >= 280) degreesPerSecond -= 35;

        const myPos = this.getSelf()?.data.pos as Vec2 | undefined;
        const memory = this.currentEnemyId ? this.playerMemory.get(this.currentEnemyId) : undefined;
        if (myPos && memory && distance(myPos, memory.pos) <= 8) {
            degreesPerSecond += 120;
        }
        return (clamp(degreesPerSecond, 280, 720) * Math.PI) / 180;
    }

    private updateTransmittedAim(
        desiredDirection: Vec2,
        timestamp: number,
        reloading: boolean,
    ): { direction: Vec2; remainingError: number } {
        const desired = normalize(desiredDirection, this.transmittedAimDir);
        if (!this.aimTransmissionInitialized) {
            const serverFacing = this.getSelf()?.data.dir as Vec2 | undefined;
            this.transmittedAimDir = normalize(serverFacing ?? this.transmittedAimDir, desired);
            this.lastAimTransmissionAt = timestamp;
            this.aimTransmissionInitialized = true;
        }

        const elapsedMs = Math.max(1, timestamp - this.lastAimTransmissionAt);
        this.transmittedAimDir = rotateDirectionTowards(
            this.transmittedAimDir,
            desired,
            this.aimTurnRateRadians(reloading),
            elapsedMs,
        ) as Vec2;
        this.lastAimTransmissionAt = timestamp;
        return {
            direction: this.transmittedAimDir,
            remainingError: angularDistance(this.transmittedAimDir, desired),
        };
    }

    private sendInputs(): void {
        if (!this.connected || this.ws.readyState !== WebSocket.OPEN) return;
        const timestamp = now();
        const reloading = this.isReloadingNow();
        const reloadAim = this.reloadTrackingAim(timestamp);
        const desiredAim = reloadAim?.direction ?? this.output.aimDir;
        const transmittedAim = this.updateTransmittedAim(desiredAim, timestamp, reloading);

        let shootStart = this.output.shootStart;
        let shootHold = this.output.shootHold;
        const activeWeapon = this.local.weapons[this.local.curWeapIdx];
        const activeWeaponDef = gameDef(activeWeapon?.type ?? "");
        if (activeWeaponDef?.type === "gun") {
            const automatic = activeWeaponDef.fireMode === "auto" || activeWeaponDef.autoAttack === true;
            if (shouldDelayGunfire(transmittedAim.remainingError, automatic)) {
                // Turn first, then fire. This prevents the smoothed turn from
                // becoming a shot fired halfway through a large target switch.
                shootStart = false;
                shootHold = false;
            }
        }
        if (reloading) {
            shootStart = false;
            shootHold = false;
        }

        const packet = new net.InputMsg();
        packet.moveDown = this.output.movement.down;
        packet.moveUp = this.output.movement.up;
        packet.moveLeft = this.output.movement.left;
        packet.moveRight = this.output.movement.right;
        packet.shootStart = shootStart;
        packet.shootHold = shootHold;
        packet.toMouseDir = transmittedAim.direction;
        packet.toMouseLen = sanitizeMouseDistance(reloadAim?.mouseLen ?? this.output.mouseLen);
        packet.useItem = this.output.useItem;
        for (const input of this.output.inputs) packet.addInput(input);
        this.sendMsg(net.MsgType.Input, packet);
    }
}

const parseDirectMatch = (): FindGameResponse["res"][0] | null => {
    const raw = process.env.BOT_DIRECT_MATCH_JSON;
    if (!raw) return null;
    try {
        const value = JSON.parse(raw) as Partial<FindGameResponse["res"][0]>;
        if (
            !value ||
            typeof value !== "object" ||
            !("gameId" in value) ||
            typeof value.gameId !== "string" ||
            !("data" in value) ||
            typeof value.data !== "string" ||
            !("addrs" in value) ||
            !Array.isArray(value.addrs) ||
            typeof value.addrs[0] !== "string"
        ) {
            throw new Error("missing gameId/data/addrs");
        }
        return {
            zone: typeof value.zone === "string" ? value.zone : "",
            data: value.data,
            gameId: value.gameId,
            useHttps: value.useHttps === true,
            hosts: Array.isArray(value.hosts) ? value.hosts : value.addrs,
            addrs: value.addrs,
        };
    } catch (error) {
        console.error("[smartBot] invalid BOT_DIRECT_MATCH_JSON", error);
        return null;
    }
};

const directMatch = parseDirectMatch();

const bots = new Set<TacticalBot>();
const squads = new Map<number, SquadCoordinator>();
const botCpuMonitor = new SystemCpuMonitor();
const botCpuLimits = normalizeCpuLimits(config.cpuSoftLimit, config.cpuHardLimit);
let botSystemCpuPercent = 0;
let allBotsAttempted = false;
let attemptedBots = 0;

setInterval(() => {
    botSystemCpuPercent = botCpuMonitor.sample();
}, 1000).unref?.();

const currentBotLoadScale = (): number => {
    const cpuScale = cpuThrottleScale(
        botSystemCpuPercent,
        botCpuLimits.softLimit,
        botCpuLimits.hardLimit,
    );
    // A shared worker with several bots is cheaper than several workers, but its
    // decision passes still need slight staggering as the local batch grows.
    const localDensityScale = 1 + Math.max(0, bots.size - 2) * 0.07;
    return clamp(cpuScale * localDensityScale, 1, 4.5);
};

const findGame = async (playerCount: number): Promise<FindGameResponse> => {
    const response = await fetch(`${config.address}/api/find_game`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            region: config.region,
            autoFill: config.autoFill,
            gameModeIdx: config.gameModeIdx,
            playerCount,
        }),
    });
    if (!response.ok) throw new Error(`find_game failed: HTTP ${response.status}`);
    return (await response.json()) as FindGameResponse;
};

const sleep = (milliseconds: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, milliseconds));

void (async () => {
    console.log(
        `[smartBot] server=${config.address} bots=${config.botCount} teamSize=${config.teamSize} ` +
            `difficulty=${config.difficulty} factionAI=${config.factionAi} concealmentAI=${config.concealmentTactics} ` +
            `duel=${config.duelMode}/${config.duelAdrenalinePolicy} playlist=${configuredPlaylist?.mapName ?? "custom"}/${configuredPlaylist?.teamMode ?? config.teamSize}`,
    );
    if (![1, 2, 4].includes(config.teamSize)) {
        console.warn("[smartBot] BOT_TEAM_SIZE should be 1, 2, or 4");
    }
    if (!directMatch) {
        console.warn(
            "[smartBot] BOT_TEAM_SIZE must match the selected mode (solo=1, duo=2, squad=4). " +
                "For 50v50 use BOT_TEAM_SIZE=4; the faction coordinator links all same-team squads.",
        );
    }
    if (config.factionAi && config.botCount >= 80) {
        console.log(
            "[smartBot] large-force mode enabled: bots will be distributed by the server between both factions.",
        );
    }
    if (config.duelMode !== "off") {
        if (!directMatch && (config.botCount !== 2 || config.teamSize !== 1)) {
            console.warn(
                "[smartBot] 1v1 is normally started with BOT_COUNT=2 and BOT_TEAM_SIZE=1; " +
                    "forced duel AI still works with other counts, but matchmaking may not be a true duel.",
            );
        }
        if (config.duelAdrenalinePolicy === "prohibited") {
            console.warn(
                "[smartBot] strict no-adrenaline duel expects the custom room to set starting boost to 0; " +
                    "the client will not consume soda or painkillers and will not forge local boost values.",
            );
        }
    }

    if (directMatch) {
        const directBotCount = Math.max(1, config.botCount);
        const useFactionGroups =
            config.factionAi &&
            forcedFactionTeamIds.length >= directBotCount &&
            forcedFactionTeamIds.slice(0, directBotCount).every((teamId) => teamId > 0);
        const coordinatorByTeam = new Map<number, SquadCoordinator>();
        const localSlotByGlobalSlot = new Map<number, number>();

        if (useFactionGroups) {
            const teamCounts = new Map<number, number>();
            for (let slot = 0; slot < directBotCount; slot++) {
                const teamId = forcedFactionTeamIds[slot];
                teamCounts.set(teamId, (teamCounts.get(teamId) ?? 0) + 1);
            }
            for (const [teamId, count] of teamCounts) {
                const coordinator = new SquadCoordinator(teamId, count);
                coordinatorByTeam.set(teamId, coordinator);
                squads.set(teamId, coordinator);
            }
            const nextLocalSlot = new Map<number, number>();
            for (let slot = 0; slot < directBotCount; slot++) {
                const teamId = forcedFactionTeamIds[slot];
                const localSlot = nextLocalSlot.get(teamId) ?? 0;
                localSlotByGlobalSlot.set(slot, localSlot);
                nextLocalSlot.set(teamId, localSlot + 1);
            }
        } else {
            const coordinator = new SquadCoordinator(1, directBotCount);
            coordinatorByTeam.set(0, coordinator);
            squads.set(1, coordinator);
        }

        for (let slot = 0; slot < directBotCount; slot++) {
            const botId = slot + 1;
            const teamId = useFactionGroups ? forcedFactionTeamIds[slot] : 0;
            const coordinator = coordinatorByTeam.get(teamId)!;
            const coordinatorSlot = useFactionGroups
                ? (localSlotByGlobalSlot.get(slot) ?? 0)
                : slot;
            setTimeout(() => {
                try {
                    bots.add(
                        new TacticalBot(
                            botId,
                            directMatch,
                            coordinator,
                            coordinatorSlot,
                            difficultyForSlot(slot),
                        ),
                    );
                } catch (error) {
                    console.error(`[bot ${botId}] failed to start direct match`, error);
                } finally {
                    attemptedBots += 1;
                    if (attemptedBots >= directBotCount) allBotsAttempted = true;
                }
            }, slot * config.joinDelay);
        }
        return;
    }

    let nextBotId = 1;
    let squadId = 1;
    while (nextBotId <= config.botCount) {
        const remaining = config.botCount - nextBotId + 1;
        const squadSize = Math.min(config.teamSize, remaining);
        try {
            const response = await findGame(squadSize);
            const result = response.res[0];
            if ("err" in result) {
                throw new Error(`find_game: ${result.err}`);
            }

            const coordinator = new SquadCoordinator(squadId, squadSize);
            squads.set(squadId, coordinator);
            for (let slot = 0; slot < squadSize; slot++) {
                const botId = nextBotId + slot;
                setTimeout(() => {
                    try {
                        bots.add(new TacticalBot(botId, result, coordinator, slot, difficultyForSlot(slot)));
                    } catch (error) {
                        console.error(`[bot ${botId}] failed to start`, error);
                    } finally {
                        attemptedBots += 1;
                        if (attemptedBots >= config.botCount) allBotsAttempted = true;
                    }
                }, slot * config.joinDelay);
            }
        } catch (error) {
            console.error(`[squad ${squadId}] failed to start`, error);
            attemptedBots += squadSize;
        }

        nextBotId += squadSize;
        squadId += 1;
        await sleep(Math.max(80, squadSize * config.joinDelay + 40));
    }
    if (attemptedBots >= config.botCount) allBotsAttempted = true;
})();

const runBotTick = (): void => {
    const loadScale = currentBotLoadScale();
    for (const bot of bots) {
        bot.tick(loadScale);
        if (bot.disconnect) bots.delete(bot);
    }
    if (bots.size === 0 && allBotsAttempted) {
        console.log("[smartBot] all bots died, disconnected, or failed to join");
        process.exit(0);
    }
    const nextDelay = Math.round(
        clamp(config.tickMs * Math.min(2.5, loadScale), config.tickMs, 180),
    );
    setTimeout(runBotTick, nextDelay).unref?.();
};
runBotTick();
