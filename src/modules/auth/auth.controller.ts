import type { Request, Response } from "express";
import { LoginBody, RegisterBody } from "./auth.schemas.js";
import { authService } from "./auth.service.js";

export const authController = {
  async login(req: Request, res: Response) {
    const { email, password } = LoginBody.parse(req.body);
    res.json(await authService.login(email, password));
  },

  async register(req: Request, res: Response) {
    const input = RegisterBody.parse(req.body);
    res.status(201).json(await authService.registerCustomer(input));
  },

  async me(req: Request, res: Response) {
    res.json(await authService.me(req.user!.id));
  },
};
