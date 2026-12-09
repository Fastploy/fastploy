import { timingSafeEqual } from "node:crypto";

export function gatewayKey(): string | undefined {
    const key = process.env.FP_AGENT_GATEWAY_KEY;
    return key && key.length >= 32 ? key : undefined;
}

export function hasGatewayAuthorization(request: Request): boolean {
    const key = gatewayKey();
    const authorization = request.headers.get("authorization");
    if (!key || !authorization) return false;
    const actual = Buffer.from(authorization);
    const expected = Buffer.from(`Bearer ${key}`);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}
