import { type RestApiKeyMetadata, restApiKeyRoleLabels } from "@/shared/model/rest-api-key.model";

/** What a key may do and reach. */
export function keySummary(key: RestApiKeyMetadata) {
    const reach = key.environmentIds.length
        ? `${key.environmentIds.length} ${key.environmentIds.length === 1 ? "Environment" : "Environments"}`
        : key.projectIds.length
          ? `${key.projectIds.length} ${key.projectIds.length === 1 ? "Project" : "Projects"}`
          : "all Projects";
    const source = key.source === "CLI" ? "CLI login · " : "";
    const role = restApiKeyRoleLabels[key.role as keyof typeof restApiKeyRoleLabels] ?? key.role;
    return `${source}${role}, ${reach}`;
}
