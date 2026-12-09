import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { createOrganizationInputSchemaZod, registgerFormInputSchemaZod } from "@/shared/model/auth-form";

const REGISTRATIONS_PER_MINUTE = 5;

export const authContracts = {
    registerAccount: defineContract({
        surface: "app",
        method: "POST",
        path: "/auth/register",
        summary:
            "Create an account. `signIn` when no email verification is required, so the dashboard signs the person in; `verify` when they must verify their email first",
        body: registgerFormInputSchemaZod,
        response: z.object({ next: z.enum(["signIn", "verify"]) }),
        access: { kind: "public" },
        rateLimit: { key: "ip", max: REGISTRATIONS_PER_MINUTE, windowSeconds: 60 },
    }),
    screenPassword: defineContract({
        surface: "app",
        method: "POST",
        path: "/auth/password-screen",
        summary:
            "Refuse a new password a data breach exposed, before the reset form spends its one-time link on a password Better Auth refuses",
        body: z.object({ password: z.string().max(1024) }),
        response: z.undefined(),
        access: { kind: "public" },
        rateLimit: { key: "ip", max: 10, windowSeconds: 60 },
    }),
    getSignInOptions: defineContract({
        surface: "app",
        method: "GET",
        path: "/auth/sign-in-options",
        summary: "What the sign-in pages offer: password resets only when Fastploy can send email",
        response: z.object({ passwordReset: z.boolean() }),
        access: { kind: "public" },
        rateLimit: { key: "ip", max: 60, windowSeconds: 60 },
    }),
    getInvitation: defineContract({
        surface: "app",
        method: "GET",
        path: "/invitation",
        summary:
            "A pending invitation by its ID, the secret its email carries, so whoever holds the link may read it; 404 once it no longer works",
        query: z.object({ id: z.string().min(1).max(200) }),
        response: z.object({ email: z.string(), organizationName: z.string(), expired: z.boolean() }),
        access: { kind: "public" },
        rateLimit: { key: "ip", max: 30, windowSeconds: 60 },
    }),
    listOwnInvitations: defineContract({
        surface: "app",
        method: "GET",
        path: "/me/invitations",
        summary:
            "The pending invitations to the signed-in person's email, for someone who belongs to no Organization yet",
        response: z.array(z.object({ id: z.string(), organizationName: z.string() })),
        access: { kind: "signedIn", withoutOrganization: true },
    }),
    createOwnOrganization: defineContract({
        surface: "app",
        method: "POST",
        path: "/organizations",
        summary: "Create an Organization owned by the signed-in person, such as someone whose invitation was revoked",
        body: createOrganizationInputSchemaZod,
        response: z.undefined(),
        access: { kind: "signedIn", withoutOrganization: true },
    }),
};
