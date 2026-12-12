import assert from "node:assert/strict";
import test from "node:test";
import type { Navigate, NavigationResult, NavigationRuntime } from "../../navigation/index.js";
import type { NavigationObservation } from "../../navigation/world/world.js";
import { ActionRunner } from "../../runner/action-runner.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { botFixture } from "../../test-support/bot.js";
import { worldOf } from "../../test-support/world.js";
import { StrongholdLandmarks } from "./landmark-store.js";
import { createTunnelToAction } from "./tunnel-to.js";

// The run317/316 shape: the frame sits 98 blocks under the ocean at (-269,-36,-1819),
// the nearest fully-dry frontier chunk centres on (-312,-1720) ~108 blocks away, and
// that shore column carries two standable floors - the surface at 68 and a cave roof
// at -24 - so the goal navigation refused to guess a height for it.
const FRAME = { x: -269, y: -36, z: -1819 };
// The chunk whose centre (chunk*16+8) is the shore aim (-312,-1720): -20*16+8 = -312, -108*16+8 = -1720.
const CHUNK_X = -20;
const CHUNK_Z = -108;

/**
 * A fake navigator that plays the real one's contract: it resolves the goal the
 * way search does, and a goal that refuses to settle stops the route with the
 * refusal as its reason. A goal that settles walks the bot to its target.
 */
function navigatorWith(bot: ReturnType<typeof botFixture>, calls: Array<{ kind: "invalid" | "active"; detail: string }>): Navigate {
  return async (options) => {
    const resolved = options.goal.resolve({} as NavigationObservation);
    if (resolved.kind === "invalid") {
      calls.push({ kind: "invalid", detail: resolved.observation });
      return { status: "stopped", reason: resolved.observation, elapsedMs: 1 } satisfies NavigationResult;
    }
    calls.push({ kind: "active", detail: resolved.revision });
    const target = /near:(-?\d+),(-?\d+),(-?\d+):/.exec(resolved.revision);
    assert.ok(target, `the resolved goal should name a near-target: ${resolved.revision}`);
    bot.entity.position.set(Number(target[1]), Number(target[2]), Number(target[3]));
    return { status: "completed", elapsedMs: 1 } satisfies NavigationResult;
  };
}

/** The bot, adrift over the frame, with the run317 shore chunk recorded as dry. */
function fixture(t: { after(fn: () => void): void }, shoreFloors: Record<string, string>) {
  const data = temporaryBotData({ closeAfter: t });
  data.transaction(
    (db) =>
      db
        .prepare(
          `INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at,
             scanned_at, surface_water_fraction, is_frontier)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
        )
        .run(
          `overworld|${CHUNK_X}|${CHUNK_Z}`, "overworld", CHUNK_X, CHUNK_Z,
          new Date().toISOString(), new Date().toISOString(), 0.0,
        ),
    { name: "seed dry shore chunk" },
  );
  const bot = botFixture(
    {
      username: "TestBot",
      position: { x: -268.5, y: 62, z: -1818.5 },
      dimension: "overworld",
      items: [{ name: "dirt", count: 4 }, { name: "cobblestone", count: 11 }],
      blocks: worldOf(shoreFloors, { groundY: null }),
    },
    {
      game: { dimension: "overworld", gameMode: "survival", minY: -64, height: 384 },
      clearControlStates: () => undefined,
      deactivateItem: () => undefined,
    },
  );
  return { bot, data };
}

test("the shore step names the topmost floor when the aim column refuses to guess between two", async (t) => {
  const { bot, data } = fixture(t, {
    "-312,67,-1720": "grass_block", // the surface floor: standable feet at 68
    "-312,-25,-1720": "stone", // the cave roof: standable feet at -24
  });
  const calls: Array<{ kind: "invalid" | "active"; detail: string }> = [];
  const navigation = { navigate: navigatorWith(bot, calls), cancel: () => undefined } as unknown as NavigationRuntime;

  const output = await new ActionRunner().run(createTunnelToAction(bot, navigation, data), { target: FRAME });
  const result = output.result;

  // The shore step must not be where the dig dies: run317 spent all three tries on
  // "Could not reach dry land near -312, -1720: ... [NAVIGATION_HEIGHT_REQUIRED]".
  assert.doesNotMatch(JSON.stringify(result), /Could not reach dry land|NAVIGATION_HEIGHT_REQUIRED/);
  // The first shore goal carries no height and is refused for the two floors; the
  // retry names the topmost floor (68), not the cave roof (-24), and the staircase
  // is carved from there. The carve then stops on the first hop - this fake world
  // has no footing to dig to - which is the carve's own business, not the shore's.
  assert.equal(calls[0]?.kind, "invalid");
  assert.match(calls[0]?.detail ?? "", /\[NAVIGATION_HEIGHT_REQUIRED\][^\n]*standable feet heights: 68, -24/);
  assert.equal(calls[1]?.detail, "near:-312,68,-1720:1");
  if (!("mouth" in result)) throw new Error("expected the tunnel result to carry its mouth");
  assert.deepEqual(result.mouth, { x: -312, y: 68, z: -1720 });
  const landmarks = new StrongholdLandmarks(data, "TestBot", "overworld", "stronghold");
  assert.deepEqual(landmarks.get("mouth")?.position, { x: -312, y: 68, z: -1720 });
});

test("a single-floor shore column needs no retry: the first goal already settles", async (t) => {
  const { bot, data } = fixture(t, { "-312,67,-1720": "grass_block" });
  const calls: Array<{ kind: "invalid" | "active"; detail: string }> = [];
  const navigation = { navigate: navigatorWith(bot, calls), cancel: () => undefined } as unknown as NavigationRuntime;

  const output = await new ActionRunner().run(createTunnelToAction(bot, navigation, data), { target: FRAME });
  const result = output.result;

  assert.doesNotMatch(JSON.stringify(result), /Could not reach dry land|NAVIGATION_HEIGHT_REQUIRED/);
  assert.equal(calls[0]?.kind, "active", "an unambiguous column must not trip HEIGHT_REQUIRED");
  assert.equal(calls[0]?.detail, "near:-312,68,-1720:1");
  assert.equal(calls.some((call) => call.kind === "invalid"), false);
  if (!("mouth" in result)) throw new Error("expected the tunnel result to carry its mouth");
  assert.deepEqual(result.mouth, { x: -312, y: 68, z: -1720 });
});