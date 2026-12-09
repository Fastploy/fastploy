import * as z from "zod";
import cliDeviceAuthorizationService, { POLL_INTERVAL_SECONDS } from "@/server/auth/cli-device-authorization.service";
import { getPublicOrigin } from "@/server/utils/public-origin.utils";
import { assertRegistrationRateLimit } from "@/server/utils/registration-rate-limit.utils";

const startRequest = z.object({ deviceName: z.string().max(200).optional() });

export async function startCliLogin(request: Request) {
    try {
        await assertRegistrationRateLimit(request, "cli-device-code");
    } catch {
        return Response.json(
            { error: "slow_down", error_description: "Too many logins. Try again in one minute." },
            {
                status: 429,
            },
        );
    }
    const input = startRequest.safeParse(await request.json().catch(() => ({})));
    const { deviceCode, userCode, expiresIn } = await cliDeviceAuthorizationService.start(
        input.success ? (input.data.deviceName ?? "") : "",
    );
    const verificationUri = `${getPublicOrigin(request.url)}/device`;
    return Response.json({
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: verificationUri,
        verification_uri_complete: `${verificationUri}?code=${userCode}`,
        expires_in: expiresIn,
        interval: POLL_INTERVAL_SECONDS,
    });
}

const pollRequest = z.object({ device_code: z.string().min(1).max(200) });

export async function pollCliLogin(request: Request) {
    try {
        await assertRegistrationRateLimit(request, "cli-device-token", 30);
    } catch {
        return Response.json({ error: "slow_down" }, { status: 400 });
    }
    const input = pollRequest.safeParse(await request.json().catch(() => ({})));
    if (!input.success) return Response.json({ error: "invalid_request" }, { status: 400 });
    const result = await cliDeviceAuthorizationService.poll(input.data.device_code);
    if (result.status !== "issued") return Response.json({ error: result.status }, { status: 400 });
    return Response.json(
        {
            access_token: result.apiKey,
            token_type: "Bearer",
            organization: result.organizationName,
            email: result.email,
        },
        { headers: { "cache-control": "no-store" } },
    );
}
