import { config } from "../config";
import { Request } from "express";
import { IPAddress } from "../types/segments.model";

export function getIP(req: Request): IPAddress {
    // if in testing mode, return immediately
    if (config.mode === "test") return "127.0.0.1" as IPAddress;

    const forwardedFor = req.headers["x-forwarded-for"];
    const forwardedValue = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
    const forwardedIP = forwardedValue?.split(",", 1)[0].trim();

    return (forwardedIP || req.socket?.remoteAddress || "0.0.0.0") as IPAddress;
}
