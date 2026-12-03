import type { NextFunction, Request, Response } from "express";
import { query } from "../lib/database.js";
import { getStaffIdFromAccessToken } from "../lib/staffCredentials.js";

export type StaffRole = "owner" | "manager" | "admin" | "cashier" | "kitchen";
export type StaffWorkScreen = "admin" | "staff" | "kitchen";
export interface StaffPrincipal {
  id: string;
  email: string;
  displayName: string;
  role: StaffRole;
  active: boolean;
  restaurantId: string;
  workScreens: StaffWorkScreen[];
}

const validRoles = new Set(["owner", "manager", "admin", "cashier", "kitchen"]);
const validWorkScreens = new Set<StaffWorkScreen>(["admin", "staff", "kitchen"]);

export async function requireStaff(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authorization = req.header("Authorization");
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  try {
    const staffId = await getStaffIdFromAccessToken(token);
    if (!staffId) {
      res.status(401).json({ error: "Invalid or expired access token" });
      return;
    }

    const { rows } = await query<{
      id: string;
      email: string;
      display_name: string;
      role: StaffRole;
      active: boolean;
      restaurant_id: string;
      work_screens: string[];
    }>(
      `select id, email, display_name, role, active, restaurant_id, work_screens
       from staff_profiles
       where id = $1`,
      [staffId],
    );
    const profile = rows[0];
    if (!profile || profile.active !== true || !validRoles.has(profile.role)) {
      res.status(403).json({ error: "Staff account is inactive or not authorized" });
      return;
    }
    const workScreens = profile.work_screens.filter(
      (screen): screen is StaffWorkScreen => validWorkScreens.has(screen as StaffWorkScreen),
    );
    if (workScreens.length !== profile.work_screens.length || !workScreens.length) {
      res.status(403).json({ error: "Staff work-screen permissions are invalid" });
      return;
    }
    req.staff = {
      id: profile.id,
      email: profile.email,
      displayName: profile.display_name,
      role: profile.role,
      active: profile.active,
      restaurantId: profile.restaurant_id,
      workScreens,
    };
    next();
  } catch (error) {
    next(error);
  }
}

export function allowWorkScreens(...screens: StaffWorkScreen[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (
      !req.staff
      || (!["owner", "manager"].includes(req.staff.role) && !screens.some((screen) => req.staff!.workScreens.includes(screen)))
    ) {
      res.status(403).json({ error: "This account is not assigned to that work screen" });
      return;
    }
    next();
  };
}

export function allowRoles(...roles: StaffRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.staff || !roles.includes(req.staff.role)) {
      res.status(403).json({ error: "Insufficient permissions" });
      return;
    }
    next();
  };
}
