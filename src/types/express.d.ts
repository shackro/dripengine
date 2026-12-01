import type { StaffPrincipal } from "../middleware/staffAuth.js";

declare global {
  namespace Express {
    interface Request {
      staff?: StaffPrincipal;
    }
  }
}

export {};
