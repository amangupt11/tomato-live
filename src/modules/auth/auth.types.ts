export const ROLES = ["customer", "restaurant", "rider", "admin"] as const;
export type Role = (typeof ROLES)[number];

export interface AuthUser {
  id: string;
  role: Role;
}
