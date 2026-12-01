import { Router } from "express";
import { query } from "../lib/database.js";
import {
  createStaffAccessToken,
  verifyStaffPassword,
} from "../lib/staffCredentials.js";
import { requireStaff } from "../middleware/staffAuth.js";

export const authRouter = Router();

authRouter.post("/login", async (req, res, next) => {
  const identifier = typeof req.body?.identifier === "string"
    ? req.body.identifier.trim().toLowerCase()
    : typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!identifier || !password) return res.status(400).json({ error: "Username/email and password are required" });
  try {
    const { rows } = await query<{
      id: string;
      email: string;
      password_hash: string | null;
      display_name: string;
      role: "manager" | "admin" | "cashier" | "kitchen";
      active: boolean;
      restaurant_id: string;
      work_screens: string[];
    }>(
      `select id, email, password_hash, display_name, role, active, restaurant_id, work_screens
       from staff_profiles
       where lower(email) = $1`,
      [identifier],
    );
    const profile = rows[0];
    if (!profile?.password_hash || !(await verifyStaffPassword(password, profile.password_hash))) {
      return res.status(401).json({ error: "Invalid email or password" });
    }
    if (!profile.active) {
      return res.status(403).json({ error: "Staff account is inactive or not authorized" });
    }

    const accessToken = await createStaffAccessToken(profile.id);
    return res.json({
      accessToken,
      tokenType: "bearer",
      user: {
        id: profile.id,
        email: profile.email,
        displayName: profile.display_name,
        role: profile.role,
        active: profile.active,
        restaurantId: profile.restaurant_id,
        workScreens: profile.work_screens,
      },
    });
  } catch (error) {
    return next(error);
  }
});

authRouter.get("/me", requireStaff, (req, res) => {
  const staff = req.staff!;
  res.json({
    id: staff.id,
    email: staff.email,
    displayName: staff.displayName,
    role: staff.role,
    active: staff.active,
    restaurantId: staff.restaurantId,
    workScreens: staff.workScreens,
  });
});
