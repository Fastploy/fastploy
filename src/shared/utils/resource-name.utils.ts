function randomSuffix(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The name part of an ID: at most MAX_NAME_LENGTH characters once in snake_case. Converting adds an underscore at
 * every camelCase boundary, so the limit applies after it, and the private names made from an App ID, such as
 * `svc-pgb-<appId>`, stay within the 63 characters of a DNS label.
 */
function limitedName(str: string): string {
    return ResourceNameUtils.toSnakeCase(str.trim()).substring(0, ResourceNameUtils.MAX_NAME_LENGTH).replace(/_+$/, "");
}

/** The IDs of Apps and Environments, made from their names, and the private names made from an App ID. */
export const ResourceNameUtils = {
    MAX_NAME_LENGTH: 30,
    toSnakeCase(str: string): string {
        if (!str) {
            return str;
        }
        return str
            .replace(/([a-z])([A-Z])/g, "$1_$2")
            .replace(/\s+/g, "_")
            .replace(/[^\w_]+/g, "")
            .toLowerCase();
    },
    toObjectId(str: string): string {
        const snakeCase = `${ResourceNameUtils.toSnakeCase(str)}-${randomSuffix()}`;
        return snakeCase
            .replace(/_/g, "-")
            .replace(/[^a-zA-Z0-9-]+/g, "")
            .toLowerCase();
    },
    toEnvironmentId(str: string): `env-${string}` {
        return `env-${ResourceNameUtils.toObjectId(limitedName(str))}`;
    },
    toAppId(str: string): `app-${string}` {
        return `app-${ResourceNameUtils.toObjectId(limitedName(str))}`;
    },
    /** The private name an App answers at in its Environment. */
    toPrivateDomain(appId: string): `svc-${string}` {
        return `svc-${appId}`;
    },
    toConnectionPoolerId(appId: string): `pgb-${string}` {
        return `pgb-${appId}`;
    },
};
