import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../../../test-support/bot.js";
import { LAVA_FIELD_PENALTY, LAVA_FIELD_RADIUS, createLavaStepFieldProvider } from "./lava-field.js";

/** A bot whose loaded lava within reach is exactly `lava`, in cells. */
function botWithLava(lava: readonly (readonly [number, number, number])[]): ReturnType<typeof botFixture> {
  return botFixture({}, { findBlocks: () => lava.map(([x, y, z]) => new Vec3(x, y, z)) });
}

test("no lava in reach is no field at all", () => {
  assert.equal(createLavaStepFieldProvider(botWithLava([]))(), null);
});

test("cells beside loaded lava are priced with a gradient to nothing at the radius", () => {
  const field = createLavaStepFieldProvider(botWithLava([[0, 64, 0]]))();
  assert.notEqual(field, null);
  if (!field) return;
  for (const [cell, cost] of [
    // The lava cell itself carries the peak; the policy refuses it anyway,
    // and the field prices it so a combined snapshot stays monotone.
    [[0, 64, 0], LAVA_FIELD_PENALTY],
    // One block out: half. The gradient, not a cliff, is what bends a route.
    [[1, 64, 0], LAVA_FIELD_PENALTY / 2],
    [[0, 63, 0], LAVA_FIELD_PENALTY / 2],
    // Diagonal at sqrt(2): priced by the same linear falloff.
    [[1, 65, 0], LAVA_FIELD_PENALTY * (1 - Math.SQRT2 / LAVA_FIELD_RADIUS)],
    // Zero at the radius and beyond.
    [[2, 64, 0], 0],
    [[5, 64, 0], 0],
  ] as const)
    assert.equal(field.costAt(cell[0], cell[1], cell[2]), cost, `cell ${cell}`);
});

test("two flows price one cell at their greatest, and the fingerprint says where the lava is", () => {
  const bot = botWithLava([[0, 64, 0], [2, 64, 0]]);
  const provider = createLavaStepFieldProvider(bot);
  const field = provider()!;
  // The cell between two streams is priced by the nearer of the two at full
  // half-price each — the greater wins, not the sum.
  assert.equal(field.costAt(1, 64, 0), LAVA_FIELD_PENALTY / 2);
  const other = createLavaStepFieldProvider(botWithLava([[9, 64, 0]]))()!;
  assert.notEqual(field.fingerprint, other.fingerprint);
  assert.match(field.fingerprint, /^lava:/);
});