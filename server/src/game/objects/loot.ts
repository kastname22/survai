import { GameObjectDefs } from "../../../../shared/defs/gameObjectDefs";
import type { MapDef } from "../../../../shared/defs/mapDefs";
import { GameConfig } from "../../../../shared/gameConfig";
import { ObjectType } from "../../../../shared/net/objectSerializeFns";
import { type AABB, type Circle, coldet } from "../../../../shared/utils/coldet";
import { collider } from "../../../../shared/utils/collider";
import { math } from "../../../../shared/utils/math";
import type { River } from "../../../../shared/utils/river";
import { assert, util } from "../../../../shared/utils/util";
import { type Vec2, v2 } from "../../../../shared/utils/v2";
import type { Game } from "../game";
import { BaseGameObject } from "./gameObject";
import type { Player } from "./player";

// velocity drag applied every tick
const LOOT_DRAG = 3;
// how much loot pushes each other every tick
const LOOT_PUSH_FORCE = 6;
// Keep physics stable when the game loop stalls. Loot is cosmetic/collectible,
// so slowing a launch during a long hitch is preferable to tunnelling through a
// thin building wall and becoming unreachable.
const MAX_LOOT_MOVEMENT_DT = 0.1;
const MAX_LOOT_SUBSTEPS = 48;

export function lootMovementPlan(
    speed: number,
    dt: number,
    radius: number,
): { movementDt: number; steps: number; maxStepDistance: number } {
    const movementDt = Math.min(Math.max(0, dt), MAX_LOOT_MOVEMENT_DT);
    const travelDistance = Math.max(0, speed) * movementDt;
    const maxStepDistance = Math.max(0.1, Math.max(0, radius) * 0.24);
    return {
        movementDt,
        steps: Math.max(
            1,
            Math.min(MAX_LOOT_SUBSTEPS, Math.ceil(travelDistance / maxStepDistance)),
        ),
        maxStepDistance,
    };
}

export interface LootSweepHit {
    point: Vec2;
    normal: Vec2;
    t: number;
}

/** Continuous collision for a moving loot circle against a static collider. */
export function sweepLootCircleAgainstCollider(
    start: Vec2,
    desired: Vec2,
    radius: number,
    obstacle: AABB | Circle,
): LootSweepHit | null {
    const movement = v2.sub(desired, start);
    const travel = Math.max(0.000001, v2.length(movement));
    const result = obstacle.type === collider.Type.Aabb
        ? coldet.intersectSegmentAabb(
              start,
              desired,
              v2.create(obstacle.min.x - radius, obstacle.min.y - radius),
              v2.create(obstacle.max.x + radius, obstacle.max.y + radius),
          )
        : coldet.intersectSegmentCircle(
              start,
              desired,
              obstacle.pos,
              obstacle.rad + radius,
          );
    if (!result) return null;
    const normal = v2.create(result.normal.x, result.normal.y);
    const hitDistance = v2.length(v2.sub(result.point, start));
    const t = math.clamp(hitDistance / travel, 0, 1);
    // A segment beginning exactly on a boundary must be free to move away.
    if (t <= 0.0001 && v2.dot(movement, normal) >= 0) return null;
    return {
        point: v2.create(result.point.x, result.point.y),
        normal,
        t,
    };
}

// explosion push force multiplier
export const EXPLOSION_LOOT_PUSH_FORCE = 6;

const AMMO_OFFSET_X = 1.35;
const AMMO_OFFSET_Y = -0.3;

type LootTierItem = MapDef["lootTable"][string][number];

export class LootBarn {
    loots: Loot[] = [];

    private _cachedTiers: Record<string, () => LootTierItem | undefined> = {};
    private readonly _warnedInvalidLoot = new Set<string>();

    constructor(public game: Game) {}

    update(dt: number) {
        const collisions: Record<string, boolean> = {};

        for (let i = 0; i < this.loots.length; i++) {
            const loot = this.loots[i];
            if (loot.destroyed) {
                this.loots.splice(i, 1);
                i--;
                continue;
            }
            loot.update(dt, collisions);
        }
    }

    clear(): void {
        for (const loot of this.loots) {
            if (!loot.destroyed) loot.destroy();
        }
        this.loots.length = 0;
    }

    splitUpLoot(player: Player, item: string, amount: number, dir: Vec2) {
        const dropCount = Math.floor(amount / 60);
        for (let i = 0; i < dropCount; i++) {
            this.addLoot(item, player.pos, player.layer, 60, undefined, -4, dir);
        }
        if (amount % 60 !== 0)
            this.addLoot(item, player.pos, player.layer, amount % 60, undefined, -4, dir);
    }

    /**
     * spawns loot without ammo attached, use addLoot() if you want the respective ammo to drop alongside the gun
     */
    addLootWithoutAmmo(
        type: string,
        pos: Vec2,
        layer: number,
        count: number,
        pushSpeed?: number,
        dir?: Vec2,
    ) {
        if (!this.isValidLootType(type)) return;
        const loot = new Loot(this.game, type, pos, layer, count, pushSpeed, dir);
        this._addLoot(loot);
    }

    addLoot(
        type: string,
        pos: Vec2,
        layer: number,
        count: number,
        useCountForAmmo?: boolean,
        pushSpeed?: number,
        dir?: Vec2,
        preloadGun?: boolean,
    ) {
        if (!this.isValidLootType(type)) return;
        const loot = new Loot(this.game, type, pos, layer, count, pushSpeed, dir);
        this._addLoot(loot);

        if (preloadGun) {
            loot.isPreloadedGun = true;
        }

        const def = GameObjectDefs[type];
        if (def.type === "gun" && this.isValidLootType(def.ammo, false) && !preloadGun) {
            const ammoCount = useCountForAmmo ? count : def.ammoSpawnCount;
            if (ammoCount <= 0) return;
            const halfAmmo = Math.ceil(ammoCount / 2);

            const leftAmmo = new Loot(
                this.game,
                def.ammo,
                v2.add(pos, v2.create(-AMMO_OFFSET_X, AMMO_OFFSET_Y)),
                layer,
                halfAmmo,
                pushSpeed,
                dir,
            );
            this._addLoot(leftAmmo);

            if (ammoCount - halfAmmo >= 1) {
                const rightAmmo = new Loot(
                    this.game,
                    def.ammo,
                    v2.add(pos, v2.create(AMMO_OFFSET_X, AMMO_OFFSET_Y)),
                    layer,
                    ammoCount - halfAmmo,
                    pushSpeed,
                    dir,
                );
                this._addLoot(rightAmmo);
            }
        }
    }

    private _addLoot(loot: Loot) {
        this.stabilizeSpawnPosition(loot);
        this.game.objectRegister.register(loot);
        this.loots.push(loot);
    }

    private stabilizeSpawnPosition(loot: Loot): void {
        const original = v2.copy(loot.pos);
        for (let pass = 0; pass < 6; pass++) {
            let moved = false;
            const objects = this.game.grid.intersectCollider(loot.collider);
            for (const object of objects) {
                if (
                    object.__type !== ObjectType.Obstacle ||
                    !object.collidable ||
                    object.dead ||
                    !util.sameLayer(object.layer, loot.layer)
                ) {
                    continue;
                }
                const collision = collider.intersectCircle(
                    object.collider,
                    loot.pos,
                    loot.rad,
                );
                if (!collision) continue;
                v2.set(
                    loot.pos,
                    v2.add(loot.pos, v2.mul(collision.dir, collision.pen + 0.01)),
                );
                moved = true;
            }
            this.game.map.clampToMapBounds(loot.pos, loot.rad);
            if (!moved) break;
        }

        if (!this.spawnPositionBlocked(loot)) return;
        // Dense rooms can leave the iterative push trapped between multiple walls.
        // Search outward before registering the object so clients never receive an
        // unreachable item on the far side of a wall.
        for (let ring = 1; ring <= 4; ring++) {
            const radius = ring * Math.max(0.7, loot.rad * 1.7);
            for (let i = 0; i < 24; i++) {
                const angle = (Math.PI * 2 * i) / 24;
                v2.set(
                    loot.pos,
                    v2.add(original, v2.create(Math.cos(angle) * radius, Math.sin(angle) * radius)),
                );
                this.game.map.clampToMapBounds(loot.pos, loot.rad);
                if (!this.spawnPositionBlocked(loot)) return;
            }
        }
        v2.set(loot.pos, original);
        this.game.map.clampToMapBounds(loot.pos, loot.rad);
    }

    private spawnPositionBlocked(loot: Loot): boolean {
        for (const object of this.game.grid.intersectCollider(loot.collider)) {
            if (
                object.__type !== ObjectType.Obstacle ||
                !object.collidable ||
                object.dead ||
                !util.sameLayer(object.layer, loot.layer)
            ) {
                continue;
            }
            if (collider.intersectCircle(object.collider, loot.pos, loot.rad)) return true;
        }
        return false;
    }

    private isValidLootType(type: unknown, warn = true): type is string {
        const def = typeof type === "string" && type.length > 0 ? GameObjectDefs[type] : undefined;
        const valid = Boolean(def && "lootImg" in def);
        if (!valid && warn) {
            const key = String(type ?? "<undefined>");
            if (!this._warnedInvalidLoot.has(key)) {
                this._warnedInvalidLoot.add(key);
                this.game.logger.warn(`Skipping invalid loot type ${key}`);
            }
        }
        return valid;
    }

    private _getLootTable(tier: string): LootTierItem | undefined {
        if (this._cachedTiers[tier]) {
            return this._cachedTiers[tier]();
        }
        const lootTable = this.game.map.mapDef.lootTable[tier];
        if (!Array.isArray(lootTable) || lootTable.length === 0) return undefined;

        const weightedItems = lootTable.filter(
            (item) => Number.isFinite(item.weight) && item.weight > 0,
        );
        if (weightedItems.length === 0) return undefined;

        let total = 0.0;
        for (let i = 0; i < weightedItems.length; i++) {
            total += weightedItems[i].weight;
        }

        function fn() {
            let rng = util.random(0, total);
            let idx = 0;
            while (idx < weightedItems.length - 1 && rng > weightedItems[idx].weight) {
                rng -= weightedItems[idx].weight;
                idx++;
            }
            return weightedItems[idx];
        }
        this._cachedTiers[tier] = fn;
        return fn();
    }

    getLootTable(tier: string, visited = new Set<string>()): Array<LootTierItem> {
        if (!this.game.map.mapDef.lootTable[tier]) {
            this.game.logger.warn(`Unknown loot tier with type ${tier}`);
            return [];
        }
        if (visited.has(tier)) {
            this.game.logger.warn(`Circular loot tier reference ${[...visited, tier].join(" -> ")}`);
            return [];
        }
        visited.add(tier);

        const items: Array<LootTierItem> = [];
        const item = this._getLootTable(tier);
        if (!item || !item.name) return items;

        if (item.name.startsWith("tier_")) {
            items.push(...this.getLootTable(item.name, visited));
        } else if (this.isValidLootType(item.name)) {
            items.push(item);
        }

        return items;
    }
}

export class Loot extends BaseGameObject {
    override readonly __type = ObjectType.Loot;
    bounds: AABB;

    isPreloadedGun = false;
    hasOwner = false;
    ownerId = 0;
    isOld = false;

    layer: number;
    type: string;
    count: number;

    vel = v2.create(0, 0);
    oldPos = v2.create(0, 0);

    collider: Circle;
    rad: number;
    ticks = 0;

    bellowBridge = false;

    constructor(
        game: Game,
        type: string,
        pos: Vec2,
        layer: number,
        count: number,
        pushSpeed = 4,
        dir?: Vec2,
    ) {
        super(game, pos);

        const def = GameObjectDefs[type];
        assert(def !== undefined && "lootImg" in def, `Invalid loot type ${type}`);

        this.layer = layer;
        this.type = type;
        this.count = def.type === "gun" ? 1 : count;

        this.collider = collider.createCircle(pos, GameConfig.lootRadius[def.type]);
        this.collider.pos = this.pos;

        this.rad = this.collider.rad;

        this.bounds = collider.createAabbExtents(
            v2.create(0, 0),
            v2.create(this.rad, this.rad),
        );

        this.push(dir ?? v2.randomUnit(), pushSpeed);
    }

    private sweepAgainstObstacles(start: Vec2, desired: Vec2): LootSweepHit | null {
        const broadphase = collider.createAabb(
            v2.create(
                Math.min(start.x, desired.x) - this.rad,
                Math.min(start.y, desired.y) - this.rad,
            ),
            v2.create(
                Math.max(start.x, desired.x) + this.rad,
                Math.max(start.y, desired.y) + this.rad,
            ),
        );
        let best: LootSweepHit | null = null;
        for (const object of this.game.grid.intersectCollider(broadphase)) {
            if (
                object.__type !== ObjectType.Obstacle ||
                !object.collidable ||
                object.dead ||
                !util.sameLayer(object.layer, this.layer)
            ) {
                continue;
            }
            const hit = sweepLootCircleAgainstCollider(
                start,
                desired,
                this.rad,
                object.collider,
            );
            if (hit && (!best || hit.t < best.t)) best = hit;
        }
        return best;
    }

    update(dt: number, collisions: Record<string, boolean>): void {
        if (this.ticks > 2 && !this.isOld) {
            this.isOld = true;
            this.ticks = 0;
            this.setDirty();
        } else this.ticks++;
        const moving =
            !this.isOld ||
            Math.abs(this.vel.x) > 0.001 ||
            Math.abs(this.vel.y) > 0.001 ||
            !v2.eq(this.oldPos, this.pos);

        if (!moving) return;

        this.oldPos = v2.copy(this.pos);

        const movementPlan = lootMovementPlan(
            Math.hypot(this.vel.x, this.vel.y),
            dt,
            this.rad,
        );
        const movementDt = movementPlan.movementDt;
        const movementSteps = movementPlan.steps;
        const stepDt = movementDt / movementSteps;
        for (let step = 0; step < movementSteps; step++) {
            const stepStart = v2.copy(this.pos);
            const desired = v2.add(stepStart, v2.mul(this.vel, stepDt));
            const sweep = this.sweepAgainstObstacles(stepStart, desired);
            if (sweep) {
                v2.set(this.pos, v2.add(sweep.point, v2.mul(sweep.normal, 0.003)));
                const inwardSpeed = v2.dot(this.vel, sweep.normal);
                if (inwardSpeed < 0) {
                    this.vel = v2.sub(this.vel, v2.mul(sweep.normal, inwardSpeed));
                }
            } else {
                v2.set(this.pos, desired);
            }
            const stepObjects = this.game.grid.intersectCollider(this.collider);
            for (const obj of stepObjects) {
                if (
                    obj.__type !== ObjectType.Obstacle ||
                    !obj.collidable ||
                    obj.dead ||
                    !util.sameLayer(obj.layer, this.layer)
                ) {
                    continue;
                }
                const collision = collider.intersectCircle(
                    obj.collider,
                    this.pos,
                    this.rad,
                );
                if (!collision) continue;
                v2.set(
                    this.pos,
                    v2.add(this.pos, v2.mul(collision.dir, collision.pen + 0.002)),
                );
                const inwardSpeed =
                    this.vel.x * collision.dir.x + this.vel.y * collision.dir.y;
                if (inwardSpeed < 0) {
                    this.vel = v2.sub(this.vel, v2.mul(collision.dir, inwardSpeed));
                }
            }
            this.game.map.clampToMapBounds(this.pos, this.rad);
            this.game.grid.updateObject(this);
        }
        this.vel = v2.mul(this.vel, 1 / (1 + dt * LOOT_DRAG));

        let objs = this.game.grid.intersectCollider(this.collider);

        for (let i = 0; i < objs.length; i++) {
            const obj = objs[i];
            if (obj.__type === ObjectType.Obstacle) {
                if (!obj.collidable) continue;
                if (!util.sameLayer(obj.layer, this.layer)) continue;
                if (obj.dead) continue;

                const collision = collider.intersectCircle(
                    obj.collider,
                    this.pos,
                    this.rad,
                );
                if (collision) {
                    v2.set(
                        this.pos,
                        v2.add(this.pos, v2.mul(collision.dir, collision.pen + 0.001)),
                    );
                }
            } else if (obj.__type === ObjectType.Loot && obj.__id !== this.__id) {
                const hash1 = `${this.__id} ${obj.__id}`;
                const hash2 = `${obj.__id} ${this.__id}`;
                if (collisions[hash1] || collisions[hash2]) continue;
                if (!util.sameLayer(obj.layer, this.layer)) continue;

                const res = coldet.intersectCircleCircle(
                    this.pos,
                    this.collider.rad * 1.25,
                    obj.pos,
                    obj.collider.rad * 1.25,
                );
                if (!res) continue;
                collisions[hash1] = collisions[hash2] = true;

                const force = (res.pen / 2) * LOOT_PUSH_FORCE * dt;
                this.vel = v2.sub(this.vel, v2.mul(res.dir, force));
                obj.vel = v2.add(obj.vel, v2.mul(res.dir, force));
            }
        }

        const originalLayer = this.layer;
        const stair = this.checkStairs(objs, this.rad);
        if (this.layer !== originalLayer) {
            this.setDirty();
        }

        if (this.layer === 0) {
            this.bellowBridge = false;
        }

        if (stair?.lootOnly) {
            this.bellowBridge = true;
        }

        const surface = this.game.map.getGroundSurface(this.pos, this.layer);
        let finalRiver: River | undefined;
        if ((this.layer === 0 && surface.river) || this.bellowBridge) {
            const rivers = this.game.map.terrain.rivers;
            for (let i = 0; i < rivers.length; i++) {
                const river = rivers[i];
                if (
                    coldet.testPointAabb(this.pos, river.aabb.min, river.aabb.max) &&
                    math.pointInsidePolygon(this.pos, river.waterPoly)
                ) {
                    finalRiver = river;
                    break;
                }
            }
        }
        if (finalRiver) {
            const tangent = finalRiver.spline.getTangent(
                finalRiver.spline.getClosestTtoPoint(this.pos),
            );
            this.push(tangent, 0.5 * dt);
        }

        if (!v2.eq(this.oldPos, this.pos)) {
            this.setPartDirty();
            this.game.grid.updateObject(this);
        }

        this.game.map.clampToMapBounds(this.pos, this.rad);
    }

    push(dir: Vec2, velocity: number): void {
        this.vel = v2.add(this.vel, v2.mul(dir, velocity));
    }
}
