import { GameConfig, TeamMode } from "../../../shared/gameConfig";
import * as net from "../../../shared/net/net";
import { v2 } from "../../../shared/utils/v2";
import { Config } from "../config";
import { Logger } from "../utils/logger";
import type { ServerGameConfig } from "./gameManager";
import { GameModeManager } from "./gameModeManager";
import { ProcessMsgType, type UpdateDataMsg } from "./gameProcessManager";
import { Grid } from "./grid";
import { GameMap } from "./map";
import { AirdropBarn } from "./objects/airdrop";
import { BulletBarn } from "./objects/bullet";
import { DeadBodyBarn } from "./objects/deadBody";
import { DecalBarn } from "./objects/decal";
import { ExplosionBarn } from "./objects/explosion";
import { type GameObject, ObjectRegister } from "./objects/gameObject";
import { Gas } from "./objects/gas";
import { LootBarn } from "./objects/loot";
import { PlaneBarn } from "./objects/plane";
import { PlayerBarn } from "./objects/player";
import { ProjectileBarn } from "./objects/projectile";
import { SmokeBarn } from "./objects/smoke";
import { PluginManager } from "./pluginManager";
import { shouldCloseUnwatchedBotRoom } from "./roomLifecycle";

export interface GroupData {
    hash: string;
    autoFill: boolean;
}

export interface JoinTokenData {
    autoFill: boolean;
    playerCount: number;
    avaliableUses: number;
    expiresAt: number;
    groupHashToJoin: string;
    spectator: boolean;
    serverBot: boolean;
    /** Optional forced faction assignment for each use of a server-bot token. */
    serverBotTeamIds?: number[];
}

interface ArenaMatch {
    currentRound: number;
    totalRounds: number;
    resetDelay: number;
    resetTicker: number;
    transition: boolean;
    scores: Map<number, number>;
}

export class Game {
    started = false;
    stopped = false;
    allowJoin = true;
    over = false;
    startedTime = 0;
    id: string;
    teamMode: TeamMode;
    mapName: string;
    isTeamMode: boolean;
    config: ServerGameConfig;
    pluginManager = new PluginManager(this);
    modeManager: GameModeManager;
    arenaMatch?: ArenaMatch;
    private arenaRoundEpoch = 0;
    private readonly arenaRoundTimeouts = new Set<NodeJS.Timeout>();
    private joinTokenCleanupTicker = 0;
    private hadConnectedHuman = false;
    private botOnlySince = 0;

    grid: Grid<GameObject>;
    objectRegister: ObjectRegister;

    joinTokens = new Map<string, JoinTokenData>();

    get aliveCount(): number {
        return this.playerBarn.livingPlayers.length;
    }

    get duelAdrenalineEnabled(): boolean | undefined {
        return this.mapName === "duel"
            ? this.config.duelAdrenalineEnabled !== false
            : undefined;
    }

    get trueAliveCount(): number {
        return this.playerBarn.livingPlayers.filter((p) => !p.disconnected).length;
    }

    /** Connected contestants, including dead players, but excluding observers. */
    get connectedCount(): number {
        return this.playerBarn.players.filter(
            (player) => !player.disconnected && !player.spectatorOnly,
        ).length;
    }

    /** Connected real contestants, including dead players but excluding spectator-only clients. */
    get humanPlayerCount(): number {
        return this.playerBarn.players.filter(
            (player) =>
                !player.disconnected && !player.spectatorOnly && !player.serverBot,
        ).length;
    }

    /** Connected server-controlled AI contestants. */
    get aiPlayerCount(): number {
        return this.playerBarn.players.filter(
            (player) =>
                !player.disconnected && !player.spectatorOnly && player.serverBot,
        ).length;
    }

    /** Connected spectator-only clients. */
    get spectatorCount(): number {
        return this.playerBarn.players.filter(
            (player) => !player.disconnected && player.spectatorOnly,
        ).length;
    }

    /** Bots launched by this server's room auto-fill controller. */
    get serverBotCount(): number {
        return this.playerBarn.players.filter(
            (player) =>
                !player.disconnected && !player.spectatorOnly && player.serverBot,
        ).length;
    }

    /** Connected real players, including dead viewers and spectator-only clients. */
    get connectedHumanCount(): number {
        return this.playerBarn.players.filter(
            (player) => !player.disconnected && !player.serverBot,
        ).length;
    }

    /** Connected server bots, including a bot that has already died but not disconnected. */
    get connectedServerBotCount(): number {
        return this.playerBarn.players.filter(
            (player) => !player.disconnected && player.serverBot,
        ).length;
    }

    /** Connected auto-fill bots in each faction, indexed by teamId - 1. */
    get serverBotTeamCounts(): number[] {
        if (!this.map.factionMode) return [];

        const factionCount = Number(this.map.mapDef.gameMode.factions ?? 2);
        const counts = Array.from({ length: factionCount }, () => 0);
        for (const player of this.playerBarn.players) {
            if (
                player.disconnected ||
                player.spectatorOnly ||
                !player.serverBot ||
                player.teamId < 1 ||
                player.teamId > factionCount
            ) {
                continue;
            }
            counts[player.teamId - 1] += 1;
        }
        return counts;
    }

    /** Unused, non-expired contestant slots reserved by normal player tokens. */
    get reservedHumanCount(): number {
        const now = Date.now();
        let count = 0;
        for (const token of this.joinTokens.values()) {
            if (
                !token.spectator &&
                !token.serverBot &&
                token.expiresAt >= now &&
                token.avaliableUses > 0
            ) {
                count += token.avaliableUses;
            }
        }
        return count;
    }

    get privateGame(): boolean {
        return Boolean(this.config.privateGame);
    }

    /**
     * All msgs created this tick that will be sent to all players
     * cached in a single stream
     */
    msgsToSend = new net.MsgStream(new ArrayBuffer(4096));

    playerBarn = new PlayerBarn(this);
    lootBarn = new LootBarn(this);
    deadBodyBarn = new DeadBodyBarn(this);
    decalBarn = new DecalBarn(this);
    projectileBarn = new ProjectileBarn(this);
    bulletBarn = new BulletBarn(this);
    smokeBarn = new SmokeBarn(this);
    airdropBarn = new AirdropBarn(this);

    explosionBarn = new ExplosionBarn(this);
    planeBarn = new PlaneBarn(this);

    map: GameMap;
    gas: Gas;

    now!: number;

    perfTicker = 0;
    tickTimes: number[] = [];

    logger: Logger;

    start = Date.now();

    constructor(
        id: string,
        config: ServerGameConfig,
        readonly sendSocketMsg: (id: string, data: ArrayBuffer) => void,
        readonly closeSocket: (id: string) => void,
        readonly sendData?: (data: UpdateDataMsg) => void,
    ) {
        this.id = id;
        this.logger = new Logger(`Game #${this.id.substring(0, 4)}`);
        this.logger.log("Creating");

        this.config = config;

        this.teamMode = config.teamMode;
        this.mapName = config.mapName;
        this.isTeamMode = this.teamMode !== TeamMode.Solo;

        this.map = new GameMap(this);
        const arenaRounds = this.map.mapDef.arena?.rounds;
        if (arenaRounds) {
            this.arenaMatch = {
                currentRound: 1,
                totalRounds: arenaRounds.total,
                resetDelay: arenaRounds.resetDelay,
                resetTicker: 0,
                transition: false,
                scores: new Map(),
            };
        }
        this.grid = new Grid(this.map.width, this.map.height);
        this.objectRegister = new ObjectRegister(this.grid);

        this.gas = new Gas(this);

        this.modeManager = new GameModeManager(this);

        if (this.map.factionMode) {
            for (let i = 1; i <= this.map.mapDef.gameMode.factions!; i++) {
                this.playerBarn.addTeam(i);
            }
        }
    }

    async init() {
        await this.pluginManager.loadPlugins();
        this.pluginManager.emit("gameCreated", this);
        this.map.init();

        this.allowJoin = true;
        this.logger.log(`Created in ${Date.now() - this.start} ms`);

        this.updateData();
    }

    update(): void {
        const now = Date.now();
        if (!this.now) this.now = now;
        const dt = (now - this.now) / 1000;
        this.now = now;

        this.joinTokenCleanupTicker += dt;
        if (this.joinTokenCleanupTicker >= 1) {
            this.joinTokenCleanupTicker = 0;
            let removedExpiredToken = false;
            for (const [tokenId, token] of this.joinTokens) {
                if (token.avaliableUses <= 0 || token.expiresAt < now) {
                    this.joinTokens.delete(tokenId);
                    removedExpiredToken = true;
                }
            }
            if (removedExpiredToken) this.updateData();
        }

        this.updateArenaMatch(dt);

        if (this.started) this.startedTime += dt;

        //
        // Update modules
        //
        this.gas.update(dt);
        this.playerBarn.update(dt);
        this.map.update();
        this.lootBarn.update(dt);
        this.bulletBarn.update(dt);
        this.projectileBarn.update(dt);
        this.explosionBarn.update();
        this.smokeBarn.update(dt);
        this.airdropBarn.update(dt);
        this.deadBodyBarn.update(dt);
        this.decalBarn.update(dt);
        this.planeBarn.update(dt);

        this.updateBotOnlyShutdown(now);
        if (this.stopped) return;

        if (Config.perfLogging.enabled) {
            // Record performance and start the next tick
            // THIS TICK COUNTER IS WORKING CORRECTLY!
            // It measures the time it takes to calculate a tick, not the time between ticks.
            const tickTime = Date.now() - this.now;
            this.tickTimes.push(tickTime);

            this.perfTicker += dt;
            if (this.perfTicker >= Config.perfLogging.time) {
                this.perfTicker = 0;
                const mspt =
                    this.tickTimes.reduce((a, b) => a + b) / this.tickTimes.length;

                this.logger.log(
                    `Avg ms/tick: ${mspt.toFixed(2)} | Load: ${((mspt / (1000 / Config.gameTps)) * 100).toFixed(1)}%`,
                );
                this.tickTimes = [];
            }
        }
    }

    private updateBotOnlyShutdown(now: number): void {
        const connectedHumans = this.connectedHumanCount;
        if (connectedHumans > 0) {
            this.hadConnectedHuman = true;
            this.botOnlySince = 0;
            return;
        }

        const shouldClose = shouldCloseUnwatchedBotRoom({
            mapName: this.mapName,
            hadConnectedHuman: this.hadConnectedHuman,
            connectedHumanCount: connectedHumans,
            connectedServerBotCount: this.connectedServerBotCount,
        });
        if (!shouldClose) {
            this.botOnlySince = 0;
            return;
        }

        if (!this.botOnlySince) {
            this.botOnlySince = now;
            return;
        }
        // A short grace period avoids terminating the room during a transient
        // reconnect, while still releasing bot processes promptly.
        if (now - this.botOnlySince < 2500) return;
        this.logger.log("No human player or viewer remains; closing bot-only room");
        this.stop();
    }

    netSync() {
        // serialize objects and send msgs
        this.objectRegister.serializeObjs();
        this.playerBarn.sendMsgs();

        //
        // reset stuff
        //
        this.playerBarn.flush();
        this.bulletBarn.flush();
        this.airdropBarn.flush();
        this.objectRegister.flush();
        this.explosionBarn.flush();
        this.gas.flush();
        this.msgsToSend.stream.index = 0;
    }

    get canJoin(): boolean {
        return (
            this.aliveCount < this.map.mapDef.gameMode.maxPlayers &&
            !this.over &&
            this.gas.stage < 2
        );
    }

    get arenaPlayersLocked(): boolean {
        if (!this.map.mapDef.arena?.lockPlayersUntilFull) return false;
        return !this.started || !!this.arenaMatch?.transition || this.over;
    }

    onArenaPlayerJoined(playerId: number): void {
        if (!this.arenaMatch) return;
        this.arenaMatch.scores.set(playerId, 0);
        this.broadcastArenaRound(
            this.started ? net.ArenaRoundState.Playing : net.ArenaRoundState.Waiting,
        );
    }

    scheduleArenaRoundTimeout(callback: () => void, delayMs: number): void {
        const epoch = this.arenaRoundEpoch;
        const timeout = setTimeout(() => {
            this.arenaRoundTimeouts.delete(timeout);
            if (this.stopped) return;
            if (
                this.arenaMatch &&
                (epoch !== this.arenaRoundEpoch ||
                    this.arenaMatch.transition ||
                    this.over)
            ) {
                return;
            }
            callback();
        }, delayMs);
        this.arenaRoundTimeouts.add(timeout);
    }

    private cancelArenaRoundTimeouts(): void {
        for (const timeout of this.arenaRoundTimeouts) clearTimeout(timeout);
        this.arenaRoundTimeouts.clear();
    }

    private broadcastArenaRound(state: net.ArenaRoundState, winnerId = 0): void {
        if (!this.arenaMatch) return;
        const msg = new net.ArenaRoundMsg();
        msg.round = this.arenaMatch.currentRound;
        msg.totalRounds = this.arenaMatch.totalRounds;
        msg.state = state;
        msg.winnerId = winnerId;

        for (let i = 0; i < 2; i++) {
            const player = this.playerBarn.players[i];
            msg.playerIds[i] = player?.__id ?? 0;
            msg.scores[i] = player
                ? (this.arenaMatch.scores.get(player.__id) ?? 0)
                : 0;
        }
        this.broadcastMsg(net.MsgType.ArenaRound, msg);
    }

    handleArenaRoundDeath(victim: PlayerBarn["players"][number]): boolean {
        const match = this.arenaMatch;
        if (!match || match.transition || this.over) return false;

        const roundWinner = this.playerBarn.players.find(
            (player) => player !== victim && !player.dead && !player.disconnected,
        );
        if (!roundWinner) return false;

        match.scores.set(
            roundWinner.__id,
            (match.scores.get(roundWinner.__id) ?? 0) + 1,
        );
        match.transition = true;

        if (match.currentRound >= match.totalRounds) {
            const contestants = this.playerBarn.players.filter((player) => !player.spectatorOnly);
            const matchWinner = contestants.reduce((best, player) =>
                (match.scores.get(player.__id) ?? 0) >
                (match.scores.get(best.__id) ?? 0)
                    ? player
                    : best,
            );

            this.broadcastArenaRound(net.ArenaRoundState.MatchOver, matchWinner.__id);
            for (const player of this.playerBarn.players) {
                player.addGameOverMsg(matchWinner.teamId);
            }
            this.over = true;
            this.updateData();
            setTimeout(() => this.stop(), 750);
        } else {
            match.resetTicker = match.resetDelay;
            this.broadcastArenaRound(net.ArenaRoundState.RoundOver, roundWinner.__id);
        }

        return true;
    }

    private updateArenaMatch(dt: number): void {
        const match = this.arenaMatch;
        if (!match?.transition || this.over) return;

        match.resetTicker -= dt;
        if (match.resetTicker > 0) return;

        this.cancelArenaRoundTimeouts();
        this.arenaRoundEpoch++;
        this.bulletBarn.clearForArenaRound();
        this.projectileBarn.clearForArenaRound();
        this.explosionBarn.clearForArenaRound();
        this.smokeBarn.clearForArenaRound();
        this.deadBodyBarn.clearForArenaRound();
        this.decalBarn.clearForArenaRound();
        this.planeBarn.clearForArenaRound();
        this.map.resetArenaObstacles();
        this.lootBarn.clear();
        this.gas.resetForArenaRound();

        const spawns = this.map.mapDef.arena!.playerSpawns;
        const spectators = this.playerBarn.players.filter((player) => player.spectatorOnly);
        const contestants = this.playerBarn.players.filter((player) => !player.spectatorOnly);
        this.playerBarn.livingPlayers.length = 0;
        for (let i = 0; i < contestants.length; i++) {
            const player = contestants[i];
            const spawn = v2.mulElems(
                spawns[Math.min(i, spawns.length - 1)],
                v2.create(this.map.width, this.map.height),
            );
            player.resetForArenaRound(spawn);
            if (!player.disconnected) this.playerBarn.livingPlayers.push(player);
        }
        const firstLiving = this.playerBarn.livingPlayers.find((player) => !player.disconnected);
        for (const spectator of spectators) {
            spectator.dead = true;
            spectator.health = 0;
            spectator.spectating = firstLiving;
        }

        this.playerBarn.aliveCountDirty = true;
        match.currentRound++;
        match.transition = false;
        this.broadcastArenaRound(net.ArenaRoundState.Playing);
        this.updateData();
    }

    deserializeMsg(buff: ArrayBuffer): {
        type: net.MsgType;
        msg: net.AbstractMsg | undefined;
    } {
        const msgStream = new net.MsgStream(buff);
        const stream = msgStream.stream;

        const type = msgStream.deserializeMsgType();

        let msg:
            | net.JoinMsg
            | net.InputMsg
            | net.EmoteMsg
            | net.DropItemMsg
            | net.SpectateMsg
            | net.PerkModeRoleSelectMsg
            | undefined = undefined;

        switch (type) {
            case net.MsgType.Join: {
                msg = new net.JoinMsg();
                msg.deserialize(stream);
                break;
            }
            case net.MsgType.Input: {
                msg = new net.InputMsg();
                msg.deserialize(stream);
                break;
            }
            case net.MsgType.Emote:
                msg = new net.EmoteMsg();
                msg.deserialize(stream);
                break;
            case net.MsgType.DropItem:
                msg = new net.DropItemMsg();
                msg.deserialize(stream);
                break;
            case net.MsgType.Spectate:
                msg = new net.SpectateMsg();
                msg.deserialize(stream);
                break;
            case net.MsgType.PerkModeRoleSelect:
                msg = new net.PerkModeRoleSelectMsg();
                msg.deserialize(stream);
                break;
        }

        return {
            type,
            msg,
        };
    }

    handleMsg(buff: ArrayBuffer | Buffer, socketId: string): void {
        if (!(buff instanceof ArrayBuffer)) return;

        const player = this.playerBarn.socketIdToPlayer.get(socketId);

        let msg: net.AbstractMsg | undefined = undefined;
        let type = net.MsgType.None;

        try {
            const deserialized = this.deserializeMsg(buff);
            msg = deserialized.msg;
            type = deserialized.type;
        } catch (err) {
            this.logger.warn("Failed to deserialize msg: ");
            console.error(err);
            return;
        }

        if (!msg) return;

        if (type === net.MsgType.Join && !player) {
            this.playerBarn.addPlayer(socketId, msg as net.JoinMsg);
            return;
        }

        if (!player) {
            this.closeSocket(socketId);
            return;
        }

        switch (type) {
            case net.MsgType.Input: {
                player.handleInput(msg as net.InputMsg);
                break;
            }
            case net.MsgType.Emote: {
                player.emoteFromMsg(msg as net.EmoteMsg);
                break;
            }
            case net.MsgType.DropItem: {
                player.dropItem(msg as net.DropItemMsg);
                break;
            }
            case net.MsgType.Spectate: {
                player.spectate(msg as net.SpectateMsg);
                break;
            }
            case net.MsgType.PerkModeRoleSelect: {
                const role = (msg as net.PerkModeRoleSelectMsg).role;

                player.promoteToRole(role);
                
                switch (role) {
                    case "scout": {
                        player.setOutfit("outfitScout");
                        break;
                    }
                    case "sniper": {
                        player.setOutfit("outfitSniper");
                        break;
                    }
                    case "healer": {
                        player.setOutfit("outfitMedic");
                        break;
                    }
                    case "demo": {
                        player.setOutfit("outfitDemo");
                        break;
                    }
                    case "assault": {
                        player.setOutfit("outfitAssault");
                        break;
                    }
                    case "tank": {
                        player.setOutfit("outfitTank");
                        break;
                    }
                }
                
                break;
            }
        }
    }

    handleSocketClose(socketId: string): void {
        const player = this.playerBarn.socketIdToPlayer.get(socketId);
        if (!player) return;

        this.logger.log(`"${player.name}" left`);

        player.disconnected = true;
        player.reassignSpectators();
        player.group?.checkPlayers();
        player.spectating = undefined;
        player.dir = v2.create(0, 0);

        player.setPartDirty();

        // If you remove the faction mode condition, it will bug the map because it will make the players who left have their own role while they are not alive, and also, invincible and invisible.
        if (player.timeAlive < GameConfig.player.minActiveTime && !this.playerBarn.socketIdToPlayer.get(socketId)?.game.map.factionMode) {
            player.game.playerBarn.removePlayer(player);
        } else {
            this.updateData();
        }
    }

    broadcastMsg(type: net.MsgType, msg: net.Msg) {
        this.msgsToSend.serializeMsg(type, msg);
    }

    checkGameOver(): void {
        if (this.over) return;
        const didGameEnd: boolean = this.modeManager.handleGameEnd();
        if (didGameEnd) {
            this.over = true;
            this.updateData();
            setTimeout(() => {
                this.stop();
            }, 750);
        }
    }

    addJoinToken(
        id: string,
        autoFill: boolean,
        playerCount: number,
        expiresInMs = 15000,
        spectator = false,
        serverBot = false,
        serverBotTeamIds?: readonly number[],
    ) {
        const factionCount = Number(this.map.mapDef.gameMode.factions ?? 0);
        const normalizedServerBotTeamIds =
            serverBot && factionCount > 0 && serverBotTeamIds
                ? serverBotTeamIds
                      .slice(0, Math.max(1, playerCount))
                      .filter((teamId) => teamId >= 1 && teamId <= factionCount)
                : undefined;
        this.joinTokens.set(id, {
            autoFill,
            playerCount,
            avaliableUses: playerCount,
            expiresAt: Date.now() + expiresInMs,
            groupHashToJoin: "",
            spectator,
            serverBot,
            serverBotTeamIds:
                normalizedServerBotTeamIds && normalizedServerBotTeamIds.length > 0
                    ? [...normalizedServerBotTeamIds]
                    : undefined,
        });
        this.updateData();
    }

    updateData() {
        this.sendData?.({
            type: ProcessMsgType.UpdateData,
            id: this.id,
            teamMode: this.teamMode,
            mapName: this.mapName,
            canJoin: this.canJoin,
            aliveCount: this.aliveCount,
            connectedCount: this.connectedCount,
            humanPlayerCount: this.humanPlayerCount,
            aiPlayerCount: this.aiPlayerCount,
            spectatorCount: this.spectatorCount,
            serverBotCount: this.serverBotCount,
            serverBotTeamCounts: this.serverBotTeamCounts,
            reservedHumanCount: this.reservedHumanCount,
            startedTime: this.startedTime,
            stopped: this.stopped,
            privateGame: this.privateGame,
            duelAdrenalineEnabled: this.duelAdrenalineEnabled,
        });
    }

    stop(): void {
        if (this.stopped) return;
        this.stopped = true;
        this.cancelArenaRoundTimeouts();
        this.allowJoin = false;
        for (const player of this.playerBarn.players) {
            if (!player.disconnected) {
                this.closeSocket(player.socketId);
            }
        }
        this.logger.log("Game Ended");
        this.updateData();
    }
}
