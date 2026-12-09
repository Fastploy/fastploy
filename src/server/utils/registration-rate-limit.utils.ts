import { TooManyRequestsException } from "@/shared/model/service.exception.model";
import { clientAddress, rateLimitAddress } from "./client-address.utils";
import { retryAfterSeconds, takeSharedBucket } from "./rate-limit-bucket.utils";

const WINDOW_SECONDS = 60;
const MAX_REQUESTS = 10;
export const REGISTRATIONS_PER_MINUTE = 5;

/** The buckets live in PostgreSQL, so the limit holds across API instances. */
export async function assertRegistrationRateLimit(
    request: Pick<Request, "headers">,
    scope = "registration",
    maxRequests = scope === "registration" ? REGISTRATIONS_PER_MINUTE : MAX_REQUESTS,
): Promise<void> {
    await assertKeyRateLimit(`${scope}:${rateLimitAddress(clientAddress(request))}`, maxRequests);
}

/** `client` is any key a caller chooses, such as a Compute's ID. */
export async function assertKeyRateLimit(client: string, maxRequests: number): Promise<void> {
    const { count, resetAt } = await takeSharedBucket(client, WINDOW_SECONDS);
    if (count > maxRequests) throw new TooManyRequestsException(undefined, retryAfterSeconds(resetAt));
}
