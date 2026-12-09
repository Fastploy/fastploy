import * as z from "zod";
import { PLATFORM_ROLES } from "@/shared/utils/platform-role.utils";

export const platformInvitationSchema = z.object({
    email: z.string().trim().toLowerCase().pipe(z.email("Enter an email address.")),
    role: z.enum(PLATFORM_ROLES, "Choose a platform role."),
});

export type PlatformInvitationInput = z.output<typeof platformInvitationSchema>;
