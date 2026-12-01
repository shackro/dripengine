import { NextFunction, Request, Response } from "express";

type PublicError = Error & { expose: true; statusCode: number };

function isPublicError(error: unknown): error is PublicError {
  return error instanceof Error
    && "expose" in error
    && error.expose === true
    && "statusCode" in error
    && typeof error.statusCode === "number";
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const publicError = isPublicError(err);
  const errorCode = typeof err === "object"
    && err !== null
    && "code" in err
    && typeof err.code === "string"
    ? err.code
    : undefined;
  console.error("Request failed", {
    method: req.method,
    route: req.route?.path ?? req.path,
    name: err instanceof Error ? err.name : "UnknownError",
    message: err instanceof Error ? err.message : "Unhandled request error",
    ...(errorCode ? { code: errorCode } : {}),
  });
  if (publicError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  res.status(500).json({ error: "Internal server error" });
}
