/**
 * What loaded lava costs a route that passes near it.
 *
 * The movement policy refuses lava cells outright and the cells its next
 * update would fill, so a route never plans to stand in lava. What it plans
 * freely is standing *beside* it: on run320 (2026-12-13) an evade re-flick drove the
 * bot forty-four blocks from silverfish and walked the escape route along a
 * lava shore where the cell one block out was free, and the body's momentum
 * and jump arcs made the free cell a burning one. The policy is binary at
 * the cell boundary, so the search saw no reason to bend away from it.
 *
 * This prices the band around loaded lava as a cost, exactly like the
 * hostile field: a gradient rather than a cliff, so the route curves away
 * smoothly and a corridor beside lava is taken without being told to. A
 * prohibition would be wrong here for the same reason as for a hostile —
 * lava in the only doorway must not make the room unreachable.
 *
 * Navigation never learns any of this; it takes a number per cell.
 */
import type { Bot } from "mineflayer";
import { packKey, type StepFieldProvider } from "../../../navigation/index.js";

/**
 * How far from a loaded lava cell the price reaches, and what the lava cell
 * itself would cost at zero distance. Falloff is linear to nothing at the
 * radius, matching the hostile field's shape: the cell beside the lava pays
 * half, and the detour it buys is worth about one and a half dug blocks.
 */
export const LAVA_FIELD_RADIUS = 2;
export const LAVA_FIELD_PENALTY = 25;

/**
 * How far from the bot a snapshot looks for lava. The search this serves
 * plans inside its own radius of the bot anyway, and `findBlocks` walks the
 * loaded chunk sections rather than a box of `blockAt` calls, so this stays
 * affordable per snapshot.
 */
const SCAN_RANGE = 32;
const MAX_CELLS = 512;

/**
 * The provider for the session's step field, composed with the hostile one:
 * a snapshot prices every cell within `LAVA_FIELD_RADIUS` of any loaded lava
 * cell near the bot, at the greatest price any lava there reaches. With no
 * lava in range it is `null`, which leaves the search exactly as it was.
 */
export function createLavaStepFieldProvider(bot: Bot): StepFieldProvider {
  return () => {
    const sources = bot.findBlocks({
      matching: (block) => block?.name === "lava",
      count: MAX_CELLS,
      maxDistance: SCAN_RANGE,
    });
    if (sources.length === 0) return null;
    const prices = new Map<number, number>();
    for (const source of sources) {
      const sx = Math.floor(source.x);
      const sy = Math.floor(source.y);
      const sz = Math.floor(source.z);
      for (let dx = -LAVA_FIELD_RADIUS; dx <= LAVA_FIELD_RADIUS; dx += 1)
        for (let dy = -LAVA_FIELD_RADIUS; dy <= LAVA_FIELD_RADIUS; dy += 1)
          for (let dz = -LAVA_FIELD_RADIUS; dz <= LAVA_FIELD_RADIUS; dz += 1) {
            const distance = Math.hypot(dx, dy, dz);
            if (distance >= LAVA_FIELD_RADIUS) continue;
            const key = packKey(sx + dx, sy + dy, sz + dz);
            const cost = LAVA_FIELD_PENALTY * (1 - distance / LAVA_FIELD_RADIUS);
            // The greatest price wins where two flows price one cell, so the
            // cell between two streams is not cheaper than beside either.
            if ((prices.get(key) ?? 0) < cost) prices.set(key, cost);
          }
    }
    return {
      costAt: (x, y, z) => prices.get(packKey(x, y, z)) ?? 0,
      fingerprint: `lava:${[...prices.keys()].sort((a, b) => a - b).join(",")}`,
    };
  };
}