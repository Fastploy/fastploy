import { type RestApiKeyMetadata, restApiKeyRoleLabels } from "@/shared/model/rest-api-key.model";

/** What a key may do and reach. */
export function keySummary(key: Pick<RestApiKeyMetadata, "role" | "projectIds" | "environmentIds" | "source">) {
    const reach = key.environmentIds.length
        ? `${key.environmentIds.length} ${key.environmentIds.length === 1 ? "Environment" : "Environments"}`
        : key.projectIds.length
          ? `${key.projectIds.length} ${key.projectIds.length === 1 ? "Project" : "Projects"}`
          : "all Projects";
    const source = key.source === "CLI" ? "CLI login · " : "";
    const role = restApiKeyRoleLabels[key.role as keyof typeof restApiKeyRoleLabels] ?? key.role;
    return `${source}${role}, ${reach}`;
}

const SOON_MS = 14 * 86_400_000;

/**
 * A key someone made that stops working within two weeks: its date shows in the warning colour. A CLI login's key
 * renews itself while it is used, so its date is never a warning.
 */
export function keyExpiresSoon(key: RestApiKeyMetadata, now = Date.now()) {
    if (!key.expiresAt || key.source === "CLI") return false;
    return new Date(key.expiresAt).getTime() - now < SOON_MS;
}
