import assert from "assert";

import {
    emptyFlareDropDecision,
    factionUnarmedCombatPolicy,
    lootSourceAssociationRadius,
    lootSourceMemoryMs,
} from "./bot/resourceCombatPolicy";
import { stabilizeMovementDirection } from "./bot/movementInput";
import {
    isAmmoRequestEmote,
    shouldDeliverTeamEmote,
} from "./game/teamEmoteVisibility";

assert.equal(isAmmoRequestEmote("emote_ammo556mm"), true);
assert.equal(isAmmoRequestEmote("emote_medical"), false);
assert.equal(
    shouldDeliverTeamEmote({
        type: "emote_ammo",
        teamOnly: true,
        isPing: false,
        hasItemType: true,
        senderVisible: false,
        sameGroup: false,
        sameFaction: true,
        senderIsFactionLeader: false,
    }),
    true,
);
assert.equal(
    shouldDeliverTeamEmote({
        type: "emote_medical",
        teamOnly: true,
        isPing: false,
        hasItemType: false,
        senderVisible: true,
        sameGroup: false,
        sameFaction: true,
        senderIsFactionLeader: false,
    }),
    false,
);

let policy = factionUnarmedCombatPolicy({
    factionMode: true,
    usableGunCount: 0,
    enemyDistance: 12,
    enemyUsesMelee: false,
    enemyMeleeReach: 0,
});
assert.equal(policy.prioritizeWeaponSearch, true);
assert.equal(policy.allowCombat, false);
policy = factionUnarmedCombatPolicy({
    factionMode: true,
    usableGunCount: 0,
    enemyDistance: 3,
    enemyUsesMelee: true,
    enemyMeleeReach: 4.5,
});
assert.equal(policy.immediateMeleeThreat, true);
assert.equal(policy.allowCombat, true);

assert.equal(lootSourceMemoryMs("military-airdrop"), 14_000);
assert.equal(lootSourceAssociationRadius("military-airdrop"), 24);
assert.equal(lootSourceMemoryMs("crate"), 5_200);

let flare = emptyFlareDropDecision({ key: "", retryAt: 0 }, "1:flare_gun", 1000);
assert.equal(flare.shouldDrop, true);
flare = emptyFlareDropDecision(flare.next, "1:flare_gun", 1500);
assert.equal(flare.shouldDrop, false);
flare = emptyFlareDropDecision(flare.next, "1:flare_gun", 3300);
assert.equal(flare.shouldDrop, true);

const held = stabilizeMovementDirection(
    { x: 1, y: 0.1 },
    { x: -1, y: 0.1 },
    { timestamp: 1200, lockUntil: 1400, holdMs: 300, allowImmediate: false },
);
assert.ok(held.direction.x < 0, "horizontal direction should remain committed during lock");
const emergency = stabilizeMovementDirection(
    { x: 1, y: 0 },
    { x: -1, y: 0 },
    { timestamp: 1200, lockUntil: 1400, holdMs: 300, allowImmediate: true },
);
assert.ok(emergency.direction.x > 0, "emergency movement should bypass hysteresis");

console.log("V22 resource/combat smoke test passed");
