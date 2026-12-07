/**
 * `fish`: the Overworld food route for water that is already loaded.
 *
 * A hunt walks a food animal down; this stands still and waits for the water
 * to offer. The whole action is one observed transaction per catch: cast,
 * hold the cast until the bite particle reels it, walk over the drop the
 * bobber releases, and count the catch only when the inventory gain is
 * observed - the same evidence standard `collect_mob_drop` holds its drops to.
 * A bobber that empties without a witnessed gain proves nothing, and the
 * Mineflayer fishing plugin drops the catch as an item entity the bot must
 * reach itself.
 *
 * The session is bounded three ways - the requested count, `max_ms`, and
 * interruption - and settles with whatever landed, because a survival reflex
 * that takes the body mid-cast is a normal ending here, not a failure: the
 * next tick re-offers the water and the banked fish are already banked.
 */
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { createMovements, occupyGoal, type NavigationRuntime } from "../../navigation/index.js";
import { pickupObservedItem, type ObservedItemPickupResult } from "../../navigation/processes/item-pickup.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { waitForSignal } from "../../utils/signals.js";
import {
  DROPPED_ITEM_OBSERVATION_EVENTS,
  droppedItemName,
  findNewItemEntity,
  snapshotEntityIds,
} from "../../world/dropped-items.js";
import { findLoadedBlocksByName } from "../../world/loaded-block-scan.js";
import { HORIZONTAL } from "../../world/liquid.js";
import { isDryPlacementSite, supportsFlatPlacement } from "../../world/block-classification.js";
import { defineAction, type ActionContext } from "../action.js";
import { fishCheckpointSchema } from "../checkpoint-schemas.js";
import { describeNavigation } from "../navigation-result.js";
import {
  FISH,
  FISH_DESCRIPTION,
  fishInputSchema,
  fishOutcomes,
  fishResultSchema,
  parseFishRequest,
  type FishCatch,
  type FishEvidence,
  type FishRequest,
  type FishResult,
} from "./contract.js";

/**
 * How far a cast can carry its catch from the bot. The bobber flies a few
 * blocks out and the drop lands where it floats, so the entity is searched for
 * around the bot rather than at a bobber position the plugin does not publish.
 */
const CATCH_OBSERVATION_RADIUS = 12;
/** The action's own water scan, matching the loop's perception radius. */
const WATER_SCAN_RADIUS = 64;
/** How many nearest water cells one scan keeps; the rest are not needed. */
const WATER_SCAN_LIMIT = 256;
/**
 * One catch's bound, re-cast included: the vanilla bite wait is random 5-30 s,
 * and a lost bobber costs one more of those, so 75 s covers both with margin.
 */
const DEFAULT_CATCH_TIMEOUT_MS = 75_000;
/** How long a resolved reel is given to produce an observable catch. */
const DEFAULT_CATCH_OBSERVATION_MS = 3_000;
/** How close the bot must stand to the shore cell for a cast from here to reach the water. */
const SHORE_REACH = 2;

/** The engine the cast runs on and the clock the session is judged by. Tests replace both. */
export interface FishDependencies {
  /** One cast. Production is Mineflayer's `bot.fish()`: cast, hold until the bite, reel. */
  readonly cast: (bot: Bot) => Promise<void>;
  /** Monotonic, not the wall clock: a session budget read off `Date.now` moves with NTP. */
  readonly now: () => number;
  /** Bound on one catch, one re-cast included; production is about 75 s. */
  readonly catchTimeoutMs?: number;
  /** How long a resolved reel gets to produce an observable catch. */
  readonly catchObservationMs?: number;
}

const productionDependencies: FishDependencies = {
  cast: (bot) => bot.fish(),
  now: () => performance.now(),
};

interface FishSpot {
  readonly water: Vec3;
  readonly shore: Vec3;
}

interface CatchState {
  landed: number;
  failed: number;
  casts: number;
  recasts: number;
  catches: FishCatch[];
}

type Verdict =
  | { readonly kind: "collected" }
  | { readonly kind: "timeout" }
  | { readonly kind: "interrupted"; readonly reason: string }
  | { readonly kind: "rod_broke" }
  | { readonly kind: "inventory_full" }
  | { readonly kind: "failed"; readonly error: string };

/** A cast that outlived its bound: the bobber is still out there. */
class CastTimeout extends Error {}

function carriedItemCount(bot: Bot): number {
  return bot.inventory.items().reduce((total, item) => total + item.count, 0);
}

function rodStack(bot: Bot): Item | null {
  return bot.inventory.items().find((item) => item.name === "fishing_rod") ?? null;
}

/**
 * The rod's wear as the server reports it. The held rod is the one being
 * fished with; an unheld rod in the inventory is the same stack before the
 * first equip. A stack that cannot say how worn it is reports null rather
 * than a guessed zero.
 */
function readRodDurability(bot: Bot): { readonly durabilityUsed: number | null; readonly durabilityLeft: number | null } {
  const rod =
    bot.heldItem?.name === "fishing_rod"
      ? bot.heldItem
      : bot.inventory.items().find((item) => item.name === "fishing_rod");
  const used = rod?.durabilityUsed;
  const max = rod?.maxDurability;
  if (typeof used !== "number" || typeof max !== "number") return { durabilityUsed: null, durabilityLeft: null };
  return { durabilityUsed: used, durabilityLeft: Math.max(0, max - used) };
}

function abortReason(signal?: AbortSignal): string {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason.message;
  return reason === undefined ? "the session stopped the request" : String(reason);
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** A cell the bot can stand in beside the water: dry, entered, headroom, supported. */
function standableShore(bot: Bot, cell: Vec3): boolean {
  return (
    isDryPlacementSite(bot.blockAt(cell)) &&
    isDryPlacementSite(bot.blockAt(cell.offset(0, 1, 0))) &&
    supportsFlatPlacement(bot.blockAt(cell.offset(0, -1, 0)))
  );
}

function waterlogged(bot: Bot, cell: Vec3): boolean {
  const properties = (bot.blockAt(cell)?.getProperties?.() ?? {}) as Record<string, unknown>;
  return properties.waterlogged === true || properties.waterlogged === "true";
}

/**
 * The water cell to fish and the shore cell to stand on. A cell the caller
 * named is taken as given; without one, every loaded water state inside the
 * scan radius is a candidate, nearest first, and the first with a dry
 * supported neighbour wins. Waterlogged water is skipped: the server will not
 * let a bobber enter it, so a bite there never comes.
 */
async function findSpot(bot: Bot, request: FishRequest): Promise<FishSpot | { readonly failure: string }> {
  let candidates: readonly Vec3[];
  if (request.water !== undefined) {
    const cell = new Vec3(request.water.x, request.water.y, request.water.z);
    const block = bot.blockAt(cell);
    if (!block) return { failure: fishOutcomes.waterUnloaded(request.water) };
    if (block.name !== "water") return { failure: fishOutcomes.notWater(request.water, block.name) };
    candidates = [cell];
  } else {
    const water = bot.registry.blocksByName.water;
    if (!water) return { failure: fishOutcomes.noWater(WATER_SCAN_RADIUS) };
    const stateIds = new Set<number>();
    for (let stateId = water.minStateId; stateId <= water.maxStateId; stateId += 1) stateIds.add(stateId);
    const matches = await findLoadedBlocksByName(bot, {
      center: bot.entity.position,
      radius: WATER_SCAN_RADIUS,
      limit: WATER_SCAN_LIMIT,
      names: [{ name: "water", stateIds }],
    });
    candidates = matches[0]?.positions ?? [];
  }
  for (const water of candidates) {
    if (waterlogged(bot, water)) continue;
    for (const direction of HORIZONTAL) {
      const shore = water.offset(direction.x, 0, direction.z);
      if (standableShore(bot, shore)) return { water: water.clone(), shore };
    }
  }
  return {
    failure:
      request.water !== undefined ? fishOutcomes.noShore(request.water) : fishOutcomes.noWater(WATER_SCAN_RADIUS),
  };
}

/** Walk to the shore cell beside the water; the bot must not step away mid-cast. */
async function approachShore(
  bot: Bot,
  navigation: NavigationRuntime,
  spot: FishSpot,
  context: ActionContext,
): Promise<string | null> {
  const shore = new Vec3(spot.shore.x + 0.5, spot.shore.y, spot.shore.z + 0.5);
  if (bot.entity.position.distanceTo(shore) <= SHORE_REACH) return null;
  const route = await navigation.navigate({
    movements: createMovements(bot),
    goal: occupyGoal({ x: spot.shore.x, y: spot.shore.y, z: spot.shore.z }, 2),
    signal: context.signal,
  });
  return bot.entity.position.distanceTo(shore) <= SHORE_REACH ? null : describeNavigation(route);
}

/** Face the water before every cast: the bobber flies where the bot looks. */
async function faceWater(bot: Bot, water: Vec3): Promise<void> {
  try {
    await bot.lookAt(water.offset(0.5, 0.5, 0.5));
  } catch {
    // Facing is best effort; the cast still flies wherever the bot looks.
  }
}

/**
 * One cast, bounded by the catch's deadline and the session's abort. The
 * abandoned cast keeps its own rejection handlers, so a late `Fishing
 * cancelled` after a timeout or an interruption is never unhandled.
 */
function boundedCast(
  cast: Promise<void>,
  castDeadline: number,
  dependencies: FishDependencies,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (cause?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (cause !== undefined) reject(cause instanceof Error ? cause : new Error(String(cause)));
      else resolve();
    };
    const onAbort = () => done(signal?.reason);
    timer = setTimeout(() => done(new CastTimeout()), Math.max(0, castDeadline - dependencies.now()));
    void cast.then(
      () => done(),
      (cause) => done(cause),
    );
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A timed-out cast leaves the bobber in the water, and the next right-click
 * retrieves it instead of casting. Retrieve it here - while the timeout is
 * still the freshest fact - so the next cast is a cast. Best effort only:
 * the body may already belong to a reflex.
 */
function reelInStrayBobber(bot: Bot): void {
  if (bot.heldItem?.name !== "fishing_rod") return;
  try {
    bot.activateItem();
  } catch {
    // The bobber is already gone.
  }
}

function recordFailedCatch(state: CatchState, bot: Bot): void {
  state.failed += 1;
  const durability = readRodDurability(bot);
  state.catches.push({ item: null, position: null, pickup: "not_observed", ...durability });
}

/**
 * One catch: cast (re-casting once on a lost bobber), then prove the drop by
 * an observed inventory gain. Returns whether the catch landed, failed, or
 * the session was interrupted underneath it.
 */
async function landOneCatch(
  bot: Bot,
  navigation: NavigationRuntime,
  dependencies: FishDependencies,
  context: ActionContext,
  spot: FishSpot,
  state: CatchState,
  deadline: number,
): Promise<"landed" | "failed" | "interrupted" | "inventory_full"> {
  const baseline = snapshotEntityIds(bot);
  const totalBefore = carriedItemCount(bot);
  const catchTimeoutMs = dependencies.catchTimeoutMs ?? DEFAULT_CATCH_TIMEOUT_MS;
  const catchObservationMs = dependencies.catchObservationMs ?? DEFAULT_CATCH_OBSERVATION_MS;
  const castDeadline = Math.min(deadline, dependencies.now() + catchTimeoutMs);
  let reCasted = false;

  while (true) {
    state.casts += 1;
    try {
      await faceWater(bot, spot.water);
      await boundedCast(dependencies.cast(bot), castDeadline, dependencies, context.signal);
      break;
    } catch (cause) {
      if (context.signal?.aborted) return "interrupted";
      if (cause instanceof CastTimeout) {
        reelInStrayBobber(bot);
        recordFailedCatch(state, bot);
        return "failed";
      }
      // The plugin rejects with `Fishing cancelled` when the bobber entity is
      // destroyed - the bot moved, an interruption reached it, or the server
      // ended the cast. Re-cast once; a second loss fails the catch.
      if (!reCasted && dependencies.now() < castDeadline && dependencies.now() < deadline) {
        reCasted = true;
        state.recasts += 1;
        continue;
      }
      recordFailedCatch(state, bot);
      return "failed";
    }
  }

  // The reel resolved. The plugin does not pick the catch up: it dropped as an
  // item entity where the bobber floated, so the gain is proved by walking it,
  // never by the empty bobber.
  const sighting = await waitForSignal(
    () => {
      if (carriedItemCount(bot) > totalBefore) return { kind: "auto" as const };
      const entity = findNewItemEntity(bot, {
        baseline,
        source: bot.entity.position,
        maxDistance: CATCH_OBSERVATION_RADIUS,
      });
      return entity ? { kind: "entity" as const, entity } : null;
    },
    [bot, bot.inventory],
    [...DROPPED_ITEM_OBSERVATION_EVENTS, "updateSlot"],
    { timeoutMs: catchObservationMs, context },
  );
  if (context.signal?.aborted) return "interrupted";
  if (!sighting) {
    recordFailedCatch(state, bot);
    return "failed";
  }
  if (sighting.kind === "auto") {
    state.landed += 1;
    const durability = readRodDurability(bot);
    state.catches.push({ item: null, position: null, pickup: "auto_pickup", ...durability });
    return "landed";
  }

  const entity = bot.entities[sighting.entity.id];
  const itemName = entity ? droppedItemName(entity) : null;
  const position = { x: sighting.entity.position.x, y: sighting.entity.position.y, z: sighting.entity.position.z };
  const before = carriedItemCount(bot);
  let pickup: ObservedItemPickupResult;
  try {
    pickup = await pickupObservedItem(bot, {
      entityId: sighting.entity.id,
      movements: createMovements(bot),
      navigate: navigation.navigate,
      hasArrived: () => carriedItemCount(bot) > before,
      signal: context.signal,
    });
  } catch (cause) {
    if (context.signal?.aborted) return "interrupted";
    recordFailedCatch(state, bot);
    return "failed";
  }
  const durability = readRodDurability(bot);
  if (pickup.kind === "collected") {
    state.landed += 1;
    state.catches.push({ item: itemName, position, pickup: "inventory_delta", ...durability });
    return "landed";
  }
  if (pickup.kind === "inventory_full") {
    recordFailedCatch(state, bot);
    return "inventory_full";
  }
  // `not_collected` and `item_gone`: the drop was not walked into the
  // inventory, and an unobserved gain is not a catch.
  recordFailedCatch(state, bot);
  return "failed";
}

function evidence(
  bot: Bot,
  request: FishRequest,
  state: CatchState,
  spot: FishSpot | null,
  inventoryBefore: number,
): FishEvidence {
  const durability = readRodDurability(bot);
  return {
    water: spot === null ? null : { x: spot.water.x, y: spot.water.y, z: spot.water.z },
    shore: spot === null ? null : { x: spot.shore.x, y: spot.shore.y, z: spot.shore.z },
    requested: request.count,
    landed: state.landed,
    failed: state.failed,
    casts: state.casts,
    recasts: state.recasts,
    catches: state.catches,
    durabilityUsed: durability.durabilityUsed,
    durabilityLeft: durability.durabilityLeft,
    inventoryBefore,
    inventoryAfter: carriedItemCount(bot),
  };
}

function settle(
  bot: Bot,
  request: FishRequest,
  state: CatchState,
  spot: FishSpot | null,
  inventoryBefore: number,
  verdict: Verdict,
): FishResult {
  const observed = evidence(bot, request, state, spot, inventoryBefore);
  if (verdict.kind === "collected") return { status: "succeeded", fish: observed };
  switch (verdict.kind) {
    case "timeout":
      return {
        status: state.landed > 0 ? "partial" : "failed",
        error: fishOutcomes.sessionTimeout(state.landed, request.count, request.maxMs),
        fish: observed,
      };
    case "interrupted":
      // With nothing landed the session reports the cancellation itself: a
      // model cancellation stays `cancelled`, and a reflex hand-back is
      // reported finished-unfinished by the runner with its own reason.
      return {
        status: state.landed > 0 ? "partial" : "cancelled",
        error: fishOutcomes.interrupted(state.landed, request.count, verdict.reason),
        fish: observed,
      };
    case "rod_broke":
      return {
        status: state.landed > 0 ? "partial" : "failed",
        error: fishOutcomes.rodBroke(state.landed, request.count),
        fish: observed,
      };
    case "inventory_full":
      return {
        status: state.landed > 0 ? "partial" : "failed",
        error: fishOutcomes.inventoryFull(state.landed, request.count),
        fish: observed,
      };
    default:
      return { status: "failed", error: verdict.error, fish: observed };
  }
}

/** Cast, hold, reel, prove: one bounded fishing session that settles with what landed. */
export async function fish(
  bot: Bot,
  navigation: NavigationRuntime,
  request: FishRequest,
  context: ActionContext,
  dependencies: FishDependencies,
): Promise<FishResult> {
  context.signal?.throwIfAborted();
  const inventoryBefore = carriedItemCount(bot);
  const state: CatchState = { landed: 0, failed: 0, casts: 0, recasts: 0, catches: [] };

  if (rodStack(bot) === null)
    return settle(bot, request, state, null, inventoryBefore, { kind: "failed", error: fishOutcomes.noRod() });

  if (bot.heldItem?.name !== "fishing_rod") {
    try {
      await bot.equip(rodStack(bot)!, "hand");
    } catch (cause) {
      context.signal?.throwIfAborted();
      return settle(bot, request, state, null, inventoryBefore, {
        kind: "failed",
        error: fishOutcomes.equipFailed(cause),
      });
    }
  }

  const found = await findSpot(bot, request);
  if ("failure" in found)
    return settle(bot, request, state, null, inventoryBefore, { kind: "failed", error: found.failure });
  const spot = found;

  let phase = "approaching";
  context.observeProgress?.(() => ({
    baseline: { inventoryBefore },
    checkpoint: {
      phase,
      requested: request.count,
      landed: state.landed,
      failed: state.failed,
      casts: state.casts,
      water: { x: spot.water.x, y: spot.water.y, z: spot.water.z },
      shore: { x: spot.shore.x, y: spot.shore.y, z: spot.shore.z },
    },
    completion: {
      kind: "event" as const,
      observed: state.landed >= request.count,
      owes: `Every landed catch shows an observed inventory gain; ${request.count - state.landed} still owed.`,
    },
  }));

  let routeFailure: string | null;
  try {
    routeFailure = await approachShore(bot, navigation, spot, context);
  } catch (cause) {
    context.signal?.throwIfAborted();
    routeFailure = message(cause);
  }
  if (routeFailure !== null)
    return settle(bot, request, state, spot, inventoryBefore, {
      kind: "failed",
      error: fishOutcomes.approachStopped(routeFailure),
    });

  const deadline = dependencies.now() + request.maxMs;
  phase = "fishing";
  let verdict: Verdict = { kind: "failed", error: fishOutcomes.sessionTimeout(0, request.count, request.maxMs) };
  while (true) {
    if (context.signal?.aborted) {
      verdict = { kind: "interrupted", reason: abortReason(context.signal) };
      break;
    }
    if (state.landed >= request.count) {
      verdict = { kind: "collected" };
      break;
    }
    if (dependencies.now() >= deadline) {
      verdict = { kind: "timeout" };
      break;
    }
    if (rodStack(bot) === null && bot.heldItem?.name !== "fishing_rod") {
      verdict = { kind: "rod_broke" };
      break;
    }
    const outcome = await landOneCatch(bot, navigation, dependencies, context, spot, state, deadline);
    if (outcome === "interrupted") {
      verdict = { kind: "interrupted", reason: abortReason(context.signal) };
      break;
    }
    if (outcome === "inventory_full") {
      verdict = { kind: "inventory_full" };
      break;
    }
  }
  phase = "settling";
  return settle(bot, request, state, spot, inventoryBefore, verdict);
}

export function formatFishResult(result: FishResult): string {
  const { fish: report } = result;
  const lines = [
    `Fished **${report.landed}/${report.requested}** catches.`,
    `- Water: ${report.water ? `${report.water.x}, ${report.water.y}, ${report.water.z}` : "none"}; stood at ${report.shore ? `${report.shore.x}, ${report.shore.y}, ${report.shore.z}` : "none"}`,
    `- Casts: ${report.casts} (${report.recasts} re-cast); landed ${report.landed}, failed ${report.failed}`,
    `- Rod durability: ${report.durabilityLeft === null ? "unknown" : `${report.durabilityLeft} left (${report.durabilityUsed} used)`}`,
    `- Carried items: ${report.inventoryBefore} → ${report.inventoryAfter}`,
  ];
  report.catches.forEach((catchRecord, index) => {
    const where = catchRecord.position
      ? ` at ${catchRecord.position.x}, ${catchRecord.position.y}, ${catchRecord.position.z}`
      : "";
    lines.push(`  ${index + 1}. ${catchRecord.item ?? "unobserved item"} - ${catchRecord.pickup}${where}`);
  });
  if (result.status !== "succeeded") lines.push("", `**Observed stop:** ${result.error}`);
  return lines.join("\n");
}

export function createFishAction(bot: Bot, navigation: NavigationRuntime, dependencies: FishDependencies = productionDependencies) {
  return defineAction({
    checkpointSchema: fishCheckpointSchema,
    name: FISH,
    description: FISH_DESCRIPTION,
    inputSchema: fishInputSchema,
    resultSchema: fishResultSchema,
    formatResult: formatFishResult,
    execution: { kind: "task", prepare: () => prepareBotForMovement(bot, navigation) },
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    parse: parseFishRequest,
    execute: (request, context) => fish(bot, navigation, request, context, dependencies),
  });
}