import { clientAddress } from "@/server/utils/client-address.utils";

export function requestContext(headers: Headers) {
    return {
        ipAddress: clientAddress({ headers }),
        userAgent: headers.get("user-agent") ?? undefined,
    };
}
