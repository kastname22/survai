import $ from "jquery";
import { MapDefs } from "../../shared/defs/mapDefs";
import { TeamMode } from "../../shared/gameConfig";
import { api } from "./api";
import type { ConfigManager } from "./config";
import { device } from "./device";
import type { Localization } from "./ui/localization";

interface Info {
    country: string;
    gitRevision: string;
    announcement: {
        heading: string;
        date: string;
        title: string;
        body: string;
        updatedAt: string;
    };
    modes: Array<{
        mapName: string;
        title?: string;
        teamMode: TeamMode;
        enabled: boolean;
    }>;
    pops: Record<
        string,
        {
            playerCount: string;
            l10n: string;
        }
    >;
    youtube: {
        name: string;
        link: string;
    };
    twitch: Array<{
        name: string;
        viewers: number;
        url: string;
        img: string;
    }>;
}

export class SiteInfo {
    info: Info = {} as Info;
    loaded = false;

    constructor(
        public config: ConfigManager,
        public localization: Localization,
    ) {
        this.config = config;
        this.localization = localization;
    }

    load() {
        const locale = this.localization.getLocale();
        const siteInfoUrl = api.resolveUrl(
            `/api/site_info?language=${locale}&_=${Date.now()}`,
        );

        const mainSelector = $("#server-opts");
        const teamSelector = $("#team-server-opts");

        for (const region in GAME_REGIONS) {
            const data = GAME_REGIONS[region];
            const name = this.localization.translate(data.l10n);
            const elm = `<option value='${region}' data-l10n='${data.l10n}' data-label='${name}'>${name}</option>`;
            mainSelector.append(elm);
            teamSelector.append(elm);
        }

        $.ajax(siteInfoUrl).done((data, _status) => {
            this.info = data || {};
            this.loaded = true;
            this.updatePageFromInfo();
        });
    }

    getGameModeStyles() {
        const modeTypes = {
            [TeamMode.Solo]: "solo",
            [TeamMode.Duo]: "duo",
            [TeamMode.Squad]: "squad",
        };

        const availableModes = [];
        const modes = this.info.modes || [];
        for (let i = 0; i < modes.length; i++) {
            const mode = modes[i];
            const mapDef = (MapDefs[mode.mapName as keyof typeof MapDefs] || MapDefs.main)
                .desc;
            const buttonText = mapDef.buttonText
                ? mapDef.buttonText
                : modeTypes[mode.teamMode];
            const showTeamSuffix = Boolean(
                mapDef.buttonText &&
                    modes.filter((candidate) => candidate.mapName === mode.mapName).length > 1,
            );
            availableModes.push({
                mapName: mode.mapName,
                title: mode.title || mapDef.name,
                icon: mapDef.icon,
                buttonCss: mapDef.buttonCss,
                buttonText,
                teamButtonText: modeTypes[mode.teamMode],
                showTeamSuffix,
                enabled: mode.enabled,
            });
        }
        return availableModes;
    }

    updatePageFromInfo() {
        if (this.loaded) {
            this.renderAnnouncement();
            const getGameModeStyles = this.getGameModeStyles();
            const extraModeButtons = $("#extra-mode-buttons");
            extraModeButtons.empty();
            // These buttons are present in the original static HTML. Hide them
            // first so a closed playlist disappears just like a closed event
            // playlist; enabled entries are shown again below.
            $("#btn-start-mode-0, #btn-start-mode-1, #btn-start-mode-2, #btn-start-mode-3").hide();
            $("#btns-duel-start").hide();
            $("#btn-team-queue-mode-1, #btn-team-queue-mode-2").hide();
            for (let i = 0; i < getGameModeStyles.length; i++) {
                const style = getGameModeStyles[i];
                if (!style.enabled) continue;
                const selector = `index-play-${style.buttonText}`;
                let btn = $(`#btn-start-mode-${i}`);
                if (!btn.length) {
                    btn = $("<a>", {
                        id: `btn-start-mode-${i}`,
                        class: "btn-green btn-darken menu-option quick-play-mode-button",
                    });
                    btn.attr("data-game-mode-index", i);
                    extraModeButtons.append(btn);
                }
                btn.show();
                btn.data("l10n", selector);
                btn.data("game-mode-index", i);
                const teamLabel = this.localization.translate(`index-${style.teamButtonText}`);
                const playLabel = this.localization.translate(selector);
                const fullPlayLabel = style.mapName === "main"
                    ? playLabel
                    : style.mapName === "duel"
                      ? "随机1v1"
                      : style.mapName === "potato" || style.mapName === "faction"
                      ? style.showTeamSuffix
                          ? `${playLabel} · ${teamLabel}`
                          : playLabel
                      : `${style.title} · ${teamLabel}`;
                btn.data("label", fullPlayLabel);
                btn.html(fullPlayLabel);
                if (style.mapName === "duel") $("#btns-duel-start").show();
                if (style.icon || style.buttonCss) {
                    if (i == 0) {
                        btn.addClass("btn-custom-mode-no-indent");
                    } else {
                        btn.addClass("btn-custom-mode-main");
                    }
                    btn.addClass(style.buttonCss);
                    btn.css({
                        "background-image": `url(${style.icon})`,
                    });
                }
                const l = $(`#btn-team-queue-mode-${i}`);
                if (l.length) {
                    l.show();
                    const c = `index-${style.buttonText}`;
                    l.data("l10n", c);
                    const queueLabel = this.localization.translate(c);
                    l.html(style.showTeamSuffix ? `${queueLabel} · ${teamLabel}` : queueLabel);
                    if (style.icon) {
                        l.addClass("btn-custom-mode-select");
                        l.css({
                            "background-image": `url(${style.icon})`,
                        });
                    }
                }

                btn.removeClass("btn-disabled-main");
            }

            // Avoid leaving an empty flex row when both original team queues are closed.
            $("#btns-quick-start").toggle(
                getGameModeStyles.slice(1, 3).some((style) => style.enabled),
            );

            // Region pops
            const pops = this.info.pops;
            if (pops) {
                const regions = Object.keys(pops);

                for (let i = 0; i < regions.length; i++) {
                    const region = regions[i];
                    const data = pops[region];
                    const sel = $("#server-opts").children(`option[value="${region}"]`);
                    const players = this.localization.translate("index-players");
                    sel.text(`${sel.data("label")} [${data.playerCount} ${players}]`);
                }
            }
            let hasTwitchStreamers = false;
            const featuredStreamersElem = $("#featured-streamers");
            const streamerList = $(".streamer-list");
            if (!device.mobile && this.info.twitch) {
                streamerList.empty();
                for (let i = 0; i < this.info.twitch.length; i++) {
                    const streamer = this.info.twitch[i];
                    const template = $("#featured-streamer-template").clone();
                    template
                        .attr("class", "featured-streamer streamer-tooltip")
                        .attr("id", "");
                    const link = template.find("a");
                    const text = this.localization.translate(
                        streamer.viewers == 1 ? "index-viewer" : "index-viewers",
                    );
                    link.html(
                        `${streamer.name} <span>${streamer.viewers} ${text}</span>`,
                    );
                    link.css("background-image", `url(${streamer.img})`);
                    link.attr("href", streamer.url);
                    streamerList.append(template);
                    hasTwitchStreamers = true;
                }
            }
            featuredStreamersElem.css(
                "visibility",
                hasTwitchStreamers ? "visible" : "hidden",
            );

            const featuredYoutuberElem = $("#featured-youtuber");
            const displayYoutuber = this.info.youtube;
            if (displayYoutuber) {
                $(".btn-youtuber")
                    .attr("href", this.info.youtube.link)
                    .html(this.info.youtube.name);
            }
            featuredYoutuberElem.css("display", displayYoutuber ? "block" : "none");
        }
    }

    private renderAnnouncement() {
        const announcement = this.info.announcement;
        if (!announcement) return;

        const news = $("#news").empty();
        news.append($("<h3/>", { class: "news-header", text: announcement.heading }));
        const current = $("<div/>", {
            id: "news-current",
            "data-date": announcement.updatedAt,
        });
        if (announcement.date) {
            current.append($("<small/>", { class: "news-date", text: announcement.date }));
        }
        current.append(
            $("<p/>", { class: "news-paragraph" }).append(
                $("<strong/>", { text: announcement.title }),
            ),
        );
        for (const paragraph of announcement.body.split(/\n{2,}/)) {
            current.append(
                $("<p/>", {
                    class: "news-paragraph news-paragraph-custom",
                    text: paragraph,
                }),
            );
        }
        news.append(current);
    }
}
