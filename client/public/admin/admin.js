(function () {
    "use strict";

    const $ = (selector) => document.querySelector(selector);
    const state = {
        session: sessionStorage.getItem("surviv-admin-session") || "",
        data: null,
        timer: null,
        duelDraft: null,
        duelDirty: false,
        duelPickerSlot: 0,
        announcementDraft: null,
        announcementDirty: false,
        botAutoFillDraft: null,
        botAutoFillDirty: false,
    };
    const teamNames = { 1: "单人", 2: "双人", 4: "四人" };
    const ammoNames = {
        "9mm": "9毫米",
        "9mm_cursed": "诅咒弹药",
        "45acp": ".45 ACP",
        "50AE": ".50 AE",
        "556mm": "5.56毫米",
        "762mm": "7.62毫米",
        "12gauge": "12号霰弹",
        "308sub": ".308 Subsonic",
        flare: "信号弹",
        potato_ammo: "土豆弹药",
        bugle_ammo: "号角",
    };

    const loginView = $("#login-view");
    const dashboard = $("#dashboard");
    const loginForm = $("#login-form");
    const passwordInput = $("#password-input");
    const loginError = $("#login-error");
    const refreshButton = $("#refresh-button");
    const createForm = $("#create-game-form");
    const modeSelect = $("#mode-select");
    const gamesBody = $("#games-body");
    const duelWeaponForm = $("#duel-weapon-form");
    const saveDuelWeapons = $("#save-duel-weapons");
    const duelAdrenalineEnabled = $("#duel-adrenaline-enabled");
    const duelAiEnabled = $("#duel-ai-enabled");
    const duelAiDifficulty = $("#duel-ai-difficulty");
    const duelBoost = $("#duel-boost");
    const duelHelmetLevel = $("#duel-helmet-level");
    const duelChestLevel = $("#duel-chest-level");
    const duelThrowables = $("#duel-throwables");
    const announcementForm = $("#announcement-form");
    const announcementHeading = $("#announcement-heading");
    const announcementDate = $("#announcement-date");
    const announcementTitle = $("#announcement-title");
    const announcementBody = $("#announcement-body");
    const saveAnnouncement = $("#save-announcement");
    const weaponPicker = $("#weapon-picker");
    const weaponPickerTitle = $("#weapon-picker-title");
    const weaponSearch = $("#weapon-search");
    const weaponCategory = $("#weapon-category");
    const weaponCatalog = $("#weapon-catalog");
    const botAutoFillForm = $("#bot-autofill-form");
    const botGlobalInterval = $("#bot-global-interval");
    const applyGlobalInterval = $("#apply-global-interval");
    const botOrdinaryLimit = $("#bot-ordinary-limit");
    const saveBotAutoFill = $("#save-bot-autofill");
    const botAutoFillGrid = $("#bot-autofill-grid");
    const changePasswordForm = $("#change-password-form");
    const currentPassword = $("#current-password");
    const newPassword = $("#new-password");
    const confirmPassword = $("#confirm-password");
    const toast = $("#toast");
    let toastTimer;

    function headers() {
        const value = { "Content-Type": "application/json" };
        if (state.session) value["X-Admin-Session"] = state.session;
        return value;
    }

    async function apiPublic(path, options = {}) {
        let response;
        try {
            response = await fetch(`/admin-api${path}`, {
                ...options,
                headers: { "Content-Type": "application/json", ...(options.headers || {}) },
            });
        } catch (_) {
            throw new Error("无法连接管理接口，请确认游戏服务端已启动。");
        }
        const text = await response.text();
        let body = {};
        try { body = text ? JSON.parse(text) : {}; } catch (_) { body = { error: text }; }
        if (!response.ok) throw new Error(body.error || `请求失败（${response.status}）`);
        return body;
    }

    async function api(path, options = {}) {
        let response;
        try {
            response = await fetch(`/admin-api${path}`, { ...options, headers: { ...headers(), ...(options.headers || {}) } });
        } catch (_) {
            throw new Error("无法连接管理接口，请确认游戏服务端已启动。");
        }
        if (response.status === 401 || response.status === 403) throw new Error("AUTH");
        if (response.status === 404) throw new Error("管理接口未启用，请检查服务端后台配置。");
        if (response.status === 503) throw new Error("生产环境尚未配置管理员令牌。");
        const text = await response.text();
        let body = {};
        try { body = text ? JSON.parse(text) : {}; } catch (_) { body = { error: text }; }
        if (!response.ok) throw new Error(body.error || `请求失败（${response.status}）`);
        return body;
    }

    function showLogin(message = "") {
        clearInterval(state.timer);
        state.timer = null;
        dashboard.hidden = true;
        loginView.hidden = false;
        loginError.textContent = message;
        passwordInput.value = "";
        setTimeout(() => passwordInput.focus(), 0);
    }

    function showDashboard() {
        loginView.hidden = true;
        dashboard.hidden = false;
        if (!state.timer) state.timer = setInterval(() => refresh(false), 5000);
    }

    function notify(message, isError = false) {
        clearTimeout(toastTimer);
        toast.textContent = message;
        toast.className = `toast visible${isError ? " error" : ""}`;
        toastTimer = setTimeout(() => { toast.className = "toast"; }, 2800);
    }

    function formatBytes(bytes) {
        if (!Number.isFinite(bytes)) return "—";
        return `${(bytes / 1024 / 1024).toFixed(bytes > 1024 * 1024 * 100 ? 0 : 1)} MB`;
    }

    function formatDuration(seconds) {
        seconds = Math.max(0, Math.floor(Number(seconds) || 0));
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = seconds % 60;
        return hours ? `${hours}时 ${minutes}分` : minutes ? `${minutes}分 ${secs}秒` : `${secs}秒`;
    }

    function setText(selector, value) { $(selector).textContent = value; }

    function render(data) {
        state.data = data;
        const { server, summary, modes, games } = data;
        setText("#server-address", server.address);
        setText("#server-version", `v${server.version} · ${server.gitVersion}`);
        setText("#server-region", `区域 ${server.regionId}`);
        setText("#server-process", `${server.processMode === "single" ? "单进程" : "多进程"}模式`);
        setText("#server-uptime", `运行 ${formatDuration(server.uptimeSeconds)}`);
        setText("#human-player-count", summary.humanPlayerCount ?? 0);
        setText("#ai-player-count", summary.aiPlayerCount ?? 0);
        setText("#spectator-count", summary.spectatorCount ?? 0);
        setText("#game-count", summary.gameCount);
        setText("#joinable-count", summary.joinableGameCount);
        setText("#memory-rss", formatBytes(server.memoryRssBytes));
        setText("#memory-heap", formatBytes(server.heapUsedBytes));
        setText("#mode-count", modes.length);
        setText("#enabled-mode-count", modes.filter((mode) => mode.enabled).length);
        setText("#last-updated", `最后同步 ${new Date(server.now).toLocaleTimeString("zh-CN", { hour12: false })}`);
        renderAnnouncement(data.announcement);
        renderDuelConfig(data.duel);
        renderBotAutoFill(data.botAutoFill);
        renderModes(modes);
        renderGames(games, modes);
    }

    function renderAnnouncement(announcement) {
        if (!announcement) return;
        if (!state.announcementDraft || !state.announcementDirty) {
            state.announcementDraft = {
                heading: announcement.heading,
                date: announcement.date,
                title: announcement.title,
                body: announcement.body,
            };
            announcementHeading.value = announcement.heading;
            announcementDate.value = announcement.date;
            announcementTitle.value = announcement.title;
            announcementBody.value = announcement.body;
        }
        updateAnnouncementPreview();
        saveAnnouncement.disabled = !state.announcementDirty;
    }

    function updateAnnouncementPreview() {
        const draft = state.announcementDraft;
        if (!draft) return;
        setText("#announcement-preview-heading", draft.heading || "公告栏名称");
        setText("#announcement-preview-date", draft.date || "");
        setText("#announcement-preview-title", draft.title || "公告标题");
        const paragraphs = (draft.body || "公告正文将在这里显示")
            .split(/\n{2,}/)
            .map((text) => {
                const paragraph = document.createElement("p");
                paragraph.textContent = text;
                return paragraph;
            });
        $("#announcement-preview-body").replaceChildren(...paragraphs);
        setText("#announcement-character-count", `${draft.body.length} / 5000`);
    }

    function updateAnnouncementDirty() {
        const saved = state.data?.announcement;
        const draft = state.announcementDraft;
        if (!saved || !draft) return;
        state.announcementDirty = ["heading", "date", "title", "body"].some(
            (key) => draft[key] !== saved[key],
        );
        saveAnnouncement.disabled = !state.announcementDirty;
        updateAnnouncementPreview();
    }

    function readAnnouncementDraft() {
        if (!state.announcementDraft) return;
        state.announcementDraft.heading = announcementHeading.value;
        state.announcementDraft.date = announcementDate.value;
        state.announcementDraft.title = announcementTitle.value;
        state.announcementDraft.body = announcementBody.value;
        updateAnnouncementDirty();
    }

    async function persistAnnouncement() {
        if (!state.announcementDraft || !state.announcementDirty) return;
        saveAnnouncement.disabled = true;
        try {
            await api("/announcement", {
                method: "POST",
                body: JSON.stringify(state.announcementDraft),
            });
            state.announcementDirty = false;
            notify("主页公告已保存；刷新游戏主页即可看到新内容");
            await refresh(false);
        } catch (error) {
            notify(error.message === "AUTH" ? "登录会话已失效" : error.message, true);
            saveAnnouncement.disabled = false;
        }
    }

    function renderDuelConfig(duel) {
        if (!duel) return;
        const resetDraft = !state.duelDraft || !state.duelDirty;
        if (resetDraft) {
            state.duelDraft = {
                weapons: [...duel.weapons],
                adrenalineEnabled: duel.adrenalineEnabled !== false,
                boost: duel.boost,
                aiEnabled: duel.aiEnabled === true,
                aiDifficulty: duel.aiDifficulty || "normal",
                helmetLevel: duel.helmetLevel,
                chestLevel: duel.chestLevel,
                throwables: { ...duel.throwables },
            };
            duelAdrenalineEnabled.checked = state.duelDraft.adrenalineEnabled;
            duelAiEnabled.checked = state.duelDraft.aiEnabled;
            duelAiDifficulty.value = state.duelDraft.aiDifficulty;
            duelBoost.value = String(state.duelDraft.boost);
            duelBoost.disabled = !state.duelDraft.adrenalineEnabled;
            duelAiDifficulty.disabled = !state.duelDraft.aiEnabled;
            duelHelmetLevel.value = String(state.duelDraft.helmetLevel);
            duelChestLevel.value = String(state.duelDraft.chestLevel);
            renderDuelThrowables(duel.throwableCatalog);
        }

        const categories = new Map();
        for (const weapon of duel.catalog) categories.set(weapon.category, weapon.categoryName);
        const selectedCategory = weaponCategory.value;
        const allOption = document.createElement("option");
        allOption.value = "";
        allOption.textContent = "全部类型";
        const options = [allOption];
        for (const [id, name] of categories) {
            const option = document.createElement("option");
            option.value = id;
            option.textContent = name;
            options.push(option);
        }
        weaponCategory.replaceChildren(...options);
        if ([...weaponCategory.options].some((option) => option.value === selectedCategory)) {
            weaponCategory.value = selectedCategory;
        }

        setText("#duel-weapon-count", `${duel.catalog.length} 种武器`);
        updateDuelWeaponCards();
        if (!weaponPicker.hidden) renderWeaponCatalog();
    }

    function findDuelWeapon(id) {
        return state.data?.duel?.catalog.find((weapon) => weapon.id === id);
    }

    function updateDuelWeaponCards() {
        if (!state.duelDraft) return;
        for (let slot = 0; slot < 2; slot++) {
            const weapon = findDuelWeapon(state.duelDraft.weapons[slot]);
            if (!weapon) continue;
            const image = $(`#duel-weapon-image-${slot}`);
            image.src = weapon.image;
            image.alt = weapon.name;
            setText(`#duel-weapon-name-${slot}`, weapon.name);
            setText(
                `#duel-weapon-meta-${slot}`,
                `等级 ${weapon.tier || "未评级"} · ${weapon.categoryName} · ${ammoNames[weapon.ammo] || weapon.ammo}`,
            );
        }
        saveDuelWeapons.disabled = !state.duelDirty;
    }

    function renderDuelThrowables(catalog) {
        const cards = [];
        for (const throwable of catalog || []) {
            const count = state.duelDraft?.throwables?.[throwable.id] || 0;
            const card = document.createElement("div");
            card.className = `duel-throwable-card${count > 0 ? " enabled" : ""}`;

            const imageWrap = document.createElement("span");
            imageWrap.className = "duel-throwable-image";
            const image = document.createElement("img");
            image.src = throwable.image;
            image.alt = "";
            imageWrap.append(image);

            const copy = document.createElement("span");
            copy.className = "duel-throwable-copy";
            const name = document.createElement("strong");
            name.textContent = throwable.name;
            const originalName = document.createElement("small");
            originalName.textContent = throwable.originalName;
            copy.append(name, originalName);

            const input = document.createElement("input");
            input.id = `duel-throwable-${throwable.id}`;
            input.className = "duel-throwable-count";
            input.type = "number";
            input.min = "0";
            input.max = String(throwable.maxCount);
            input.step = "1";
            input.inputMode = "numeric";
            input.value = String(count);
            input.setAttribute("aria-label", `${throwable.name}数量`);

            const stepper = document.createElement("div");
            stepper.className = "duel-throwable-stepper";
            const decrease = document.createElement("button");
            decrease.type = "button";
            decrease.className = "duel-throwable-step";
            decrease.textContent = "−";
            decrease.setAttribute("aria-label", `减少${throwable.name}`);
            const increase = document.createElement("button");
            increase.type = "button";
            increase.className = "duel-throwable-step";
            increase.textContent = "+";
            increase.setAttribute("aria-label", `增加${throwable.name}`);

            const setCount = (nextCount) => {
                if (!state.duelDraft) return;
                const value = clampInteger(nextCount, 0, throwable.maxCount);
                input.value = String(value);
                state.duelDraft.throwables[throwable.id] = value;
                card.classList.toggle("enabled", value > 0);
                decrease.disabled = value <= 0;
                increase.disabled = value >= throwable.maxCount;
                updateDuelDirty();
            };
            input.addEventListener("input", () => {
                setCount(input.value);
            });
            input.addEventListener("change", () => {
                setCount(input.value);
            });
            decrease.addEventListener("click", () => setCount(Number(input.value) - 1));
            increase.addEventListener("click", () => setCount(Number(input.value) + 1));
            decrease.disabled = count <= 0;
            increase.disabled = count >= throwable.maxCount;
            stepper.append(decrease, input, increase);

            card.append(imageWrap, copy, stepper);
            cards.push(card);
        }
        duelThrowables.replaceChildren(...cards);
    }

    function clampInteger(value, min, max) {
        const number = Number(value);
        return Math.max(min, Math.min(max, Number.isFinite(number) ? Math.round(number) : min));
    }

    function updateDuelDirty() {
        const saved = state.data?.duel;
        const draft = state.duelDraft;
        if (!saved || !draft) return;
        state.duelDirty =
            draft.weapons.some((weapon, slot) => weapon !== saved.weapons[slot]) ||
            draft.adrenalineEnabled !== saved.adrenalineEnabled ||
            draft.boost !== saved.boost ||
            draft.aiEnabled !== saved.aiEnabled ||
            draft.aiDifficulty !== saved.aiDifficulty ||
            draft.helmetLevel !== saved.helmetLevel ||
            draft.chestLevel !== saved.chestLevel ||
            Object.keys(saved.throwables).some(
                (id) => draft.throwables[id] !== saved.throwables[id],
            );
        saveDuelWeapons.disabled = !state.duelDirty;
    }

    function openWeaponPicker(slot) {
        if (!state.data?.duel) return;
        state.duelPickerSlot = slot;
        weaponPickerTitle.textContent = `选择${slot + 1}号武器`;
        weaponSearch.value = "";
        weaponCategory.value = "";
        renderWeaponCatalog();
        weaponPicker.hidden = false;
        document.body.classList.add("picker-open");
        setTimeout(() => weaponSearch.focus(), 0);
    }

    function closeWeaponPicker() {
        weaponPicker.hidden = true;
        document.body.classList.remove("picker-open");
    }

    function renderWeaponCatalog() {
        const duel = state.data?.duel;
        if (!duel) return;
        const query = weaponSearch.value.trim().toLocaleLowerCase();
        const category = weaponCategory.value;
        const visible = duel.catalog.filter((weapon) =>
            (!category || weapon.category === category) &&
            (!query || `${weapon.name} ${weapon.id}`.toLocaleLowerCase().includes(query))
        );

        if (!visible.length) {
            const empty = document.createElement("div");
            empty.className = "weapon-catalog-empty";
            empty.textContent = "没有找到符合条件的枪械";
            weaponCatalog.replaceChildren(empty);
            return;
        }

        const groups = new Map();
        for (const weapon of visible) {
            if (!groups.has(weapon.category)) {
                groups.set(weapon.category, { name: weapon.categoryName, weapons: [] });
            }
            groups.get(weapon.category).weapons.push(weapon);
        }

        const sections = [];
        for (const group of groups.values()) {
            const section = document.createElement("section");
            section.className = "weapon-category-section";
            const title = document.createElement("h3");
            title.className = "weapon-category-title";
            title.textContent = `${group.name} · ${group.weapons.length}`;
            const grid = document.createElement("div");
            grid.className = "weapon-catalog-grid";
            for (const weapon of group.weapons) {
                const option = document.createElement("button");
                option.type = "button";
                option.className = `weapon-option${weapon.note ? " has-note" : ""}${state.duelDraft?.weapons?.[state.duelPickerSlot] === weapon.id ? " selected" : ""}`;
                option.setAttribute("aria-pressed", state.duelDraft?.weapons?.[state.duelPickerSlot] === weapon.id ? "true" : "false");
                const tierLabel = weapon.tier || "未评级";
                option.setAttribute("aria-label", `选择 ${weapon.name}，等级 ${tierLabel}${weapon.note ? `，${weapon.note}` : ""}`);
                const tier = document.createElement("span");
                tier.className = "weapon-tier-label";
                tier.dataset.tier = weapon.tier || "unranked";
                tier.textContent = tierLabel;
                const image = document.createElement("img");
                image.src = weapon.image;
                image.alt = "";
                const name = document.createElement("strong");
                name.textContent = weapon.name;
                const meta = document.createElement("small");
                meta.textContent = ammoNames[weapon.ammo] || weapon.ammo;
                option.append(tier, image, name, meta);
                if (weapon.note) {
                    const note = document.createElement("span");
                    note.className = "weapon-option-note";
                    note.textContent = weapon.note;
                    option.append(note);
                }
                option.addEventListener("click", () => selectDuelWeapon(weapon.id));
                grid.append(option);
            }
            section.append(title, grid);
            sections.push(section);
        }
        weaponCatalog.replaceChildren(...sections);
    }

    function selectDuelWeapon(weaponId) {
        if (!state.duelDraft || !findDuelWeapon(weaponId)) return;
        state.duelDraft.weapons[state.duelPickerSlot] = weaponId;
        updateDuelDirty();
        updateDuelWeaponCards();
        closeWeaponPicker();
    }

    async function persistDuelWeapons() {
        if (!state.duelDraft || !state.duelDirty) return;
        saveDuelWeapons.disabled = true;
        try {
            await api("/duel-config", {
                method: "POST",
                body: JSON.stringify(state.duelDraft),
            });
            state.duelDirty = false;
            notify("1v1 初始装备配置已保存；新房间将使用这套设置");
            await refresh(false);
        } catch (error) {
            notify(error.message === "AUTH" ? "登录会话已失效" : error.message, true);
            saveDuelWeapons.disabled = false;
        }
    }

    function renderBotAutoFill(config) {
        if (!config) return;
        if (!state.botAutoFillDraft || !state.botAutoFillDirty) {
            state.botAutoFillDraft = {
                defaultJoinIntervalMs: config.defaultJoinIntervalMs,
                ordinaryBotLimit: config.ordinaryBotLimit,
                modes: config.modes.map((mode) => ({ ...mode })),
            };
            botGlobalInterval.value = String(config.defaultJoinIntervalMs / 1000);
            botOrdinaryLimit.value = String(config.ordinaryBotLimit);
        }
        const draftByIndex = new Map(
            state.botAutoFillDraft.modes.map((mode) => [mode.modeIndex, mode]),
        );
        botAutoFillGrid.replaceChildren(...config.modes.map((savedMode) => {
            const mode = draftByIndex.get(savedMode.modeIndex) || { ...savedMode };
            const card = document.createElement("article");
            card.className = `bot-mode-card${mode.factionMode ? " faction" : ""}`;
            const head = document.createElement("header");
            const title = document.createElement("h3");
            title.textContent = mode.displayName;
            const max = document.createElement("small");
            max.textContent = `房间上限 ${mode.maxPlayers}`;
            head.append(title, max);
            const fields = document.createElement("div");
            fields.className = "bot-mode-fields";
            fields.append(
                createBotNumberField("加入间隔（秒）", mode.joinIntervalMs / 1000, 0.5, 60, 0.5, (value) => {
                    mode.joinIntervalMs = Math.round(value * 1000);
                    updateBotAutoFillDirty();
                }),
            );
            if (mode.factionMode) {
                fields.append(createBotNumberField("AI总上限", mode.botLimit, 0, mode.maxPlayers, 2, (value) => {
                    mode.botLimit = Math.round(value);
                    updateBotAutoFillDirty();
                }));
            } else {
                fields.append(createBotNumberField("补齐目标（真人+AI）", mode.targetPlayerCount, 1, mode.maxPlayers, 1, (value) => {
                    mode.targetPlayerCount = Math.round(value);
                    updateBotAutoFillDirty();
                }));
            }
            const summary = document.createElement("div");
            summary.className = "bot-mode-summary";
            summary.textContent = mode.factionMode
                ? "总上限会平均分配到红蓝两个阵营。"
                : `使用统一AI硬上限 ${state.botAutoFillDraft.ordinaryBotLimit}；达到该上限或房间补齐目标后停止继续加入。`;
            card.append(head, fields, summary);
            return card;
        }));
        saveBotAutoFill.disabled = !state.botAutoFillDirty;
    }

    function createBotNumberField(label, value, min, max, step, onChange) {
        const wrapper = document.createElement("label");
        wrapper.className = "bot-mode-field";
        const text = document.createElement("span");
        text.textContent = label;
        const input = document.createElement("input");
        input.type = "number";
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(value);
        input.inputMode = step < 1 ? "decimal" : "numeric";
        const commit = () => {
            let next = Number(input.value);
            if (!Number.isFinite(next)) next = Number(value);
            next = Math.min(max, Math.max(min, next));
            if (step >= 1) next = Math.round(next);
            input.value = String(next);
            onChange(next);
        };
        input.addEventListener("input", commit);
        input.addEventListener("change", commit);
        wrapper.append(text, input);
        return wrapper;
    }

    function updateBotAutoFillDirty() {
        const saved = state.data?.botAutoFill;
        const draft = state.botAutoFillDraft;
        if (!saved || !draft) return;
        state.botAutoFillDirty =
            draft.defaultJoinIntervalMs !== saved.defaultJoinIntervalMs ||
            draft.ordinaryBotLimit !== saved.ordinaryBotLimit ||
            JSON.stringify(draft.modes.map(botModePayload)) !==
                JSON.stringify(saved.modes.map(botModePayload));
        saveBotAutoFill.disabled = !state.botAutoFillDirty;
    }

    function botModePayload(mode) {
        return {
            modeIndex: mode.modeIndex,
            joinIntervalMs: Math.round(mode.joinIntervalMs),
            ...(mode.factionMode ? { botLimit: Math.round(mode.botLimit) } : {}),
            ...(mode.factionMode ? {} : { targetPlayerCount: Math.round(mode.targetPlayerCount) }),
        };
    }

    async function persistBotAutoFill() {
        if (!state.botAutoFillDraft || !state.botAutoFillDirty) return;
        saveBotAutoFill.disabled = true;
        try {
            await api("/bot-autofill", {
                method: "POST",
                body: JSON.stringify({
                    defaultJoinIntervalMs: state.botAutoFillDraft.defaultJoinIntervalMs,
                    ordinaryBotLimit: state.botAutoFillDraft.ordinaryBotLimit,
                    modes: state.botAutoFillDraft.modes.map(botModePayload),
                }),
            });
            state.botAutoFillDirty = false;
            notify("AI加入速度和人数上限已保存，并已应用到后续补人");
            await refresh(false);
        } catch (error) {
            notify(error.message === "AUTH" ? "登录会话已失效" : error.message, true);
            saveBotAutoFill.disabled = false;
        }
    }

    function renderModes(modes) {
        const selected = modeSelect.value;
        const groups = new Map();
        for (const mode of modes) {
            const title = mode.title || mode.mapName;
            if (!groups.has(title)) {
                const group = document.createElement("optgroup");
                group.label = title;
                groups.set(title, group);
            }
            const option = document.createElement("option");
            option.value = mode.index;
            option.textContent = `${mode.displayName}${mode.enabled ? "" : "（未公开）"}`;
            groups.get(title).append(option);
        }
        modeSelect.replaceChildren(...groups.values());
        if ([...modeSelect.options].some((option) => option.value === selected)) modeSelect.value = selected;

        const grid = $("#mode-grid");
        grid.replaceChildren(...modes.map((mode) => {
            const card = document.createElement("article");
            card.className = "mode-card";
            const head = document.createElement("div");
            head.className = "mode-card-head";
            const title = document.createElement("h3");
            title.textContent = mode.displayName;
            const badge = document.createElement("span");
            badge.className = `mode-status ${mode.enabled ? "is-open" : "is-closed"}`;
            badge.setAttribute("role", "status");
            badge.setAttribute("aria-label", mode.enabled ? "当前状态：已开放" : "当前状态：未开放");
            const statusLight = document.createElement("span");
            statusLight.className = "mode-status-light";
            statusLight.setAttribute("aria-hidden", "true");
            const statusText = document.createElement("span");
            statusText.textContent = mode.enabled ? "已开放" : "未开放";
            badge.append(statusLight, statusText);
            const controls = document.createElement("div");
            controls.className = "mode-card-controls";
            const toggle = document.createElement("button");
            toggle.type = "button";
            toggle.className = `mode-toggle-button${mode.enabled ? " enabled" : ""}`;
            toggle.textContent = mode.enabled ? "关闭" : "开放";
            toggle.title = mode.enabled ? "关闭新的公开匹配" : "开放公开匹配";
            toggle.setAttribute("aria-label", `${toggle.title}：${mode.displayName}`);
            toggle.addEventListener("click", () => setModeEnabled(mode, toggle));
            controls.append(badge, toggle);
            head.append(title, controls);
            const code = document.createElement("p");
            code.textContent = `${mode.mapName} · 模式 #${mode.index}`;
            const stats = document.createElement("div");
            stats.className = "mode-stats";
            stats.append(textSpan(`队伍 ${mode.teamName || teamNames[mode.teamMode] || mode.teamMode}`), textSpan(`上限 ${mode.maxPlayers} 人`));
            card.append(head, code, stats);
            return card;
        }));
    }

    function textSpan(value) { const span = document.createElement("span"); span.textContent = value; return span; }

    async function setModeEnabled(mode, button) {
        const enabled = !mode.enabled;
        button.disabled = true;
        try {
            await api("/mode-action", {
                method: "POST",
                body: JSON.stringify({ modeIndex: mode.index, enabled }),
            });
            const name = mode.mapName === "potato" ? "土豆模式" : mode.displayName;
            notify(enabled ? `${name}已开放` : `${name}已关闭；现有房间不受影响`);
            await refresh(false);
        } catch (error) {
            notify(error.message === "AUTH" ? "登录会话已失效" : error.message, true);
        } finally {
            button.disabled = false;
        }
    }

    function renderGames(games, modes) {
        const modeByMapAndTeam = new Map(modes.map((mode) => [`${mode.mapName}:${mode.teamMode}`, mode]));
        gamesBody.replaceChildren(...games.map((game) => {
            const mode = modeByMapAndTeam.get(`${game.mapName}:${game.teamMode}`);
            const row = document.createElement("tr");
            const idCell = document.createElement("td");
            const idWrap = document.createElement("div");
            idWrap.className = "game-id";
            const shortId = document.createElement("span");
            shortId.textContent = `${game.id.slice(0, 8)}…${game.id.slice(-4)}`;
            shortId.title = game.id;
            const copy = document.createElement("button");
            copy.className = "copy-button"; copy.type = "button"; copy.textContent = "▣"; copy.title = "复制完整 ID";
            copy.addEventListener("click", () => navigator.clipboard.writeText(game.id).then(() => notify("房间 ID 已复制")));
            idWrap.append(shortId, copy); idCell.append(idWrap);

            const mapCell = document.createElement("td");
            mapCell.append(document.createTextNode(mode?.displayName || game.mapName));
            const team = document.createElement("small"); team.className = "subtle"; team.textContent = mode?.teamName || teamNames[game.teamMode] || `${game.teamMode} 人队`; mapCell.append(team);
            const players = document.createElement("td");
            const breakdown = document.createElement("div"); breakdown.className = "player-breakdown";
            const humanChip = document.createElement("span"); humanChip.className = "player-count-chip human"; humanChip.textContent = `真人 ${game.humanPlayerCount ?? Math.max(0, (game.connectedCount ?? 0) - (game.serverBotCount ?? 0))}`;
            const aiChip = document.createElement("span"); aiChip.className = "player-count-chip ai"; aiChip.textContent = `AI ${game.aiPlayerCount ?? game.serverBotCount ?? 0}`;
            const spectatorChip = document.createElement("span"); spectatorChip.className = "player-count-chip spectator"; spectatorChip.textContent = `观众 ${game.spectatorCount ?? 0}`;
            breakdown.append(humanChip, aiChip, spectatorChip);
            const alive = document.createElement("small"); alive.className = "subtle"; alive.textContent = `存活 ${game.aliveCount} / ${mode?.maxPlayers ?? "—"}`;
            players.append(breakdown, alive);
            const duration = document.createElement("td"); duration.textContent = formatDuration(game.startedTime);
            const statusCell = document.createElement("td");
            const status = document.createElement("span"); status.className = `status-pill ${game.canJoin ? "status-joinable" : "status-locked"}`; status.textContent = game.canJoin ? "可加入" : "已锁定"; statusCell.append(status);
            const action = document.createElement("td");
            const actions = document.createElement("div");
            actions.className = "room-actions";
            const spectate = document.createElement("button"); spectate.type = "button"; spectate.className = "ghost-button compact"; spectate.textContent = "观战"; spectate.disabled = game.aliveCount < 1; spectate.addEventListener("click", () => spectateGame(game.id)); actions.append(spectate);
            if (game.mapName === "duel" && game.aliveCount < 2) {
                const addAi = document.createElement("button"); addAi.type = "button"; addAi.className = "ghost-button compact"; addAi.textContent = "加入AI"; addAi.addEventListener("click", () => addAiToGame(game.id)); actions.append(addAi);
            }
            const stop = document.createElement("button"); stop.type = "button"; stop.className = "danger-button"; stop.textContent = "关闭"; stop.addEventListener("click", () => stopGame(game.id)); actions.append(stop);
            action.append(actions);
            row.append(idCell, mapCell, players, duration, statusCell, action);
            return row;
        }));
        $("#empty-games").hidden = games.length !== 0;
        $("#empty-games").style.display = games.length ? "none" : "grid";
    }

    async function refresh(showError = true) {
        refreshButton.classList.add("loading");
        try {
            const data = await api("/status");
            showDashboard();
            render(data);
        } catch (error) {
            if (error.message === "AUTH") {
                showLogin("管理员密码错误或登录会话已失效。");
            } else if (!state.data) {
                showLogin(error.message || "无法连接游戏服务器。");
            } else if (showError) {
                notify(error.message || "无法连接游戏服务器", true);
            }
        } finally {
            refreshButton.classList.remove("loading");
        }
    }

    async function spectateGame(gameId) {
        try {
            const result = await api("/game-action", { method: "POST", body: JSON.stringify({ action: "spectate", gameId }) });
            const match = result.matchData;
            const params = new URLSearchParams({
                adminSpectate: "1",
                gameId: String(match.gameId),
                token: match.data,
                useHttps: match.useHttps ? "1" : "0",
                hosts: JSON.stringify(match.hosts || match.addrs || []),
                addrs: JSON.stringify(match.addrs || match.hosts || []),
            });
            window.open(`/?${params.toString()}`, "_blank", "noopener");
            notify("已打开观战页面");
        } catch (error) { notify(error.message === "AUTH" ? "登录会话已失效" : error.message, true); }
    }

    async function addAiToGame(gameId) {
        const difficulty = state.duelDraft?.aiDifficulty || state.data?.duel?.aiDifficulty || "normal";
        try {
            await api("/game-action", { method: "POST", body: JSON.stringify({ action: "add-ai", gameId, difficulty }) });
            notify(`已向房间加入${difficulty === "pro" ? "Pro" : difficulty === "hard" ? "困难" : "普通"} AI`);
            await refresh(false);
        } catch (error) { notify(error.message === "AUTH" ? "登录会话已失效" : error.message, true); }
    }

    async function stopGame(gameId) {
        if (!confirm("确定要关闭这个房间吗？房间内玩家会断开连接。")) return;
        try {
            await api("/game-action", { method: "POST", body: JSON.stringify({ action: "stop", gameId }) });
            notify("房间已关闭");
            await refresh(false);
        } catch (error) { notify(error.message === "AUTH" ? "登录会话已失效" : error.message, true); }
    }

    loginForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const password = passwordInput.value;
        loginError.textContent = "";
        const button = loginForm.querySelector("button");
        button.disabled = true;
        try {
            const result = await apiPublic("/auth/login", {
                method: "POST",
                body: JSON.stringify({ password }),
            });
            state.session = result.sessionToken;
            sessionStorage.setItem("surviv-admin-session", state.session);
            passwordInput.value = "";
            await refresh(true);
        } catch (error) {
            showLogin(error.message || "管理员密码错误");
        } finally {
            button.disabled = false;
        }
    });
    refreshButton.addEventListener("click", () => refresh(true));
    duelWeaponForm.addEventListener("submit", (event) => {
        event.preventDefault();
        persistDuelWeapons();
    });
    announcementForm.addEventListener("submit", (event) => {
        event.preventDefault();
        persistAnnouncement();
    });
    botAutoFillForm.addEventListener("submit", (event) => {
        event.preventDefault();
        persistBotAutoFill();
    });
    applyGlobalInterval.addEventListener("click", () => {
        if (!state.botAutoFillDraft) return;
        const seconds = Math.min(60, Math.max(0.5, Number(botGlobalInterval.value) || 2));
        const intervalMs = Math.round(seconds * 1000);
        state.botAutoFillDraft.defaultJoinIntervalMs = intervalMs;
        for (const mode of state.botAutoFillDraft.modes) mode.joinIntervalMs = intervalMs;
        botGlobalInterval.value = String(seconds);
        updateBotAutoFillDirty();
        renderBotAutoFill(state.data.botAutoFill);
    });
    botGlobalInterval.addEventListener("input", () => {
        if (!state.botAutoFillDraft) return;
        const seconds = Math.min(60, Math.max(0.5, Number(botGlobalInterval.value) || 2));
        state.botAutoFillDraft.defaultJoinIntervalMs = Math.round(seconds * 1000);
        updateBotAutoFillDirty();
    });
    botOrdinaryLimit.addEventListener("input", () => {
        if (!state.botAutoFillDraft) return;
        const limit = Math.min(100, Math.max(0, Math.round(Number(botOrdinaryLimit.value) || 0)));
        botOrdinaryLimit.value = String(limit);
        state.botAutoFillDraft.ordinaryBotLimit = limit;
        updateBotAutoFillDirty();
        renderBotAutoFill(state.data.botAutoFill);
    });
    changePasswordForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (newPassword.value !== confirmPassword.value) {
            notify("两次输入的新密码不一致", true);
            return;
        }
        if (newPassword.value.length < 8) {
            notify("新密码至少需要8个字符", true);
            return;
        }
        const button = changePasswordForm.querySelector("button");
        button.disabled = true;
        try {
            await api("/auth/change-password", {
                method: "POST",
                body: JSON.stringify({
                    currentPassword: currentPassword.value,
                    newPassword: newPassword.value,
                }),
            });
            currentPassword.value = "";
            newPassword.value = "";
            confirmPassword.value = "";
            state.session = "";
            sessionStorage.removeItem("surviv-admin-session");
            showLogin("密码修改成功，请使用新密码重新登录。");
        } catch (error) {
            notify(error.message === "AUTH" ? "当前密码错误或会话已失效" : error.message, true);
        } finally {
            button.disabled = false;
        }
    });
    [announcementHeading, announcementDate, announcementTitle, announcementBody].forEach(
        (input) => input.addEventListener("input", readAnnouncementDraft),
    );
    duelAdrenalineEnabled.addEventListener("change", () => {
        if (!state.duelDraft) return;
        state.duelDraft.adrenalineEnabled = duelAdrenalineEnabled.checked;
        duelBoost.disabled = !duelAdrenalineEnabled.checked;
        updateDuelDirty();
    });
    duelAiEnabled.addEventListener("change", () => {
        if (!state.duelDraft) return;
        state.duelDraft.aiEnabled = duelAiEnabled.checked;
        duelAiDifficulty.disabled = !duelAiEnabled.checked;
        updateDuelDirty();
    });
    duelAiDifficulty.addEventListener("change", () => {
        if (!state.duelDraft) return;
        state.duelDraft.aiDifficulty = duelAiDifficulty.value;
        updateDuelDirty();
    });
    duelBoost.addEventListener("input", () => {
        if (!state.duelDraft) return;
        state.duelDraft.boost = clampInteger(duelBoost.value, 0, 100);
        updateDuelDirty();
    });
    duelBoost.addEventListener("change", () => {
        duelBoost.value = String(clampInteger(duelBoost.value, 0, 100));
    });
    duelHelmetLevel.addEventListener("change", () => {
        if (!state.duelDraft) return;
        state.duelDraft.helmetLevel = clampInteger(duelHelmetLevel.value, 0, 3);
        updateDuelDirty();
    });
    duelChestLevel.addEventListener("change", () => {
        if (!state.duelDraft) return;
        state.duelDraft.chestLevel = clampInteger(duelChestLevel.value, 0, 3);
        updateDuelDirty();
    });
    document.querySelectorAll("[data-duel-slot]").forEach((button) => {
        button.addEventListener("click", () => openWeaponPicker(Number(button.dataset.duelSlot)));
    });
    $("#close-weapon-picker").addEventListener("click", closeWeaponPicker);
    weaponSearch.addEventListener("input", renderWeaponCatalog);
    weaponCategory.addEventListener("change", renderWeaponCatalog);
    weaponPicker.addEventListener("click", (event) => {
        if (event.target === weaponPicker) closeWeaponPicker();
    });
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !weaponPicker.hidden) closeWeaponPicker();
    });
    $("#logout-button").addEventListener("click", async () => {
        try { await api("/auth/logout", { method: "POST", body: "{}" }); } catch (_) {}
        state.session = "";
        sessionStorage.removeItem("surviv-admin-session");
        state.data = null;
        showLogin();
    });
    createForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const button = createForm.querySelector("button"); button.disabled = true;
        try {
            await api("/games", { method: "POST", body: JSON.stringify({ modeIndex: Number(modeSelect.value) }) });
            notify("新房间已创建"); await refresh(false);
        } catch (error) { notify(error.message === "AUTH" ? "登录会话已失效" : error.message, true); }
        finally { button.disabled = false; }
    });
    document.querySelectorAll(".nav-item").forEach((item) => item.addEventListener("click", () => {
        document.querySelectorAll(".nav-item").forEach((link) => link.classList.remove("active")); item.classList.add("active");
    }));
    const syncActiveNavigation = () => {
        const hash = window.location.hash || "#overview";
        document.querySelectorAll(".nav-item").forEach((link) => {
            link.classList.toggle("active", link.getAttribute("href") === hash);
        });
    };
    window.addEventListener("hashchange", syncActiveNavigation);
    syncActiveNavigation();

    if (state.session) refresh(false);
    else showLogin();
})();
