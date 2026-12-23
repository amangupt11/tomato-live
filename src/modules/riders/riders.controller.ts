import type { Request, Response } from "express";
import { acceptOffer, listOffers, rejectOffer } from "../dispatch/offers.service.js";
import { LocationBody, OfferParams, RejectBody, RiderIdParams } from "./riders.schemas.js";
import { ridersService } from "./riders.service.js";

export const ridersController = {
  async location(req: Request, res: Response) {
    const { id } = RiderIdParams.parse(req.params);
    const body = LocationBody.parse(req.body);
    res.json(await ridersService.ingestLocation(req.user!, id, body));
  },

  async status(req: Request, res: Response) {
    const { id } = RiderIdParams.parse(req.params);
    res.json(await ridersService.status(req.user!, id));
  },

  async offers(req: Request, res: Response) {
    const { id } = RiderIdParams.parse(req.params);
    res.json(await listOffers(req.user!, id));
  },

  async accept(req: Request, res: Response) {
    const { id, offerId } = OfferParams.parse(req.params);
    res.json(await acceptOffer(req.user!, id, offerId));
  },

  async reject(req: Request, res: Response) {
    const { id, offerId } = OfferParams.parse(req.params);
    const { reason } = RejectBody.parse(req.body ?? {});
    res.json(await rejectOffer(req.user!, id, offerId, reason));
  },
};
