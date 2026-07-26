const AMMO_REQUEST_EMOTES = new Set([
    "emote_ammo",
    "emote_ammo9mm",
    "emote_ammo12gauge",
    "emote_ammo762mm",
    "emote_ammo556mm",
    "emote_ammo50ae",
    "emote_ammo308sub",
    "emote_ammoflare",
    "emote_ammo45acp",
]);

export const isAmmoRequestEmote = (type: string): boolean =>
    AMMO_REQUEST_EMOTES.has(String(type ?? ""));

export interface TeamEmoteVisibilityInput {
    type: string;
    teamOnly: boolean;
    isPing: boolean;
    hasItemType: boolean;
    senderVisible: boolean;
    sameGroup: boolean;
    sameFaction: boolean;
    senderIsFactionLeader: boolean;
}

/**
 * Team-only emotes normally stay inside the four-player group. Ammo requests
 * are different in 50v50: every same-faction AI donor must be able to receive
 * the request even when the human belongs to another squad or is off-screen.
 */
export function shouldDeliverTeamEmote(input: TeamEmoteVisibilityInput): boolean {
    const factionAmmoRequest = input.sameFaction && isAmmoRequestEmote(input.type);
    if (input.teamOnly && !input.sameGroup && !factionAmmoRequest) return false;

    const seeNormalEmote =
        !input.isPing && (input.senderVisible || factionAmmoRequest);
    const seePing =
        (input.isPing || input.hasItemType) &&
        (input.sameGroup || input.senderIsFactionLeader || factionAmmoRequest);
    return seeNormalEmote || seePing;
}
