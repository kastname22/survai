import assert from "assert/strict";
import {
    planLeaderFlare,
    shouldSoundBugle,
    specialRoleProfile,
} from "./bot/specialRoleStrategy";

const base = {
    position: { x: 300, y: 300 },
    mapWidth: 1024,
    mapHeight: 1024,
    phase: "early" as const,
    health: 100,
    enemyDistance: 100,
    outsideGas: false,
    underAirstrike: false,
    indoors: false,
    nearbyAllies: 0,
    nearbyEnemies: 0,
    hasFlareGun: true,
    flareAmmo: 1,
    nearestAirdropDistance: Infinity,
    nearestStructureDistance: 12,
    safeCenter: { x: 512, y: 512 },
    safeRadius: 420,
    formationAnchor: { x: 300, y: 300 },
    objective: { x: 520, y: 520 },
    homeAnchor: null,
    timestamp: 60_000,
    lastFlareAt: 0,
};

const ordinary = planLeaderFlare(base);
assert.equal(ordinary.use, false, "ordinary flare use still requires an escort");

const opening = planLeaderFlare({ ...base, openingDeployment: true });
assert.equal(opening.use, true, "newly assigned leader should deploy the opening flare without waiting for an escort");
assert.match(opening.reason, /opening deployment/);

const threatened = planLeaderFlare({
    ...base,
    openingDeployment: true,
    enemyDistance: 12,
});
assert.equal(threatened.use, false, "opening flare must still yield to a close enemy");

const distantBattle = planLeaderFlare({
    ...base,
    openingDeployment: true,
    enemyDistance: 22,
    nearbyEnemies: 3,
});
assert.equal(
    distantBattle.use,
    true,
    "distant formation combat must not postpone the commander opening flare forever",
);


const friendlyRearOpening = planLeaderFlare({
    ...base,
    position: { x: 430, y: 512 },
    formationAnchor: { x: 610, y: 512 },
    objective: { x: 760, y: 512 },
    homeAnchor: { x: 150, y: 512 },
    safeCenter: { x: 560, y: 512 },
    openingDeployment: true,
});
assert.equal(friendlyRearOpening.use, true);
assert.ok(
    friendlyRearOpening.stagingPoint.x < 512,
    "opening commander airdrop should remain on the learned friendly half even when the formation is across midline",
);

const indoorOpening = planLeaderFlare({ ...base, openingDeployment: true, indoors: true });
assert.equal(indoorOpening.use, true, "an indoor leader should keep an outdoor deployment plan");
assert.notDeepEqual(
    indoorOpening.stagingPoint,
    base.position,
    "an indoor flare plan must move away from the current indoor position",
);

assert.equal(
    shouldSoundBugle({
        health: 100,
        enemyDistance: 30,
        nearbyAllies: 7,
        nearbyEnemies: 0,
        alliesUnderFire: 0,
        alliesUnderAirstrike: 4,
        stance: "hold",
        phase: "mid",
        hasBugle: true,
        bugleAmmo: 1,
        timestamp: 200_000,
        lastBugleAt: 0,
    }),
    true,
    "bugler should support a nearby formation escaping an airstrike",
);

assert.ok(
    specialRoleProfile("marksman").preferredRangeMultiplier >
        specialRoleProfile("recon").preferredRangeMultiplier,
    "marksman and recon must keep distinct combat ranges",
);
assert.ok(
    specialRoleProfile("medic").rescuePriority >
        specialRoleProfile("lieutenant").rescuePriority,
    "medic must retain a dedicated rescue profile",
);

console.log("special role smoke test passed");
