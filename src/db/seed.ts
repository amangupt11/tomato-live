import { env } from "../config/env.js";
import { hashPassword } from "../modules/auth/password.js";
import { withTransaction } from "./pool.js";
import { logger } from "../utils/logger.js";

// Demo accounts listed in the README ("test logins"). Safe to run on every start: it only inserts missing ones.
// Location: around Connaught Place, New Delhi (any city works).
const BASE = { lat: 28.6315, lng: 77.2167 };

export const DEMO_ACCOUNTS = [
  { email: "admin@tomato.live", role: "admin", name: "Demo Admin", lat: null, lng: null },
  { email: "customer@tomato.live", role: "customer", name: "Demo Customer", lat: BASE.lat + 0.01, lng: BASE.lng + 0.008 },
  { email: "restaurant@tomato.live", role: "restaurant", name: "Demo Restaurant", lat: BASE.lat, lng: BASE.lng },
  { email: "rider@tomato.live", role: "rider", name: "Demo Rider", lat: BASE.lat - 0.004, lng: BASE.lng + 0.003 },
] as const;

export async function seedDemo(): Promise<void> {
  const passwordHash = await hashPassword(env.DEMO_PASSWORD);
  await withTransaction(async (tx) => {
    for (const a of DEMO_ACCOUNTS) {
      const { rows } = await tx.query(
        `INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [a.role, a.name, a.email, passwordHash, a.lat, a.lng],
      );
      const id = rows[0]?.id as string | undefined;
      if (!id) continue; // already seeded
      if (a.role === "restaurant") {
        await tx.query("INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)", [id, a.name, a.lat, a.lng]);
      }
      if (a.role === "rider") await tx.query("INSERT INTO riders (id, capacity) VALUES ($1, 2)", [id]);
    }
  });
  logger.info("demo accounts ready");
}
