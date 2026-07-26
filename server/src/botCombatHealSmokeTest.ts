import assert from "assert/strict";
import {
    isFreshCombatObservation,
    shouldPullTrigger,
    shouldStopForPrecisionShot,
} from "./bot/combatExecution";
import { assessHealSafety } from "./bot/healSafety";

function testDuelTriggerDiscipline(): void {
    assert.equal(
        shouldStopForPrecisionShot({
            stopToShoot: true,
            meleeWeapon: false,
            targetDistance: 34,
            weaponRange: 22,
            lineClear: true,
            healthSafe: true,
            recentlyDamaged: false,
            underAirstrike: false,
            nearbyEnemyCount: 0,
        }),
        false,
        "a precision weapon must not root the bot outside its actual range",
    );

    assert.equal(
        shouldStopForPrecisionShot({
            stopToShoot: true,
            meleeWeapon: false,
            targetDistance: 18,
            weaponRange: 22,
            lineClear: true,
            healthSafe: true,
            recentlyDamaged: false,
            underAirstrike: false,
            nearbyEnemyCount: 0,
        }),
        true,
        "a safe clear in-range precision shot may stop movement",
    );

    assert.equal(
        shouldPullTrigger({
            duelMode: true,
            reactionReady: true,
            inRange: true,
            lineClear: true,
            ammoReady: true,
            shootConfidence: 0,
            randomRoll: 0.999,
        }),
        true,
        "1v1 must fire deterministically once all hard checks pass",
    );


    assert.equal(
        shouldPullTrigger({
            duelMode: false,
            reactionReady: true,
            inRange: true,
            lineClear: true,
            ammoReady: true,
            shootConfidence: 0,
            randomRoll: 0.999,
        }),
        true,
        "ordinary AI must not stare at an aligned visible target because of a random no-fire roll",
    );

    assert.equal(
        isFreshCombatObservation(72, 180, 4),
        true,
        "a recent target sample inside the current scope may be used at long range",
    );
    assert.equal(
        isFreshCombatObservation(72, 500, 8),
        false,
        "a stale long-range object coordinate must not be treated as current scope vision",
    );
    assert.equal(
        isFreshCombatObservation(12, 900, 1),
        true,
        "close threats may tolerate a slightly older packet",
    );

    for (const blocked of [
        { reactionReady: false, inRange: true, lineClear: true, ammoReady: true },
        { reactionReady: true, inRange: false, lineClear: true, ammoReady: true },
        { reactionReady: true, inRange: true, lineClear: false, ammoReady: true },
        { reactionReady: true, inRange: true, lineClear: true, ammoReady: false },
    ]) {
        assert.equal(
            shouldPullTrigger({
                duelMode: true,
                ...blocked,
                shootConfidence: 1,
                randomRoll: 0,
            }),
            false,
            "duel trigger must still respect reaction, range, line-of-sight, and ammo",
        );
    }
}

function testHealingSafety(): void {
    const base = {
        health: 35,
        outsideGas: false,
        underAirstrike: false,
        ballisticPressure: false,
        millisecondsSinceDamage: 4_000,
    };

    const exposed = assessHealSafety({
        ...base,
        enemyDistance: 30,
        enemyHasLineOfSight: true,
        inHardCover: false,
        indoors: false,
    });
    assert.equal(exposed.canHeal, false);
    assert.equal(exposed.mustSeekCover, true);
    assert.equal(exposed.reason, "enemy-line-of-sight");

    const covered = assessHealSafety({
        ...base,
        enemyDistance: 30,
        enemyHasLineOfSight: false,
        inHardCover: true,
        indoors: false,
    });
    assert.equal(covered.canHeal, true, "hard cover with a damage-free window permits healing");

    const indoor = assessHealSafety({
        ...base,
        enemyDistance: 48,
        enemyHasLineOfSight: false,
        inHardCover: false,
        indoors: true,
    });
    assert.equal(
        indoor.canHeal,
        false,
        "being in the same building is not cover when an enemy is still nearby",
    );
    assert.equal(indoor.mustSeekCover, true);

    const quietIndoor = assessHealSafety({
        ...base,
        enemyDistance: Infinity,
        enemyHasLineOfSight: false,
        inHardCover: false,
        indoors: true,
        millisecondsSinceDamage: 8_000,
    });
    assert.equal(quietIndoor.canHeal, true, "a quiet building may be used after combat has ended");

    const faceHeal = assessHealSafety({
        ...base,
        health: 8,
        enemyDistance: 12,
        enemyHasLineOfSight: false,
        inHardCover: true,
        indoors: true,
    });
    assert.equal(faceHeal.canHeal, false, "critical HP must not permit healing in an enemy's face");
    assert.equal(faceHeal.reason, "point-blank-threat");

    const recentlyHit = assessHealSafety({
        ...base,
        enemyDistance: 30,
        enemyHasLineOfSight: false,
        inHardCover: true,
        indoors: false,
        millisecondsSinceDamage: 400,
    });
    assert.equal(recentlyHit.canHeal, false, "a new healing action needs a short no-damage window");
    assert.equal(recentlyHit.reason, "recent-damage");

    const interrupted = assessHealSafety({
        ...base,
        enemyDistance: 24,
        enemyHasLineOfSight: true,
        inHardCover: false,
        indoors: false,
        actionAlreadyActive: true,
    });
    assert.equal(interrupted.cancelActiveAction, true, "enemy line-of-sight must cancel active medicine");
}

function main(): void {
    testDuelTriggerDiscipline();
    testHealingSafety();
    console.log(
        "Bot combat/heal smoke test passed: deterministic firing, current-scope freshness, no out-of-range rooting, and cover-gated healing.",
    );
}

main();
