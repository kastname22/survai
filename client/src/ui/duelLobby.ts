import $ from "jquery";
import type { MatchData } from "../main";

interface DuelLobbyWeapon {
    id: string;
    name: string;
    ammo: string;
    category: string;
    categoryName: string;
    categoryOrder: number;
    image: string;
    note: string | null;
    tier: string | null;
}

interface DuelLobbyThrowable {
    id: string;
    name: string;
    originalName: string;
    image: string;
    maxCount: number;
}

interface DuelLobbyLoadout {
    weapons: [string, string];
    adrenalineEnabled: boolean;
    boost: number;
    aiEnabled: boolean;
    aiDifficulty: "normal" | "hard" | "pro";
    helmetLevel: number;
    chestLevel: number;
    throwables: Record<string, number>;
}

interface DuelLobbySnapshot {
    code: string;
    status: "waiting" | "starting" | "playing";
    isHost: boolean;
    players: Array<{ name: string; host: boolean; ai?: boolean }>;
    loadout: DuelLobbyLoadout;
    canStart: boolean;
    awaitingReturns: boolean;
    returnedCount: number;
    matchId: string | null;
    matchData: MatchData | null;
    catalog: DuelLobbyWeapon[];
    throwableCatalog: DuelLobbyThrowable[];
    updatedAt: number;
}

interface DuelLobbyResponse {
    err?: string;
    memberToken?: string;
    lobby?: DuelLobbySnapshot;
    closed?: boolean;
}

interface DuelLobbySession {
    code: string;
    memberToken: string;
}

const SESSION_KEY = "surviv-private-duel-lobby";

/** Controls the friend-invite 1v1 lobby shown over the original start menu. */
export class DuelLobby {
    private session: DuelLobbySession | null = null;
    private lobby: DuelLobbySnapshot | null = null;
    private pollTimer: number | null = null;
    private updateTimer: number | null = null;
    private requestPending = false;
    private rendering = false;
    private inMatch = false;
    private lastJoinedMatchId: string | null = null;

    private readonly modal = $("#duel-lobby-modal");
    private readonly entry = $("#duel-lobby-entry");
    private readonly room = $("#duel-lobby-room");
    private readonly error = $("#duel-lobby-error");
    private readonly codeInput = $<HTMLInputElement>("#duel-lobby-code-input");
    private readonly startButton = $<HTMLButtonElement>("#duel-lobby-start");

    constructor(
        private readonly getPlayerName: () => string,
        private readonly onMatchReady: (matchData: MatchData) => void,
    ) {}

    init(): void {
        this.restoreSession();
        this.bindEvents();

        const inviteCode = new URL(window.location.href).searchParams
            .get("duelLobby")
            ?.trim()
            .toUpperCase();
        if (inviteCode) {
            this.codeInput.val(inviteCode.slice(0, 6));
            this.open();
        } else if (this.session) {
            this.startPolling(true);
        }
    }

    open(): void {
        this.modal.prop("hidden", false);
        this.showError("");
        if (this.session) {
            this.showRoom();
            this.startPolling(true);
        } else {
            this.showEntry();
            this.codeInput.trigger("focus");
        }
    }

    isInMatch(): boolean {
        return this.inMatch;
    }

    returnAfterMatch(): void {
        if (!this.inMatch || !this.session) return;
        this.inMatch = false;
        this.modal.prop("hidden", false);
        this.showRoom();
        this.setStatus("整局已结束，正在返回大厅…");
        this.startPolling(true);
    }

    private bindEvents(): void {
        $("#duel-lobby-close").on("click", () => this.modal.prop("hidden", true));
        this.modal.on("click", (event) => {
            if (event.target === this.modal[0]) this.modal.prop("hidden", true);
        });
        $("#duel-lobby-create").on("click", () => void this.create());
        $("#duel-lobby-join").on("click", () => void this.join());
        this.codeInput.on("input", () => {
            this.codeInput.val(
                String(this.codeInput.val() ?? "")
                    .toUpperCase()
                    .replace(/[^A-Z0-9]/g, "")
                    .slice(0, 6),
            );
        });
        this.codeInput.on("keydown", (event) => {
            if (event.key === "Enter") void this.join();
        });
        $("#duel-lobby-copy-code").on("click", () => {
            if (this.lobby) void this.copyText(this.lobby.code, "房间号已复制");
        });
        $("#duel-lobby-copy-link").on("click", () => {
            if (this.lobby) void this.copyText(this.inviteUrl(this.lobby.code), "邀请链接已复制");
        });
        $("#duel-lobby-leave").on("click", () => void this.leave());
        this.startButton.on("click", () => void this.start());

        $("#duel-lobby-weapon-0, #duel-lobby-weapon-1, #duel-lobby-adrenaline-enabled, #duel-lobby-boost, #duel-lobby-ai-enabled, #duel-lobby-ai-difficulty, #duel-lobby-helmet, #duel-lobby-chest").on(
            "change input",
            () => this.scheduleLoadoutUpdate(),
        );
    }

    private async create(): Promise<void> {
        if (this.requestPending) return;
        this.requestPending = true;
        this.setEntryDisabled(true);
        this.showError("");
        try {
            const response = await this.request("create", { name: this.getPlayerName() });
            this.acceptMembership(response);
        } catch (error) {
            this.showError(this.errorText(error));
        } finally {
            this.requestPending = false;
            this.setEntryDisabled(false);
        }
    }

    private async join(): Promise<void> {
        if (this.requestPending) return;
        const code = String(this.codeInput.val() ?? "").trim().toUpperCase();
        if (code.length !== 6) {
            this.showError("请输入六位房间号");
            return;
        }
        this.requestPending = true;
        this.setEntryDisabled(true);
        this.showError("");
        try {
            const response = await this.request("join", {
                code,
                name: this.getPlayerName(),
            });
            this.acceptMembership(response);
        } catch (error) {
            this.showError(this.errorText(error));
        } finally {
            this.requestPending = false;
            this.setEntryDisabled(false);
        }
    }

    private acceptMembership(response: DuelLobbyResponse): void {
        if (!response.memberToken || !response.lobby) {
            throw new Error("大厅返回的数据不完整");
        }
        this.session = {
            code: response.lobby.code,
            memberToken: response.memberToken,
        };
        this.lobby = response.lobby;
        this.lastJoinedMatchId = null;
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(this.session));
        this.setInviteQuery(response.lobby.code);
        this.showRoom();
        this.render(response.lobby);
        this.startPolling();
    }

    private async leave(): Promise<void> {
        const session = this.session;
        this.stopPolling();
        this.clearUpdateTimer();
        if (session) {
            try {
                await this.request("leave", { ...session });
            } catch (error) {
                this.showError(this.errorText(error));
            }
        }
        this.clearMembership();
        this.showEntry();
    }

    private async start(): Promise<void> {
        if (!this.session || !this.lobby?.canStart || this.requestPending) return;
        this.requestPending = true;
        this.startButton.prop("disabled", true);
        this.setStatus("正在创建1v1对局…");
        this.showError("");
        try {
            await this.flushLoadoutUpdate();
            const response = await this.request("start", { ...this.session });
            if (response.lobby) this.render(response.lobby);
        } catch (error) {
            this.showError(this.errorText(error));
            this.startButton.prop("disabled", !this.lobby?.canStart);
        } finally {
            this.requestPending = false;
        }
    }

    private startPolling(immediate = false): void {
        this.stopPolling();
        if (!this.session || this.inMatch) return;
        const poll = async () => {
            if (!this.session || this.inMatch) return;
            try {
                const response = await this.request("status", { ...this.session });
                if (response.lobby) this.render(response.lobby);
            } catch (error) {
                this.showError(this.errorText(error));
                this.clearMembership();
                if (!this.modal.prop("hidden")) this.showEntry();
                return;
            }
            if (this.session && !this.inMatch) {
                this.pollTimer = window.setTimeout(poll, 1000);
            }
        };
        this.pollTimer = window.setTimeout(poll, immediate ? 0 : 800);
    }

    private stopPolling(): void {
        if (this.pollTimer !== null) window.clearTimeout(this.pollTimer);
        this.pollTimer = null;
    }

    private render(lobby: DuelLobbySnapshot): void {
        this.lobby = lobby;
        this.showRoom();
        this.rendering = true;
        try {
            $("#duel-lobby-code").text(lobby.code);
            this.renderPlayers(lobby);
            this.renderWeaponOptions(lobby);
            this.renderThrowables(lobby);
            $("#duel-lobby-adrenaline-enabled").prop("checked", lobby.loadout.adrenalineEnabled);
            $("#duel-lobby-boost").val(lobby.loadout.boost).prop("disabled", !lobby.loadout.adrenalineEnabled);
            $("#duel-lobby-ai-enabled").prop("checked", lobby.loadout.aiEnabled);
            $("#duel-lobby-ai-difficulty").val(lobby.loadout.aiDifficulty).prop("disabled", !lobby.loadout.aiEnabled);
            $("#duel-lobby-helmet").val(lobby.loadout.helmetLevel);
            $("#duel-lobby-chest").val(lobby.loadout.chestLevel);
            this.room.toggleClass(
                "readonly",
                !lobby.isHost || lobby.status !== "waiting" || lobby.awaitingReturns,
            );
            $("#duel-lobby-editor-note").text(
                lobby.isHost
                    ? "你可以修改，双方使用相同配置"
                    : "房主正在配置，双方使用相同装备",
            );
            $("#duel-lobby-save-state").text(
                lobby.isHost ? "修改会自动保存" : "由房主设置",
            );
            this.startButton.toggle(lobby.isHost);
            this.startButton.prop("disabled", !lobby.canStart || this.requestPending);
            this.setStatus(this.statusText(lobby));
        } finally {
            this.rendering = false;
        }
        this.handleMatch(lobby);
    }

    private renderPlayers(lobby: DuelLobbySnapshot): void {
        const players = $("#duel-lobby-players").empty();
        for (let index = 0; index < 2; index++) {
            const player = lobby.players[index];
            const card = $("<div/>", {
                class: `duel-lobby-player${player ? " filled" : ""}`,
            });
            card.append($("<div/>", { class: "duel-lobby-player-icon", text: index + 1 }));
            const copy = $("<div/>", { class: "duel-lobby-player-copy" });
            copy.append($("<strong/>", { text: player?.name ?? "等待玩家加入" }));
            copy.append(
                $("<small/>", {
                    text: player ? (player.ai ? "电脑对手" : player.host ? "房主" : "已加入") : "发送房间号或邀请链接",
                }),
            );
            card.append(copy);
            players.append(card);
        }
    }

    private renderWeaponOptions(lobby: DuelLobbySnapshot): void {
        for (let slot = 0; slot < 2; slot++) {
            const select = $<HTMLSelectElement>(`#duel-lobby-weapon-${slot}`);
            if (select.children().length !== lobby.catalog.length) {
                select.empty();
                let currentGroup = "";
                let group: JQuery<HTMLOptGroupElement> | null = null;
                for (const weapon of lobby.catalog) {
                    if (weapon.category !== currentGroup) {
                        currentGroup = weapon.category;
                        group = $("<optgroup/>", { label: weapon.categoryName });
                        select.append(group);
                    }
                    const details = [weapon.tier ? `等级 ${weapon.tier}` : "未评级", weapon.ammo]
                        .filter(Boolean)
                        .join(" · ");
                    group!.append(
                        $("<option/>", {
                            value: weapon.id,
                            text: `${weapon.name} · ${details}${weapon.note ? ` · ${weapon.note}` : ""}`,
                        }),
                    );
                }
            }
            const weaponId = lobby.loadout.weapons[slot];
            select.val(weaponId);
            const weapon = lobby.catalog.find((candidate) => candidate.id === weaponId);
            $(`#duel-lobby-weapon-image-${slot}`).attr({
                src: weapon?.image ?? "",
                alt: weapon?.name ?? "武器",
                title: weapon?.note ?? weapon?.name ?? "",
            });
        }
    }

    private renderThrowables(lobby: DuelLobbySnapshot): void {
        const wrapper = $("#duel-lobby-throwables");
        if (wrapper.children().length !== lobby.throwableCatalog.length) {
            wrapper.empty();
            for (const throwable of lobby.throwableCatalog) {
                const card = $("<div/>", {
                    class: "duel-lobby-throwable",
                    "data-throwable": throwable.id,
                });
                card.append($("<img/>", { src: throwable.image, alt: throwable.name }));
                card.append(
                    $("<div/>", { class: "duel-lobby-throwable-copy" })
                        .append($("<strong/>", { text: throwable.name }))
                        .append($("<small/>", { text: throwable.originalName })),
                );
                const stepper = $("<div/>", { class: "duel-lobby-stepper" });
                const input = $<HTMLInputElement>("<input/>", {
                    type: "number",
                    min: 0,
                    max: throwable.maxCount,
                    value: 0,
                    "aria-label": `${throwable.name}数量`,
                });
                const change = (delta: number) => {
                    const next = Math.max(
                        0,
                        Math.min(throwable.maxCount, Number(input.val() ?? 0) + delta),
                    );
                    input.val(next);
                    card.toggleClass("enabled", next > 0);
                    this.scheduleLoadoutUpdate();
                };
                stepper
                    .append($("<button/>", { type: "button", text: "−" }).on("click", () => change(-1)))
                    .append(input.on("change", () => change(0)))
                    .append($("<button/>", { type: "button", text: "+" }).on("click", () => change(1)));
                card.append(stepper);
                wrapper.append(card);
            }
        }
        for (const throwable of lobby.throwableCatalog) {
            const card = wrapper.find(`[data-throwable="${throwable.id}"]`);
            const count = lobby.loadout.throwables[throwable.id] ?? 0;
            card.find("input").val(count);
            card.toggleClass("enabled", count > 0);
        }
    }

    private scheduleLoadoutUpdate(): void {
        if (this.rendering || !this.lobby?.isHost || this.lobby.status !== "waiting") return;
        this.clearUpdateTimer();
        $("#duel-lobby-save-state").text("正在保存…");
        this.updateTimer = window.setTimeout(() => void this.updateLoadout(), 250);
    }

    private async flushLoadoutUpdate(): Promise<void> {
        if (this.updateTimer === null) return;
        this.clearUpdateTimer();
        await this.updateLoadout();
    }

    private async updateLoadout(): Promise<void> {
        if (!this.session || !this.lobby?.isHost || this.lobby.status !== "waiting") return;
        try {
            const response = await this.request("update", {
                ...this.session,
                loadout: this.readLoadout(),
            });
            if (response.lobby) this.render(response.lobby);
            $("#duel-lobby-save-state").text("已保存");
        } catch (error) {
            this.showError(this.errorText(error));
            $("#duel-lobby-save-state").text("保存失败");
        }
    }

    private readLoadout(): DuelLobbyLoadout {
        const throwables: Record<string, number> = {};
        this.lobby?.throwableCatalog.forEach((throwable) => {
            const value = Number(
                $("#duel-lobby-throwables")
                    .find(`[data-throwable="${throwable.id}"] input`)
                    .val() ?? 0,
            );
            throwables[throwable.id] = Math.max(0, Math.min(throwable.maxCount, Math.round(value)));
        });
        return {
            weapons: [
                String($("#duel-lobby-weapon-0").val()),
                String($("#duel-lobby-weapon-1").val()),
            ],
            adrenalineEnabled: $("#duel-lobby-adrenaline-enabled").prop("checked"),
            boost: Math.max(0, Math.min(100, Math.round(Number($("#duel-lobby-boost").val())))),
            aiEnabled: $("#duel-lobby-ai-enabled").prop("checked"),
            aiDifficulty: String($("#duel-lobby-ai-difficulty").val()) as "normal" | "hard" | "pro",
            helmetLevel: Number($("#duel-lobby-helmet").val()),
            chestLevel: Number($("#duel-lobby-chest").val()),
            throwables,
        };
    }

    private handleMatch(lobby: DuelLobbySnapshot): void {
        if (!lobby.matchData || !lobby.matchId || lobby.matchId === this.lastJoinedMatchId) return;
        this.lastJoinedMatchId = lobby.matchId;
        this.inMatch = true;
        this.stopPolling();
        this.modal.prop("hidden", true);
        this.onMatchReady(lobby.matchData);
    }

    private statusText(lobby: DuelLobbySnapshot): string {
        if (lobby.status === "starting") return "正在创建1v1对局…";
        if (lobby.status === "playing") return "对局已经开始";
        if (lobby.awaitingReturns) {
            return `已有 ${lobby.returnedCount}/2 名玩家确认，等待另一方返回大厅`;
        }
        if (lobby.loadout.aiEnabled && lobby.players.length >= 2) return lobby.isHost ? "AI 对手已就绪，可以开始" : "等待房主开始";
        if (lobby.players.length < 2) return "等待好友加入";
        return lobby.isHost ? "两人已到齐，可以开始" : "等待房主开始";
    }

    private setStatus(text: string): void {
        $("#duel-lobby-status").text(text);
    }

    private showEntry(): void {
        this.entry.prop("hidden", false);
        this.room.prop("hidden", true);
    }

    private showRoom(): void {
        this.entry.prop("hidden", true);
        this.room.prop("hidden", false);
    }

    private setEntryDisabled(disabled: boolean): void {
        $("#duel-lobby-create, #duel-lobby-join").prop("disabled", disabled);
    }

    private showError(message: string): void {
        this.error.text(message);
    }

    private async request(action: string, payload: Record<string, unknown>): Promise<DuelLobbyResponse> {
        const response = await fetch("/api/duel-lobby", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, ...payload }),
        });
        const data = (await response.json()) as DuelLobbyResponse;
        if (!response.ok || data.err) throw new Error(data.err || `请求失败 (${response.status})`);
        return data;
    }

    private restoreSession(): void {
        try {
            const value = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null") as DuelLobbySession | null;
            if (value?.code && value.memberToken) this.session = value;
        } catch {
            sessionStorage.removeItem(SESSION_KEY);
        }
    }

    private clearMembership(): void {
        this.stopPolling();
        this.clearUpdateTimer();
        this.session = null;
        this.lobby = null;
        this.inMatch = false;
        this.lastJoinedMatchId = null;
        sessionStorage.removeItem(SESSION_KEY);
        this.setInviteQuery(null);
    }

    private clearUpdateTimer(): void {
        if (this.updateTimer !== null) window.clearTimeout(this.updateTimer);
        this.updateTimer = null;
    }

    private setInviteQuery(code: string | null): void {
        const url = new URL(window.location.href);
        if (code) url.searchParams.set("duelLobby", code);
        else url.searchParams.delete("duelLobby");
        window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
    }

    private inviteUrl(code: string): string {
        const url = new URL(window.location.href);
        url.searchParams.set("duelLobby", code);
        url.hash = "";
        return url.toString();
    }

    private async copyText(value: string, successMessage: string): Promise<void> {
        try {
            await navigator.clipboard.writeText(value);
        } catch {
            const input = $("<textarea/>").val(value).css({ position: "fixed", opacity: 0 });
            $(document.body).append(input);
            input.trigger("select");
            document.execCommand("copy");
            input.remove();
        }
        this.setStatus(successMessage);
        window.setTimeout(() => {
            if (this.lobby) this.setStatus(this.statusText(this.lobby));
        }, 1600);
    }

    private errorText(error: unknown): string {
        return error instanceof Error ? error.message : "1v1大厅操作失败";
    }
}
