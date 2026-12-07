import type { NavigationRuntime } from "../../navigation/index.js";
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture, registry, type FakeStack } from "../../test-support/bot.js";
import type { Entity } from "../../test-support/hunt-mob.js";
import { fishCheckpointSchema } from "../checkpoint-schemas.js";
import { fish, formatFishResult, type FishDependencies } from "./fish.js";
import { parseFishRequest } from "./contract.js";

/**
 * The shore these tests fish from: water at (0, 64, 0), a dry supported shore
 * cell at (1, 64, 0), and the bot already standing on it, so no test's subject
 * is the approach walk. Casts run on a virtual clock - every cast spends a
 * second of it - and the observation window is short enough to lapse for real.
 */
function fishingShore(options: { readonly carryRod?: boolean; readonly blocks?: Record<string, string> } = {}) {
  const items: FakeStack[] =
    options.carryRod === false ? [] : [{ name: "fishing_rod", count: 1, durabilityUsed: 0, maxDurability: 64 }];
  const bot = botFixture({
    items,
    position: { x: 1.5, y: 64, z: 0.5 },
    blocks: { "0,64,0": "water", ...options.blocks },
    groundY: 63,
  });
  bot.heldItem = (items.find((item) => item.name === "fishing_rod") ?? null) as never;
  return { bot, items };
}

/** A navigation double whose walk over a drop proves the pickup into inventory. */
function pickupWalker(bot: ReturnType<typeof botFixture>, items: FakeStack[], itemName: string) {
  const navigate: NavigationRuntime["navigate"] = async () => {
    items.push({ name: itemName, count: 1, type: registry.itemsByName[itemName]!.id, stackSize: 64 });
    bot.inventory.emit("updateSlot", 40, null, items.at(-1));
    return { status: "completed", elapsedMs: 0 };
  };
  return { navigate } as unknown as NavigationRuntime;
}

/** One caught drop as an entity at a position near the bot. */
function drop(bot: ReturnType<typeof botFixture>, id: number, itemName: string, position: Vec3): Entity {
  const entity = {
    id,
    isValid: true,
    position,
    getDroppedItem: () => ({ name: itemName, count: 1 }),
  } as Entity;
  bot.entities[id] = entity;
  return entity;
}

/**
 * Dependencies on a virtual clock: every cast spends a second of it, so a test
 * shapes how many casts fit inside `max_ms` without real time. `onCast` runs
 * after the clock moved and may throw (a lost bobber) or hang (an interruption).
 */
function fishingDependencies(
  hooks: { readonly onCast?: (cast: number) => void | Promise<void> } = {},
): FishDependencies {
  let clock = 0;
  let casts = 0;
  return {
    cast: async () => {
      clock += 1_000;
      casts += 1;
      await hooks.onCast?.(casts);
    },
    now: () => clock,
    catchTimeoutMs: 60_000,
    catchObservationMs: 5,
  };
}

const waterRequest = { count: 1, maxMs: 10_000, water: { x: 0, y: 64, z: 0 } };

test("parses the request: bounded count, bounded budget, and a water cell given all together or not at all", () => {
  assert.deepEqual(parseFishRequest({}), { count: 1, maxMs: 240_000 });
  assert.deepEqual(parseFishRequest({ count: 3, max_ms: 60_000, x: -66, y: 58, z: -98 }), {
    count: 3,
    maxMs: 60_000,
    water: { x: -66, y: 58, z: -98 },
  });
  assert.throws(() => parseFishRequest({ count: 0 }));
  assert.throws(() => parseFishRequest({ count: 9 }), "the catch count is bounded at 8");
  assert.throws(() => parseFishRequest({ max_ms: 0 }));
  assert.throws(() => parseFishRequest({ max_ms: 300_001 }), "the budget stays under the loop's action wait");
  assert.throws(() => parseFishRequest({ x: 1, y: 2 }), "x, y and z are given together or not at all");
  assert.throws(() => parseFishRequest({ y: 2, z: 3 }));
  assert.throws(() => parseFishRequest({ not_an_argument: true }), "a misspelt argument is refused, not ignored");
});

test("refuses without a carried rod before moving or casting, and names the recipe", async () => {
  const { bot } = fishingShore({ carryRod: false });
  let casts = 0;
  const result = await fish(
    bot,
    {} as NavigationRuntime,
    waterRequest,
    {},
    fishingDependencies({ onCast: () => { casts += 1; } }),
  );
  assert.equal(result.status, "failed");
  assert.match(result.error, /^\[FISH_NO_ROD\]/);
  assert.match(result.error, /3 sticks \+ 2 string/);
  assert.equal(casts, 0, "the refusal happens before the first cast");
  assert.equal(result.fish.water, null);
  assert.equal(result.fish.casts, 0);
});

test("refuses a water cell that is unloaded, not water, or without a dry shore", async () => {
  const dependencies = fishingDependencies();
  const unloadedBot = fishingShore({ blocks: { "4096,64,4096": "void" } });
  const unloaded = await fish(
    unloadedBot.bot,
    {} as NavigationRuntime,
    { count: 1, maxMs: 10_000, water: { x: 4096, y: 64, z: 4096 } },
    {},
    dependencies,
  );
  assert.equal(unloaded.status, "failed");
  assert.match(unloaded.error, /^\[FISH_WATER_UNLOADED\]/);

  const { items } = fishingShore();
  const solid = fishingShore({ blocks: { "3,64,0": "stone" } });
  const stone = await fish(
    solid.bot,
    {} as NavigationRuntime,
    { count: 1, maxMs: 10_000, water: { x: 3, y: 64, z: 0 } },
    {},
    dependencies,
  );
  assert.equal(stone.status, "failed");
  assert.match(stone.error, /^\[FISH_NOT_WATER\].*stone/);

  // Every neighbour of this pond cell is stone: no dry, supported shore.
  const walled = fishingShore({
    blocks: { "1,64,0": "stone", "-1,64,0": "stone", "0,64,1": "stone", "0,64,-1": "stone" },
  });
  const noShore = await fish(walled.bot, {} as NavigationRuntime, waterRequest, {}, dependencies);
  assert.equal(noShore.status, "failed");
  assert.match(noShore.error, /^\[FISH_NO_SHORE\]/);
  assert.equal(items.length, 1, "the refusals leave the carried rod untouched");
});

test("counts a catch only when the inventory gain is observed, and moves on when it is not", async () => {
  const { bot, items } = fishingShore();
  const navigation = pickupWalker(bot, items, "cod");
  const dependencies = fishingDependencies({
    onCast: (cast) => {
      // Only the first cast reels a cod in; every later reel lands nothing
      // observable, and an empty bobber is not evidence.
      if (cast === 1) drop(bot, 50, "cod", new Vec3(2.5, 64.2, 0.5));
    },
  });

  const result = await fish(bot, navigation, { count: 2, maxMs: 2_500, water: { x: 0, y: 64, z: 0 } }, {}, dependencies);

  assert.equal(result.status, "partial", "one landed catch settles the session as partial at the budget");
  assert.match(result.error, /^\[FISH_SESSION_TIMEOUT\].*1\/2/);
  assert.equal(result.fish.landed, 1);
  assert.equal(result.fish.failed, 2);
  assert.equal(result.fish.casts, 3);
  assert.equal(result.fish.recasts, 0);
  assert.deepEqual(result.fish.catches[0], {
    item: "cod",
    position: { x: 2.5, y: 64.2, z: 0.5 },
    pickup: "inventory_delta",
    durabilityUsed: 0,
    durabilityLeft: 64,
  });
  assert.equal(result.fish.catches[1]?.pickup, "not_observed", "a reel that resolves with nothing observable is not a catch");
  assert.equal(result.fish.catches[1]?.item, null);
  assert.equal(result.fish.inventoryBefore, 1, "the rod alone was carried before the first cast");
  assert.equal(result.fish.inventoryAfter, 2);
  assert.match(formatFishResult(result), /cod - inventory_delta at 2\.5, 64\.2, 0\.5/);
});

test("counts an inventory gain with no drop entity as a landed auto pickup", async () => {
  const { bot, items } = fishingShore();
  const dependencies = fishingDependencies({
    onCast: () => {
      // The reel goes straight into the inventory: no entity ever spawns.
      items.push({ name: "salmon", count: 1, type: registry.itemsByName.salmon!.id, stackSize: 64 });
      bot.inventory.emit("updateSlot", 40, null, items.at(-1));
    },
  });

  const result = await fish(bot, {} as NavigationRuntime, waterRequest, {}, dependencies);

  assert.equal(result.status, "succeeded");
  assert.equal(result.fish.landed, 1);
  assert.equal(result.fish.catches[0]?.pickup, "auto_pickup");
  assert.equal(result.fish.catches[0]?.item, null, "with no drop entity there is no readable registry name");
  assert.equal(result.fish.catches[0]?.position, null);
  assert.equal(result.fish.inventoryAfter, 2);
});

test("re-casts once when the bobber is lost, and the landed catch survives a later interruption", async () => {
  const { bot, items } = fishingShore();
  const navigation = pickupWalker(bot, items, "cod");
  let thirdCastStarted!: () => void;
  const reachedThird = new Promise<void>((resolve) => {
    thirdCastStarted = resolve;
  });
  const controller = new AbortController();
  const dependencies = fishingDependencies({
    onCast: async (cast) => {
      if (cast === 1) throw new Error("Fishing cancelled");
      if (cast === 2) {
        // The re-cast reels: the dropped cod is walked over and counted.
        drop(bot, 50, "cod", new Vec3(2.5, 64.2, 0.5));
        return;
      }
      // The next round's first cast hangs until the reflex takes the body.
      thirdCastStarted();
      await new Promise<void>(() => undefined);
    },
  });

  const pending = fish(bot, navigation, { count: 3, maxMs: 10_000, water: { x: 0, y: 64, z: 0 } }, { signal: controller.signal }, dependencies);
  await reachedThird;
  controller.abort(new Error("a hunger reflex took the body"));
  const result = await pending;

  assert.equal(result.status, "partial", "the landed catch survives the interruption");
  assert.match(result.error, /^\[FISH_INTERRUPTED\].*1\/3 catches: a hunger reflex took the body/);
  assert.equal(result.fish.landed, 1);
  assert.equal(result.fish.casts, 3);
  assert.equal(result.fish.recasts, 1, "exactly one re-cast followed the lost bobber");
  assert.equal(result.fish.catches[0]?.pickup, "inventory_delta");
});

test("fails a catch after two lost casts and casts again on the next round", async () => {
  const { bot } = fishingShore();
  let thirdCastStarted!: () => void;
  const reachedThird = new Promise<void>((resolve) => {
    thirdCastStarted = resolve;
  });
  const controller = new AbortController();
  const dependencies = fishingDependencies({
    onCast: async (cast) => {
      if (cast <= 2) throw new Error("Fishing cancelled");
      // The third cast is the next round's first: it hangs until the abort.
      thirdCastStarted();
      await new Promise<void>(() => undefined);
    },
  });

  const pending = fish(bot, {} as NavigationRuntime, { count: 3, maxMs: 10_000, water: { x: 0, y: 64, z: 0 } }, { signal: controller.signal }, dependencies);
  await reachedThird;
  controller.abort(new Error("the session stopped the request"));
  const result = await pending;

  assert.equal(result.status, "cancelled", "with nothing landed the interruption reports the cancellation itself");
  assert.match(result.error, /^\[FISH_INTERRUPTED\].*0\/3/);
  assert.equal(result.fish.casts, 3);
  assert.equal(result.fish.recasts, 1, "one re-cast inside the lost catch, none after");
  assert.equal(result.fish.failed, 1);
  assert.equal(result.fish.catches[0]?.pickup, "not_observed");
  assert.equal(result.fish.landed, 0);
});

test("settles an interruption with the catches that landed and a checkpoint the runner can read", async () => {
  const { bot, items } = fishingShore();
  const navigation = pickupWalker(bot, items, "cod");
  let secondCastStarted!: () => void;
  const reachedSecond = new Promise<void>((resolve) => {
    secondCastStarted = resolve;
  });
  const controller = new AbortController();
  let readProgress: (() => import("../../session/request.js").RequestEvidence) | undefined;
  const dependencies = fishingDependencies({
    onCast: async (cast) => {
      if (cast === 1) {
        drop(bot, 50, "cod", new Vec3(2.5, 64.2, 0.5));
        return;
      }
      // The second cast hangs: the reflex interrupts mid-cast.
      secondCastStarted();
      await new Promise<void>(() => undefined);
    },
  });

  const pending = fish(
    bot,
    navigation,
    { count: 2, maxMs: 10_000, water: { x: 0, y: 64, z: 0 } },
    { signal: controller.signal, observeProgress: (read) => { readProgress = read; } },
    dependencies,
  );
  await reachedSecond;
  controller.abort(new Error("a skeleton shot the bot"));
  const result = await pending;

  assert.equal(result.status, "partial");
  assert.match(result.error, /^\[FISH_INTERRUPTED\].*1\/2 catches: a skeleton shot the bot/);
  assert.equal(result.fish.landed, 1);
  assert.equal(result.fish.casts, 2, "the interrupted cast still counts as a cast");
  assert.equal(result.fish.catches.length, 1, "the interrupted catch records nothing it did not observe");
  assert.ok(readProgress, "the session registered its progress reader");
  const evidence = readProgress!();
  // The runner parses the checkpoint against the declared schema; this must not throw.
  const checkpoint = fishCheckpointSchema.parse(evidence.checkpoint);
  assert.equal(checkpoint.phase, "settling");
  assert.equal(checkpoint.landed, 1);
  assert.deepEqual(checkpoint.water, { x: 0, y: 64, z: 0 });
  assert.equal(evidence.completion.observed, false);
});

test("reports the rod's durability per catch and in the session evidence", async () => {
  const { bot, items } = fishingShore();
  const rod = items.find((item) => item.name === "fishing_rod")!;
  rod.durabilityUsed = 10;
  const navigation = pickupWalker(bot, items, "cod");
  const dependencies = fishingDependencies({
    onCast: (cast) => {
      // Vanilla wears the rod one point per use, and the worn stack is the held one.
      rod.durabilityUsed = (rod.durabilityUsed as number) + 1;
      drop(bot, 50 + cast, cast === 1 ? "cod" : "salmon", new Vec3(2.5, 64.2, 0.5));
    },
  });

  const result = await fish(bot, navigation, { count: 2, maxMs: 10_000, water: { x: 0, y: 64, z: 0 } }, {}, dependencies);

  assert.equal(result.status, "succeeded");
  assert.deepEqual(
    result.fish.catches.map(({ item, durabilityUsed, durabilityLeft }) => ({ item, durabilityUsed, durabilityLeft })),
    [
      { item: "cod", durabilityUsed: 11, durabilityLeft: 53 },
      { item: "salmon", durabilityUsed: 12, durabilityLeft: 52 },
    ],
  );
  assert.equal(result.fish.durabilityUsed, 12);
  assert.equal(result.fish.durabilityLeft, 52);
  assert.match(formatFishResult(result), /52 left \(12 used\)/);
});

test("settles partial with the rod-broke stop when the rod breaks mid-session", async () => {
  const { bot, items } = fishingShore();
  const rod = items.find((item) => item.name === "fishing_rod")!;
  rod.durabilityUsed = 63;
  const navigation = pickupWalker(bot, items, "cod");
  const dependencies = fishingDependencies({
    onCast: (cast) => {
      drop(bot, 50 + cast, "cod", new Vec3(2.5, 64.2, 0.5));
      if (cast === 1) {
        // The catch that spends the last point breaks the rod with it.
        rod.durabilityUsed = 64;
        items.splice(items.indexOf(rod), 1);
        bot.heldItem = null;
      }
    },
  });

  const result = await fish(bot, navigation, { count: 2, maxMs: 10_000, water: { x: 0, y: 64, z: 0 } }, {}, dependencies);

  assert.equal(result.status, "partial");
  assert.match(result.error, /^\[FISH_ROD_BROKE\].*1\/2/);
  assert.equal(result.fish.landed, 1);
  assert.equal(result.fish.durabilityLeft, null, "a broken rod cannot report wear");
});

test("walks to the shore cell when the bot stands away from the water", async () => {
  const { bot, items } = fishingShore();
  bot.entity.position = new Vec3(10.5, 64, 0.5);
  let walks = 0;
  const navigation = {
    navigate: async () => {
      walks += 1;
      if (walks === 1) {
        // The approach walk carries the bot to the shore cell.
        bot.entity.position = new Vec3(1.5, 64, 0.5);
      } else {
        // The pickup walk proves the dropped cod into the inventory.
        items.push({ name: "cod", count: 1, type: registry.itemsByName.cod!.id, stackSize: 64 });
        bot.inventory.emit("updateSlot", 40, null, items.at(-1));
      }
      return { status: "completed", elapsedMs: 10 };
    },
  } as unknown as NavigationRuntime;
  const dependencies = fishingDependencies({
    onCast: () => {
      drop(bot, 50, "cod", new Vec3(2.5, 64.2, 0.5));
    },
  });

  const result = await fish(bot, navigation, waterRequest, {}, dependencies);
  assert.equal(walks, 2, "the approach walks once to the shore, the pickup walks once over the drop");
  assert.equal(result.status, "succeeded");

  // A route that stops without reaching the shore ends the session, not the water.
  const stranded = fishingShore();
  stranded.bot.entity.position = new Vec3(10.5, 64, 0.5);
  const stopped = {
    navigate: async () => ({ status: "stopped", reason: "no path; the shore is across open water", elapsedMs: 10 }),
  } as unknown as NavigationRuntime;
  const refusal = await fish(stranded.bot, stopped, waterRequest, {}, fishingDependencies());
  assert.equal(refusal.status, "failed");
  assert.match(refusal.error, /^\[FISH_APPROACH_STOPPED\].*no path/);
  assert.deepEqual(refusal.fish.water, { x: 0, y: 64, z: 0 });
});

test("a session whose casts all fail truthfully times out at the budget", async () => {
  const { bot } = fishingShore();
  const dependencies = fishingDependencies({
    onCast: () => {
      throw new Error("Fishing cancelled");
    },
  });

  // Every cast is lost; the first catch re-casts once and fails, and the
  // budget ends the session before a second catch completes.
  const result = await fish(bot, {} as NavigationRuntime, { count: 1, maxMs: 1_500, water: { x: 0, y: 64, z: 0 } }, {}, dependencies);

  assert.equal(result.status, "failed");
  assert.match(result.error, /^\[FISH_SESSION_TIMEOUT\].*0\/1/);
  assert.equal(result.fish.landed, 0);
  assert.equal(result.fish.failed, 1);
  assert.equal(result.fish.casts, 2, "one cast and one re-cast inside the lost catch");
  assert.equal(result.fish.recasts, 1);
});