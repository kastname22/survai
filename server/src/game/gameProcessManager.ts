import { type ChildProcess, fork } from "child_process";
import { randomBytes } from "crypto";
import type { WebSocket } from "uWebSockets.js";
import { type MapDef, MapDefs } from "../../../shared/defs/mapDefs";
import type { TeamMode } from "../../../shared/gameConfig";
import { Config } from "../config";
import type { FindGameBody, GameSocketData } from "../gameServer";
import { Logger } from "../utils/logger";
import type {
    FindGameResponse,
    GameData,
    GameManager,
    ServerGameConfig,
} from "./gameManager";
import { createServerGameConfig } from "./gameManager";

let path: string;
let args: string[];
if (process.env.NODE_ENV === "production") {
    path = "dist/server/src/game/gameProcess.js";
    args = ["--enable-source-maps"];
} else {
    path = "src/game/gameProcess.ts";
    args = [];
}

export enum ProcessMsgType {
    Create,
    Created,
    KeepAlive,
    UpdateData,
    AddJoinToken,
    SocketMsg,
    SocketClose,
}

export interface CreateGameMsg {
    type: ProcessMsgType.Create;
    config: ServerGameConfig;
    id: string;
}

export interface GameCreatedMsg {
    type: ProcessMsgType.Created;
}

export interface KeepAliveMsg {
    type: ProcessMsgType.KeepAlive;
}

export interface UpdateDataMsg extends GameData {
    type: ProcessMsgType.UpdateData;
}

export interface AddJoinTokenMsg {
    type: ProcessMsgType.AddJoinToken;
    token: string;
    autoFill: boolean;
    playerCount: number;
    expiresInMs?: number;
    spectator?: boolean;
    serverBot?: boolean;
    serverBotTeamIds?: readonly number[];
}

/**
 * Used for server to send websocket msgs to game
 * And game to send websocket msgs to clients
 * msgs is an array to batch all msgs created in the same game net tick
 * into the same send call
 */
export interface SocketMsgsMsg {
    type: ProcessMsgType.SocketMsg;
    msgs: Array<{
        socketId: string;
        data: ArrayBuffer;
    }>;
}

/**
 * Sent by the server to the game when the socket is closed
 * Or by the game to the server when the game wants to close the socket
 */
export interface SocketCloseMsg {
    type: ProcessMsgType.SocketClose;
    socketId: string;
}

export type ProcessMsg =
    | CreateGameMsg
    | GameCreatedMsg
    | KeepAliveMsg
    | UpdateDataMsg
    | AddJoinTokenMsg
    | SocketMsgsMsg
    | SocketCloseMsg;

class GameProcess implements GameData {
    process: ChildProcess;

    canJoin = true;
    teamMode: TeamMode = 1;
    mapName = "";
    id = "";
    aliveCount = 0;
    connectedCount = 0;
    humanPlayerCount = 0;
    aiPlayerCount = 0;
    spectatorCount = 0;
    serverBotCount = 0;
    serverBotTeamCounts: number[] = [];
    reservedHumanCount = 0;
    startedTime = 0;
    stopped = true;
    duelAdrenalineEnabled?: boolean;

    manager: GameProcessManager;

    onCreatedCbs: Array<(_proc: typeof this) => void> = [];

    lastMsgTime = Date.now();

    stoppedTime = Date.now();

    avaliableSlots = 0;

    privateGame = false;

    constructor(manager: GameProcessManager, id: string, config: ServerGameConfig) {
        this.manager = manager;
        this.process = fork(path, args, {
            serialization: "advanced",
        });

        this.process.on("message", (msg: ProcessMsg) => {
            if (msg.type) {
                this.lastMsgTime = Date.now();
            }

            switch (msg.type) {
                case ProcessMsgType.Created:
                    for (const cb of this.onCreatedCbs) {
                        cb(this);
                    }
                    this.stopped = false;
                    this.onCreatedCbs.length = 0;
                    break;
                case ProcessMsgType.UpdateData:
                    this.canJoin = msg.canJoin;
                    this.teamMode = msg.teamMode;
                    this.mapName = msg.mapName;
                    if (this.id !== msg.id) {
                        this.manager.processById.delete(this.id);
                        this.id = msg.id;
                        this.manager.processById.set(this.id, this);
                    }
                    this.aliveCount = msg.aliveCount;
                    this.connectedCount = msg.connectedCount;
                    this.humanPlayerCount = msg.humanPlayerCount;
                    this.aiPlayerCount = msg.aiPlayerCount;
                    this.spectatorCount = msg.spectatorCount;
                    this.serverBotCount = msg.serverBotCount;
                    this.serverBotTeamCounts = [...msg.serverBotTeamCounts];
                    this.reservedHumanCount = msg.reservedHumanCount;
                    this.startedTime = msg.startedTime;
                    this.stopped = msg.stopped;
                    this.privateGame = msg.privateGame;
                    this.duelAdrenalineEnabled = msg.duelAdrenalineEnabled;
                    if (this.stopped) {
                        this.stoppedTime = Date.now();
                    }
                    break;
                case ProcessMsgType.SocketMsg:
                    for (let i = 0; i < msg.msgs.length; i++) {
                        const socketMsg = msg.msgs[i];
                        const socket = this.manager.sockets.get(socketMsg.socketId);

                        if (!socket) continue;
                        if (socket.getUserData().closed) continue;
                        socket.send(socketMsg.data, true, false);
                    }
                    break;
                case ProcessMsgType.SocketClose:
                    const socket = this.manager.sockets.get(msg.socketId);
                    if (socket && !socket.getUserData().closed) {
                        socket.close();
                    }
                    break;
            }
        });

        this.create(id, config);
    }

    send(msg: ProcessMsg) {
        if (this.process.killed || !this.process.channel) return;
        this.process.send(msg);
    }

    create(id: string, config: ServerGameConfig) {
        this.send({
            type: ProcessMsgType.Create,
            id,
            config,
        });
        this.id = id;
        this.teamMode = config.teamMode;
        this.mapName = config.mapName;
        this.aliveCount = 0;
        this.connectedCount = 0;
        this.humanPlayerCount = 0;
        this.aiPlayerCount = 0;
        this.spectatorCount = 0;
        this.serverBotCount = 0;
        this.serverBotTeamCounts = [];
        this.reservedHumanCount = 0;
        this.privateGame = Boolean(config.privateGame);
        this.duelAdrenalineEnabled = config.duelAdrenalineEnabled;

        const mapDef = MapDefs[this.mapName as keyof typeof MapDefs] as MapDef;
        this.avaliableSlots = mapDef.gameMode.maxPlayers;
    }

    addJoinToken(
        token: string,
        autoFill: boolean,
        playerCount: number,
        expiresInMs?: number,
        spectator = false,
        serverBot = false,
        serverBotTeamIds?: readonly number[],
    ) {
        this.send({
            type: ProcessMsgType.AddJoinToken,
            token,
            autoFill,
            playerCount,
            expiresInMs,
            spectator,
            serverBot,
            serverBotTeamIds,
        });
        if (!spectator) this.avaliableSlots = Math.max(0, this.avaliableSlots - Math.max(1, playerCount));
    }

    handleMsg(data: ArrayBuffer, socketId: string) {
        this.send({
            type: ProcessMsgType.SocketMsg,
            msgs: [
                {
                    socketId,
                    data,
                },
            ],
        });
    }

    handleSocketClose(socketId: string) {
        this.send({
            type: ProcessMsgType.SocketClose,
            socketId,
        });
    }
}

/**
 * Game manager that runs all game in the same process
 * Used for dev server
 */
export class GameProcessManager implements GameManager {
    readonly sockets = new Map<string, WebSocket<GameSocketData>>();

    readonly processById = new Map<string, GameProcess>();
    readonly processes: GameProcess[] = [];

    readonly logger = new Logger("Game Process Manager");

    constructor() {
        this.newGame(Config.modes[0]);

        process.on("beforeExit", () => {
            for (const gameProc of this.processes) {
                gameProc.process.kill();
            }
        });

        setInterval(() => {
            for (const gameProc of this.processes) {
                gameProc.send({
                    type: ProcessMsgType.KeepAlive,
                });

                if (Date.now() - gameProc.lastMsgTime > 10000) {
                    this.logger.log(
                        `Game ${gameProc.id} did not send a message in more 10 seconds, killing`,
                    );
                    this.killProcess(gameProc);
                } else if (
                    gameProc.stopped &&
                    Date.now() - gameProc.stoppedTime > 60000
                ) {
                    this.logger.log(
                        `Game ${gameProc.id} stopped more than a minute ago, killing`,
                    );
                    this.killProcess(gameProc);
                }
            }
        }, 5000);
    }

    getPlayerCount(): number {
        return this.processes.reduce((a, b) => {
            return a + b.aliveCount;
        }, 0);
    }

    async newGame(config: ServerGameConfig): Promise<GameProcess> {
        let gameProc: GameProcess | undefined;

        for (let i = 0; i < this.processes.length; i++) {
            const p = this.processes[i];
            if (p.stopped) {
                gameProc = p;
                break;
            }
        }

        const id = randomBytes(20).toString("hex");
        if (!gameProc) {
            gameProc = new GameProcess(this, id, config);

            this.processes.push(gameProc);

            gameProc.process.on("exit", () => {
                this.killProcess(gameProc!);
            });
            gameProc.process.on("close", () => {
                this.killProcess(gameProc!);
            });
            gameProc.process.on("disconnect", () => {
                this.killProcess(gameProc!);
            });
        } else {
            this.processById.delete(gameProc.id);
            gameProc.create(id, config);
        }

        this.processById.set(id, gameProc);

        return gameProc;
    }

    commitProcessGenocide() {
        for (const proc of this.processes) {
            this.killProcess(proc);
        }
    }

    killProcess(gameProc: GameProcess): void {
        for (const [, socket] of this.sockets) {
            const data = socket.getUserData();
            if (data.closed) continue;
            if (data.gameId !== gameProc.id) continue;
            socket.close();
        }

        // send SIGTERM, if still hasn't terminated after 5 seconds, send SIGKILL >:3
        gameProc.process.kill();
        setTimeout(() => {
            if (!gameProc.process.killed) {
                gameProc.process.kill("SIGKILL");
            }
        }, 5000);

        const idx = this.processes.indexOf(gameProc);
        if (idx !== -1) {
            this.processes.splice(idx, 1);
        }
        this.processById.delete(gameProc.id);
    }

    getById(id: string): GameData | undefined {
        return this.processById.get(id);
    }

    listGames(): GameData[] {
        return [...this.processes];
    }

    createGame(config: ServerGameConfig): Promise<GameData> {
        return this.newGame(config);
    }

    async createGameWithJoinTokens(
        config: ServerGameConfig,
        count: number,
        expiresInMs: number,
    ): Promise<FindGameResponse[]> {
        const game = await this.newGame(config);
        if (game.stopped) {
            await new Promise<void>((resolve) => {
                game.onCreatedCbs.push(() => resolve());
            });
        }
        return Array.from({ length: count }, () => {
            const token = randomBytes(20).toString("hex");
            game.addJoinToken(token, false, 1, expiresInMs);
            return { gameId: game.id, data: token };
        });
    }

    async createJoinToken(
        gameId: string,
        expiresInMs: number,
        spectator = false,
        playerCount = 1,
        autoFill = false,
        serverBot = false,
        serverBotTeamIds?: readonly number[],
    ): Promise<FindGameResponse> {
        const game = this.processById.get(gameId);
        if (!game || game.stopped) throw new Error("Game not found");
        const token = randomBytes(20).toString("hex");
        game.addJoinToken(
            token,
            autoFill,
            Math.max(1, playerCount),
            expiresInMs,
            spectator,
            serverBot,
            serverBotTeamIds,
        );
        return { gameId: game.id, data: token };
    }

    stopGame(id: string): boolean {
        const gameProc = this.processById.get(id);
        if (!gameProc) return false;
        this.killProcess(gameProc);
        return true;
    }

    async findGame(body: FindGameBody): Promise<FindGameResponse> {
        const mode = Config.modes[body.gameModeIdx];

        let game = this.processes
            .filter((proc) => {
                return (
                    proc.canJoin &&
                    !proc.privateGame &&
                    proc.avaliableSlots > 0 &&
                    proc.teamMode === mode.teamMode &&
                    proc.mapName === mode.mapName
                );
            })
            .sort((a, b) => {
                return a.startedTime - b.startedTime;
            })[0];

        const joinToken = randomBytes(20).toString("hex");

        if (!game) {
            game = await this.newGame(createServerGameConfig(mode));
        }

        // if the game is not running
        // wait for it to be created to send the find game response
        if (game.stopped) {
            return new Promise((resolve) => {
                game.onCreatedCbs.push((game) => {
                    game.addJoinToken(joinToken, body.autoFill, body.playerCount);
                    resolve({
                        gameId: game.id,
                        data: joinToken,
                    });
                });
            });
        }

        game.addJoinToken(joinToken, body.autoFill, body.playerCount);

        return {
            gameId: game.id,
            data: joinToken,
        };
    }

    onOpen(socketId: string, socket: WebSocket<GameSocketData>): void {
        const data = socket.getUserData();
        const proc = this.processById.get(data.gameId);
        if (proc === undefined) {
            socket.close();
            return;
        }
        this.sockets.set(socketId, socket);
    }

    onMsg(socketId: string, msg: ArrayBuffer): void {
        const data = this.sockets.get(socketId)?.getUserData();
        if (!data) return;
        this.processById.get(data.gameId)?.handleMsg(msg, socketId);
    }

    onClose(socketId: string) {
        const data = this.sockets.get(socketId)?.getUserData();
        this.sockets.delete(socketId);
        if (!data) return;
        this.processById.get(data.gameId)?.handleSocketClose(socketId);
    }
}
