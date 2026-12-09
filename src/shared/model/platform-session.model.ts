import type { PlatformRole } from "@/shared/utils/platform-role.utils";

export interface AuthenticatedIdentity {
    userId: string;
    email: string;
    name: string;
    role: string;
    twoFactorEnabled: boolean;
    sessionId: string;
}

export interface PlatformSession extends AuthenticatedIdentity {
    role: PlatformRole;
}
