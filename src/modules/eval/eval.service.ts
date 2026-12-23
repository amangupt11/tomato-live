import { randomUUID } from "node:crypto";
import { withTransaction } from "../../db/pool.js";
import { env } from "../../config/env.js";
import { randomPointNear } from "../../utils/geo.js";
import { signToken } from "../auth/jwt.js";
import { saveLocations } from "../riders/locationStore.js";

export interface CreateActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity: number;
}

/**
 * Test hook for the judges' automated tests. Creates many actors in ONE transaction using
 * multi-row inserts (unnest), so 100 riders take one round trip instead of 100.
 * Riders get a starting position near `near` (and count as online for 60 s until they start pinging).
 */
export async function createActors(input: CreateActorsInput) {
  const place = () => randomPointNear(input.near.lat, input.near.lng, env.EVAL_SPREAD_KM);
  const make = (n: number) => Array.from({ length: n }, () => ({ id: randomUUID(), ...place() }));
  const riders = make(input.riders);
  const restaurants = make(input.restaurants);
  const customers = make(input.customers);
  const tag = Date.now().toString(36);

  await withTransaction(async (tx) => {
    const all = [
      ...riders.map((a, i) => ({ ...a, role: "rider", name: `Eval Rider ${tag}-${i + 1}` })),
      ...restaurants.map((a, i) => ({ ...a, role: "restaurant", name: `Eval Restaurant ${tag}-${i + 1}` })),
      ...customers.map((a, i) => ({ ...a, role: "customer", name: `Eval Customer ${tag}-${i + 1}` })),
    ];
    if (all.length === 0) return;
    await tx.query(
      `INSERT INTO users (id, role, name, lat, lng)
       SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::float8[], $5::float8[])`,
      [all.map((a) => a.id), all.map((a) => a.role), all.map((a) => a.name), all.map((a) => a.lat), all.map((a) => a.lng)],
    );
    if (riders.length) {
      await tx.query(`INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2`, [riders.map((r) => r.id), input.rider_capacity]);
    }
    if (restaurants.length) {
      await tx.query(
        `INSERT INTO restaurants (id, name, lat, lng)
         SELECT * FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[])`,
        [restaurants.map((r) => r.id), restaurants.map((_, i) => `Eval Restaurant ${tag}-${i + 1}`), restaurants.map((r) => r.lat), restaurants.map((r) => r.lng)],
      );
    }
  });

  const now = Date.now();
  await saveLocations(riders.map((r) => ({ riderId: r.id, lat: r.lat, lng: r.lng, ts: now })));

  const ttl = env.EVAL_TOKEN_EXPIRES_IN;
  return {
    riders: riders.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: "rider" }, ttl), capacity: input.rider_capacity })),
    restaurants: restaurants.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: "restaurant" }, ttl) })),
    customers: customers.map((c) => ({ id: c.id, token: signToken({ id: c.id, role: "customer" }, ttl) })),
  };
}
