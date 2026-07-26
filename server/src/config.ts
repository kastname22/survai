import fs from "fs";
import path from "path";
import { MapDefs } from "../../shared/defs/mapDefs";
import { GameConfig, TeamMode } from "../../shared/gameConfig";
import { util } from "../../shared/utils/util";
import type { Vec2 } from "../../shared/utils/v2";
import {
    DEFAULT_DUEL_WEAPONS,
    normalizeDuelWeapons,
} from "./duelWeapons";
import {
    DEFAULT_DUEL_ADRENALINE_ENABLED,
    DEFAULT_DUEL_AI_DIFFICULTY,
    DEFAULT_DUEL_AI_ENABLED,
    DEFAULT_DUEL_BOOST,
    DEFAULT_DUEL_CHEST_LEVEL,
    DEFAULT_DUEL_HELMET_LEVEL,
    DEFAULT_DUEL_THROWABLES,
    type DuelAiDifficulty,
    type DuelArmorLevel,
    type DuelThrowables,
    normalizeDuelAiDifficulty,
    normalizeDuelArmorLevel,
    normalizeDuelBoost,
    normalizeDuelThrowables,
} from "./duelLoadout";

const isProduction = process.env["NODE_ENV"] === "production";

export interface ModeConfig {
    mapName: keyof typeof MapDefs;
    /**
     * Human-readable map/playlist name used by the administration dashboard.
     * Team size is appended by the dashboard and client where appropriate.
     */
    title: string;
    teamMode: TeamMode;
    enabled: boolean;
}

export interface BotAutoFillModeOverride {
    joinIntervalMs: number;
    /** 50v50 keeps a dedicated total AI cap. Ordinary modes use ordinaryBotLimit. */
    botLimit?: number;
    /** Ordinary modes stop filling when humans + bots reach this value. */
    targetPlayerCount?: number;
}

export interface BotAutoFillConfig {
    enabled: boolean;
    defaultJoinIntervalMs: number;
    /** Shared hard AI cap for Solo, Duo and Squad playlists. */
    ordinaryBotLimit: number;
    modeOverrides: Record<string, BotAutoFillModeOverride>;
}

export interface AnnouncementConfig {
    heading: string;
    date: string;
    title: string;
    body: string;
    updatedAt: string;
}

function battleRoyaleModes(
    mapName: keyof typeof MapDefs,
    title: string,
    enabled = false,
): ModeConfig[] {
    return [TeamMode.Solo, TeamMode.Duo, TeamMode.Squad].map((teamMode) => ({
        mapName,
        title,
        teamMode,
        enabled,
    }));
}

/**
 * Complete playlist catalogue supported by the map definitions in this build.
 *
 * Keep the first seven entries stable: existing installations persist mode state
 * by array position, so retaining this order preserves the user's current Normal,
 * Duel and Potato settings when the catalogue grows.
 */
const DefaultModes: ModeConfig[] = [
    ...battleRoyaleModes("main", "Normal", true),
    {
        mapName: "duel",
        title: "1v1",
        teamMode: TeamMode.Solo,
        enabled: true,
    },
    ...battleRoyaleModes("potato", "Potato"),

    ...battleRoyaleModes("desert", "Desert"),
    {
        mapName: "faction",
        title: "50v50",
        teamMode: TeamMode.Squad,
        enabled: false,
    },
    ...battleRoyaleModes("woods", "Woods"),
    ...battleRoyaleModes("savannah", "Savannah"),
    ...battleRoyaleModes("cobalt", "Cobalt"),
    ...battleRoyaleModes("turkey", "Turkey"),
    ...battleRoyaleModes("halloween", "Halloween"),
    ...battleRoyaleModes("snow", "Snow"),

    ...battleRoyaleModes("main_spring", "Normal 春季"),
    ...battleRoyaleModes("main_summer", "Normal 夏季"),
    ...battleRoyaleModes("potato_spring", "Potato 春季"),
    ...battleRoyaleModes("woods_snow", "Woods 雪地"),
    ...battleRoyaleModes("woods_spring", "Woods 春季"),
    ...battleRoyaleModes("woods_summer", "Woods 夏季"),
];

function getToday(): string {
    const daysOfWeek = [
        "sunday",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday"
    ];

    return daysOfWeek[new Date().getDay()];
}

function getMapsOfTheDay(): Array<{
        mapName: keyof typeof MapDefs;
        teamMode: TeamMode;
        enabled: boolean;
    }> {
    const maps: Array<{
        mapName: keyof typeof MapDefs;
        teamMode: TeamMode;
        enabled: boolean;
    }> = [];

    switch (getToday()) {
        case "sunday": {
            maps.push({ mapName: 'main', teamMode: 1, enabled: true });
            maps.push({ mapName: 'main', teamMode: 2, enabled: true });
            maps.push({ mapName: 'faction', teamMode: 4, enabled: true });
            break;
        }
        case "monday": {
            maps.push({ mapName: 'cobalt', teamMode: 1, enabled: true });
            maps.push({ mapName: 'main', teamMode: 2, enabled: true });
            maps.push({ mapName: 'cobalt', teamMode: 4, enabled: true });
            break;
        }
        case "tuesday": {
            maps.push({ mapName: 'turkey', teamMode: 1, enabled: true });
            maps.push({ mapName: 'turkey', teamMode: 2, enabled: true });
            maps.push({ mapName: 'main', teamMode: 4, enabled: true });
            break;
        }
        case "wednesday": {
            maps.push({ mapName: 'woods', teamMode: 1, enabled: true });
            maps.push({ mapName: 'main', teamMode: 2, enabled: true });
            maps.push({ mapName: 'main', teamMode: 4, enabled: true });
            break;
        }
        case "thursday": {
            maps.push({ mapName: 'desert', teamMode: 1, enabled: true });
            maps.push({ mapName: 'main', teamMode: 2, enabled: true });
            maps.push({ mapName: 'desert', teamMode: 4, enabled: true });
            break;
        }
        case "friday": {
            maps.push({ mapName: 'main', teamMode: 1, enabled: true });
            maps.push({ mapName: 'potato', teamMode: 2, enabled: true });
            maps.push({ mapName: 'potato', teamMode: 4, enabled: true });
            break;
        }
        case "saturday": {
            maps.push({ mapName: 'savannah', teamMode: 1, enabled: true });
            maps.push({ mapName: 'savannah', teamMode: 2, enabled: true });
            maps.push({ mapName: 'main', teamMode: 4, enabled: true });
            break;
        }
        default: {
            maps.push({ mapName: 'main', teamMode: 1, enabled: true });
            maps.push({ mapName: 'main', teamMode: 2, enabled: true });
            maps.push({ mapName: 'main', teamMode: 4, enabled: true });
            break;
        }
    }

    return maps;
}

/**
 * Default config
 */
export const Config = {
    devServer: {
        host: "127.0.0.1",
        port: 8001,
    },

    apiServer: {
        host: "0.0.0.0",
        port: 8000,
    },

    gameServer: {
        host: "0.0.0.0",
        port: 8001,
        apiServerUrl: "http://127.0.0.1:8000",
    },

    apiKey: "Kongregate Sucks Filled With Bastards",

    admin: {
        enabled: true,
        /** Login sessions expire after this many hours. */
        sessionHours: 12,
        /** Stored outside the web root. V20 stores the administrator password in plain text. */
        credentialFile: "survivio-admin-auth.json",
    },

    botAutoFill: {
        enabled: true,
        defaultJoinIntervalMs: 2000,
        ordinaryBotLimit: 20,
        modeOverrides: {},
    },

    network: {
        ipv6: true,
        ipv6Host: "::",
    },

    duel: {
        weapons: [...DEFAULT_DUEL_WEAPONS] as [string, string],
        adrenalineEnabled: DEFAULT_DUEL_ADRENALINE_ENABLED,
        boost: DEFAULT_DUEL_BOOST,
        helmetLevel: DEFAULT_DUEL_HELMET_LEVEL as DuelArmorLevel,
        chestLevel: DEFAULT_DUEL_CHEST_LEVEL as DuelArmorLevel,
        throwables: { ...DEFAULT_DUEL_THROWABLES },
        aiEnabled: DEFAULT_DUEL_AI_ENABLED,
        aiDifficulty: DEFAULT_DUEL_AI_DIFFICULTY,
    },

    announcement: {
        heading: "What's New!",
        date: "December 30, 2019",
        title: "Free Fryer",
        body: "PARMA's FSTMS division is pleased to introduce the next generation in starch-based modern warfare: the spud gun.\n\nOfficially designated the SMG-8 (Spud Missile Generator), the spud gun uses a proprietary breech-to-muzzle heat expander to fry and propel wedge-shaped projectiles at tremendous speeds.",
        updatedAt: "2019-12-30T00:00:00.000Z",
    },

    modes: DefaultModes.map((mode) => ({ ...mode })), // getMapsOfTheDay(),

    regions: {},

    debug: {
        spawnMode: "default",
    },

    rateLimitsEnabled: isProduction,

    client: {
        AIP_ID: undefined,
        AIP_PLACEMENT_ID: undefined,
        theme: "main",
    },

    thisRegion: "local",

    gameTps: 100,
    netSyncTps: 33,

    processMode: isProduction ? "multi" : "single",

    perfLogging: {
        enabled: true,
        time: 10,
    },

    gameConfig: {},
} satisfies ConfigType as ConfigType;

const runningOnVite = process.argv.toString().includes("vite");

export const configPath = path.join(
    __dirname,
    isProduction && !runningOnVite ? "../../" : "",
    "../../",
);


export function getServerConfigFilePath(fileName: string): string {
    return path.join(configPath, fileName);
}

function loadConfig(fileName: string, create?: boolean) {
    const path = `${configPath}${fileName}`;

    let loaded = false;
    if (fs.existsSync(path)) {
        const localConfig = JSON.parse(fs.readFileSync(path).toString());
        if (
            localConfig?.duel &&
            typeof localConfig.duel === "object" &&
            !Array.isArray(localConfig.duel) &&
            "armorLevel" in localConfig.duel
        ) {
            localConfig.duel.helmetLevel ??= localConfig.duel.armorLevel;
            localConfig.duel.chestLevel ??= localConfig.duel.armorLevel;
            delete localConfig.duel.armorLevel;
        }
        util.mergeDeep(Config, localConfig);
        loaded = true;
    } else if (create) {
        console.log("Config file doesn't exist... creating");
        fs.writeFileSync(path, JSON.stringify({}, null, 2));
    }

    util.mergeDeep(GameConfig, Config.gameConfig);
    return loaded;
}

// try loading old config file first for backwards compatibility
if (!loadConfig("survivio-config.json")) {
    loadConfig("survivio-config.json", true);
}

function normalizeModeCatalogue(): void {
    const configuredModes = Config.modes;
    const configuredByKey = new Map(
        configuredModes.map((mode) => [
            `${mode.mapName}:${mode.teamMode}`,
            mode,
        ]),
    );

    Config.modes = DefaultModes.map((defaultMode) => {
        const configured = configuredByKey.get(
            `${defaultMode.mapName}:${defaultMode.teamMode}`,
        );
        return {
            ...defaultMode,
            enabled: configured?.enabled ?? defaultMode.enabled,
        };
    });
}

// Older configuration files contain only the modes that existed when they
// were written. Expand them against the current catalogue without resetting
// any existing public/closed switches.
normalizeModeCatalogue();
Config.duel.weapons = normalizeDuelWeapons(Config.duel.weapons);
Config.duel.adrenalineEnabled = Config.duel.adrenalineEnabled !== false;
Config.duel.boost = normalizeDuelBoost(Config.duel.boost);
Config.duel.aiEnabled = Config.duel.aiEnabled === true;
Config.duel.aiDifficulty = normalizeDuelAiDifficulty(Config.duel.aiDifficulty);
Config.duel.helmetLevel = normalizeDuelArmorLevel(Config.duel.helmetLevel);
Config.duel.chestLevel = normalizeDuelArmorLevel(Config.duel.chestLevel);
Config.duel.throwables = normalizeDuelThrowables(Config.duel.throwables);
Config.admin.enabled = Config.admin.enabled !== false;
Config.admin.sessionHours = Math.min(168, Math.max(1, Number(Config.admin.sessionHours) || 12));
Config.admin.credentialFile =
    typeof Config.admin.credentialFile === "string" && Config.admin.credentialFile.trim()
        ? path.basename(Config.admin.credentialFile.trim())
        : "survivio-admin-auth.json";
Config.botAutoFill.enabled = Config.botAutoFill.enabled !== false;
Config.botAutoFill.defaultJoinIntervalMs = Math.min(60000, Math.max(500, Math.round(Number(Config.botAutoFill.defaultJoinIntervalMs) || 2000)));
if (!Config.botAutoFill.modeOverrides || typeof Config.botAutoFill.modeOverrides !== "object") {
    Config.botAutoFill.modeOverrides = {};
}

// V15 stored an independent botLimit in every ordinary playlist. Migrate those
// values once by choosing the largest configured cap, then remove the obsolete
// per-mode fields so subsequent restarts keep the shared setting stable.
const legacyOrdinaryBotLimits = Config.modes.flatMap((mode) => {
    const mapDef = MapDefs[mode.mapName];
    if (!mapDef || mapDef.gameMode.factionMode) return [];
    const override = Config.botAutoFill.modeOverrides[`${mode.mapName}:${mode.teamMode}`];
    const legacyLimit = Number(override?.botLimit);
    return Number.isFinite(legacyLimit) ? [Math.max(0, Math.floor(legacyLimit))] : [];
});
if (legacyOrdinaryBotLimits.length > 0) {
    Config.botAutoFill.ordinaryBotLimit = Math.max(...legacyOrdinaryBotLimits);
}
Config.botAutoFill.ordinaryBotLimit = Math.min(
    100,
    Math.max(0, Math.floor(Number(Config.botAutoFill.ordinaryBotLimit) || 0)),
);
for (const mode of Config.modes) {
    const mapDef = MapDefs[mode.mapName];
    if (mapDef?.gameMode.factionMode) continue;
    const override = Config.botAutoFill.modeOverrides[`${mode.mapName}:${mode.teamMode}`];
    if (override && "botLimit" in override) delete override.botLimit;
}


export function saveBotAutoFillConfig(): void {
    saveConfigSection("botAutoFill", Config.botAutoFill);
}

function saveConfigSection(key: string, value: unknown): void {
    const filePath = path.join(configPath, "survivio-config.json");
    let localConfig: Record<string, unknown> = {};
    if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            localConfig = parsed as Record<string, unknown>;
        }
    }
    localConfig[key] = value;
    fs.writeFileSync(filePath, `${JSON.stringify(localConfig, null, 4)}\n`, "utf8");
}

export function saveAnnouncementConfig(): void {
    const filePath = path.join(configPath, "survivio-config.json");
    let localConfig: Record<string, unknown> = {};

    if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            localConfig = parsed as Record<string, unknown>;
        }
    }

    localConfig.announcement = Config.announcement;
    fs.writeFileSync(filePath, `${JSON.stringify(localConfig, null, 4)}\n`, "utf8");
}

export function saveModeConfig(): void {
    const filePath = path.join(configPath, "survivio-config.json");
    let localConfig: Record<string, unknown> = {};

    if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            localConfig = parsed as Record<string, unknown>;
        }
    }

    localConfig.modes = Config.modes;
    fs.writeFileSync(filePath, `${JSON.stringify(localConfig, null, 4)}\n`, "utf8");
}

export function saveDuelConfig(): void {
    const filePath = path.join(configPath, "survivio-config.json");
    let localConfig: Record<string, unknown> = {};

    if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            localConfig = parsed as Record<string, unknown>;
        }
    }

    localConfig.duel = Config.duel;
    fs.writeFileSync(filePath, `${JSON.stringify(localConfig, null, 4)}\n`, "utf8");
}

type DeepPartial<T> = T extends object
    ? {
          [P in keyof T]?: DeepPartial<T[P]>;
      }
    : T;

interface ServerConfig {
    host: string;
    port: number;

    /**
     * HTTPS/SSL options. Not used if running locally or with nginx.
     */
    ssl?: {
        keyFile: string;
        certFile: string;
    };
}

export interface ConfigType {
    devServer: ServerConfig;

    apiServer: ServerConfig;
    gameServer: ServerConfig & {
        apiServerUrl: string;
    };
    /**
     * API key used for game server and API server to communicate
     */
    apiKey: string;

    /**
     * Built-in game administration dashboard.
     * Production deployments should keep this disabled until a strong token is set.
     */
    admin: {
        enabled: boolean;
        sessionHours: number;
        credentialFile: string;
    };

    botAutoFill: BotAutoFillConfig;

    network: {
        ipv6: boolean;
        ipv6Host: string;
    };

    duel: {
        weapons: [string, string];
        adrenalineEnabled: boolean;
        boost: number;
        helmetLevel: DuelArmorLevel;
        chestLevel: DuelArmorLevel;
        throwables: DuelThrowables;
        aiEnabled: boolean;
        aiDifficulty: DuelAiDifficulty;
    };

    announcement: AnnouncementConfig;

    regions: Record<
        string,
        {
            https: boolean;
            address: string;
            l10n: string;
        }
    >;

    thisRegion: string;

    modes: ModeConfig[];

    /**
     * Server tick rate
     */
    gameTps: number;
    netSyncTps: number;

    /**
     * If games should all run in the same process
     * Or spawn a new process for each game
     * Defaults to single in development and multi in production
     */
    processMode: "single" | "multi";

    /**
     * Server logging
     */
    perfLogging: {
        enabled: boolean;
        /**
         * Seconds between each game performance log
         */
        time: number;
    };

    rateLimitsEnabled: boolean;

    client: {
        // adin play IDs
        AIP_ID: string | undefined;
        AIP_PLACEMENT_ID: string | undefined;
        theme: "main" | "easter" | "halloween" | "faction" | "snow" | "spring";
    };

    debug: {
        spawnMode: "default" | "fixed";
        // spawn pos for fixed, defaults to map center if not set
        spawnPos?: Vec2;
    };

    /**
     * Game config overrides
     * @NOTE don't modify values used by client since this only applies to server
     */
    gameConfig: DeepPartial<typeof GameConfig>;
}
