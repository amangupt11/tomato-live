import { pool } from "../../db/pool.js";
import { AppError, Errors } from "../../utils/errors.js";
import { usersRepo } from "./auth.repository.js";
import { signToken } from "./jwt.js";
import { hashPassword, verifyPassword } from "./password.js";

// A fixed dummy hash so a login for an unknown email takes about as long as a wrong password.
// This stops attackers from learning which emails exist by timing the response.
const DUMMY_HASH = await hashPassword("dummy-password-for-timing");

export const authService = {
  async login(email: string, password: string) {
    const user = await usersRepo.findByEmail(pool, email);
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !user.password_hash || !ok) {
      throw new AppError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");
    }
    return { token: signToken({ id: user.id, role: user.role }), user: { id: user.id, role: user.role, name: user.name } };
  },

  /** Public sign-up creates customers only. Other roles are created by an admin or the eval hook. */
  async registerCustomer(input: { name: string; email: string; password: string; lat?: number; lng?: number }) {
    const existing = await usersRepo.findByEmail(pool, input.email);
    if (existing) throw Errors.conflict("EMAIL_TAKEN", "An account with this email already exists");
    const user = await usersRepo.insert(pool, {
      role: "customer",
      name: input.name,
      email: input.email,
      passwordHash: await hashPassword(input.password),
      lat: input.lat,
      lng: input.lng,
    });
    return { token: signToken({ id: user.id, role: user.role }), user: { id: user.id, role: user.role, name: user.name } };
  },

  async me(id: string) {
    const user = await usersRepo.findById(pool, id);
    if (!user) throw Errors.notFound("User");
    return { id: user.id, role: user.role, name: user.name, email: user.email };
  },
};
