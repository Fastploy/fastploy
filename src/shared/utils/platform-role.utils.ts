export const PLATFORM_ROLES = ["platform_owner", "platform_operator", "platform_support", "platform_auditor"] as const;

export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export function isPlatformRole(value: string | null | undefined): value is PlatformRole {
    return !!value && PLATFORM_ROLES.includes(value as PlatformRole);
}

export function canManagePlatform(role: PlatformRole) {
    return role === "platform_owner" || role === "platform_operator";
}

export function canManagePlatformTeam(role: PlatformRole) {
    return role === "platform_owner";
}
