import * as z from "zod";
import { defineContract, type SentInput } from "@/shared/api/contract";
import { type KeyPrefix, keys } from "@/shared/api/keys";
import { type OperatorChange, operatorChangeSchema, PLATFORM_TARGET } from "@/shared/model/operator-change.model";
import { platformInvitationSchema } from "@/shared/model/platform-invitation.model";
import { isPlatformWideTask, platformTaskSchema } from "@/shared/model/platform-task.model";
import { PLATFORM_ROLES } from "@/shared/utils/platform-role.utils";
import { meContracts } from "./me";

const manager = { kind: "platform", level: "manager" } as const;
const owner = { kind: "platform", level: "owner" } as const;

/** Every console change refreshes the console's reads: they are few, and a change often shows on several. */
const CONSOLE: KeyPrefix = ["app", "operator"];
const refreshConsole = () => [CONSOLE];

const reason = z.string().trim().min(8, "Give a reason of at least 8 characters.").max(500);
const reasonBody = z.object({ reason });

const changeOf =
    (action: OperatorChange["action"], param: string) =>
    (input: SentInput): OperatorChange => ({ action, target: input.params?.[param] ?? "" });

const done = z.object({});

/** Someone signed in, with or without a platform role yet. */
function tokenChange(path: "/platform/bootstrap" | "/platform/invitations/accept", summary: string) {
    return defineContract({
        surface: "app",
        method: "POST",
        path,
        summary,
        body: z.object({ token: z.string().min(32).max(512) }),
        response: done,
        access: { kind: "signedIn", withoutOrganization: true },
        rateLimit: { key: "identity", max: 10, windowSeconds: 60 },
        // The person's platform role changed, which `/me` tells the shell.
        invalidates: () => [keys.prefix(meContracts.getMe)],
    });
}

/** Each spends the operator's two-factor confirmation for that one change. */
export const operatorChangeContracts = {
    confirmOperatorChange: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/step-up",
        summary: "Confirm one console change with a two-factor code; the grant spends only on that change",
        body: z.object({
            code: z
                .string()
                .trim()
                .regex(/^\d{6}$/, "Enter the 6-digit code from your authenticator app."),
            change: operatorChangeSchema,
        }),
        response: done,
        access: { kind: "platform", level: "reader" },
        // Five wrong codes in 15 minutes lock it; this only stops a flood.
        rateLimit: { key: "identity", max: 20, windowSeconds: 60 },
    }),
    hasOperatorConfirmation: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/step-up/active",
        summary: "Whether the operator still holds an unspent confirmation for this change, such as one a refusal left",
        query: operatorChangeSchema,
        response: z.object({ active: z.boolean() }),
        access: { kind: "platform", level: "reader" },
    }),
    setOrganizationStatus: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/organizations/:organizationId/status",
        summary: "Suspend an Organization, signing its members out, or resume it",
        params: z.object({ organizationId: z.uuid() }),
        body: z.object({ status: z.enum(["ACTIVE", "SUSPENDED"]), reason: z.string().trim().max(500) }),
        response: done,
        access: manager,
        destructive: true,
        stepUp: changeOf("setOrganizationStatus", "organizationId"),
        invalidates: refreshConsole,
    }),
    setUserBan: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/users/:userId/ban",
        summary: "Suspend an account, ending its sessions, or restore it",
        params: z.object({ userId: z.string().min(1) }),
        body: z.object({ banned: z.boolean(), reason: z.string().trim().max(500) }),
        response: done,
        access: manager,
        destructive: true,
        stepUp: changeOf("setUserBan", "userId"),
        invalidates: refreshConsole,
    }),
    revokeUserSessions: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/users/:userId/sessions/revoke",
        summary: "Sign an account out everywhere",
        params: z.object({ userId: z.string().min(1) }),
        body: reasonBody,
        response: z.object({ count: z.number().int() }),
        access: manager,
        destructive: true,
        stepUp: changeOf("revokeUserSessions", "userId"),
        invalidates: refreshConsole,
    }),
    setUserEmailVerified: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/users/:userId/email-verified",
        summary: "Mark an account's email verified or unverified",
        params: z.object({ userId: z.string().min(1) }),
        body: z.object({ verified: z.boolean(), reason }),
        response: done,
        access: owner,
        stepUp: changeOf("setUserEmailVerified", "userId"),
        invalidates: refreshConsole,
    }),
    resetUserTwoFactor: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/users/:userId/two-factor/reset",
        summary: "Remove an account's authenticator and backup codes",
        params: z.object({ userId: z.string().min(1) }),
        body: reasonBody,
        response: done,
        access: owner,
        destructive: true,
        stepUp: changeOf("resetUserTwoFactor", "userId"),
        invalidates: refreshConsole,
    }),
    sendUserPasswordReset: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/users/:userId/password-reset",
        summary: "Email an account a password reset link",
        params: z.object({ userId: z.string().min(1) }),
        body: reasonBody,
        response: done,
        access: manager,
        stepUp: changeOf("sendUserPasswordReset", "userId"),
    }),
    deleteUserAccount: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/users/:userId/delete",
        summary: "Erase an account, keeping only an anonymous record for the audit log",
        params: z.object({ userId: z.string().min(1) }),
        body: z.object({ confirmationEmail: z.string().trim().toLowerCase().pipe(z.email()), reason }),
        response: done,
        access: owner,
        destructive: true,
        stepUp: changeOf("deleteUserAccount", "userId"),
        invalidates: refreshConsole,
    }),
    setOrganizationMemberRole: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/members/:memberId/role",
        summary: "Change a member's role in their Organization",
        params: z.object({ memberId: z.string().min(1) }),
        body: z.object({ role: z.enum(["owner", "admin", "member"]), reason }),
        response: done,
        access: manager,
        stepUp: changeOf("setOrganizationMemberRole", "memberId"),
        invalidates: refreshConsole,
    }),
    removeOrganizationMember: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/members/:memberId/remove",
        summary: "Remove a member from their Organization",
        params: z.object({ memberId: z.string().min(1) }),
        body: reasonBody,
        response: done,
        access: manager,
        destructive: true,
        stepUp: changeOf("removeOrganizationMember", "memberId"),
        invalidates: refreshConsole,
    }),
    setPlatformRole: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/team/:userId/role",
        summary: "Give an account a platform role, or take it away",
        params: z.object({ userId: z.string().min(1) }),
        body: z.object({ role: z.enum([...PLATFORM_ROLES, "user"]), reason }),
        response: done,
        access: owner,
        destructive: true,
        stepUp: changeOf("setPlatformRole", "userId"),
        invalidates: refreshConsole,
    }),
    invitePlatformMember: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/team/invitations",
        summary: "Invite someone to the platform team with a one-time link",
        body: platformInvitationSchema,
        response: z.object({ invitationId: z.string(), url: z.string() }),
        access: owner,
        stepUp: (input) => ({
            action: "invitePlatformMember",
            target: String((input.body as { email?: unknown } | undefined)?.email ?? "")
                .trim()
                .toLowerCase(),
        }),
        invalidates: refreshConsole,
    }),
    revokePlatformInvitation: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/team/invitations/:invitationId/revoke",
        summary: "Revoke a platform team invitation; its link stops working",
        params: z.object({ invitationId: z.uuid() }),
        body: reasonBody,
        response: done,
        access: owner,
        destructive: true,
        stepUp: changeOf("revokePlatformInvitation", "invitationId"),
        invalidates: refreshConsole,
    }),
    runPlatformTask: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/tasks/:task",
        summary: "Run a cleanup task on the control plane, or on one Organization's Compute",
        params: z.object({ task: platformTaskSchema }),
        body: z.object({ organizationId: z.string().min(1).max(128).optional(), reason }),
        response: z.object({ message: z.string() }),
        access: manager,
        destructive: true,
        stepUp: (input) => {
            const task = platformTaskSchema.parse(input.params?.task);
            const organizationId = (input.body as { organizationId?: string } | undefined)?.organizationId;
            return { action: task, target: isPlatformWideTask(task) ? PLATFORM_TARGET : (organizationId ?? "") };
        },
    }),
    setOpenApiSpecEnabled: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/settings/open-api-spec",
        summary: "Publish the OpenAPI description without sign-in, or stop publishing it",
        body: z.object({ enabled: z.boolean(), reason }),
        response: z.object({ message: z.string() }),
        access: manager,
        stepUp: () => ({ action: "setOpenApiSpecEnabled", target: PLATFORM_TARGET }),
        invalidates: refreshConsole,
    }),
    checkDependencies: defineContract({
        surface: "app",
        method: "POST",
        path: "/operator/dependencies/check",
        summary: "Ask upstream again now instead of waiting for the six-hour check",
        response: done,
        access: { kind: "platform", level: "reader" },
        invalidates: refreshConsole,
    }),
    claimPlatform: tokenChange("/platform/bootstrap", "Claim platform owner access with the one-time bootstrap token"),
    acceptPlatformInvitation: tokenChange(
        "/platform/invitations/accept",
        "Join the platform team with an invitation's one-time token",
    ),
};
