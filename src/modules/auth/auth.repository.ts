import type { Db } from "../../db/pool.js";
import type { Role } from "./auth.types.js";

export interface UserRow {
  id: string;
  role: Role;
  name: string;
  email: string | null;
  password_hash: string | null;
  lat: number | null;
  lng: number | null;
}

export const usersRepo = {
  async findByEmail(db: Db, email: string): Promise<UserRow | null> {
    const { rows } = await db.query<UserRow>("SELECT * FROM users WHERE lower(email) = lower($1)", [email]);
    return rows[0] ?? null;
  },

  async findById(db: Db, id: string): Promise<UserRow | null> {
    const { rows } = await db.query<UserRow>("SELECT * FROM users WHERE id = $1", [id]);
    return rows[0] ?? null;
  },

  async insert(
    db: Db,
    u: { role: Role; name: string; email?: string | null; passwordHash?: string | null; lat?: number | null; lng?: number | null },
  ): Promise<UserRow> {
    const { rows } = await db.query<UserRow>(
      `INSERT INTO users (role, name, email, password_hash, lat, lng)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [u.role, u.name, u.email ?? null, u.passwordHash ?? null, u.lat ?? null, u.lng ?? null],
    );
    return rows[0]!;
  },
};
