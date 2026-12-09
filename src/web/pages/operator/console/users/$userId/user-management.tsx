import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { OperatorChange } from "@/shared/model/operator-change.model";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useInputDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { accountAccessDialog } from "../../../operator-tables.utils";
import { useAuditReason } from "../../../use-audit-reason";
import { useOperatorChange } from "../../../use-operator-change";

interface UserManagementProps {
    user: {
        id: string;
        email: string;
        banned: boolean;
        emailVerified: boolean;
        twoFactorEnabled: boolean;
        sessions: number;
    };
    canManage: boolean;
    isOwner: boolean;
    isSelf: boolean;
}

type Dialog = { title: string; description: string; okButton: string; destructive?: boolean };
type Change = (reason: string) => Promise<unknown>;

/** The account changes, each a mutation of its own contract, run with the account's ID and the audit reason. */
function useAccountChanges(userId: string) {
    const options = { problems: "caller" } as const;
    const revoke = useApiMutation(appContracts.revokeUserSessions, options);
    const passwordReset = useApiMutation(appContracts.sendUserPasswordReset, options);
    const ban = useApiMutation(appContracts.setUserBan, options);
    const verify = useApiMutation(appContracts.setUserEmailVerified, options);
    const resetTwoFactor = useApiMutation(appContracts.resetUserTwoFactor, options);
    const params = { userId };
    return {
        revokeSessions: (reason: string) => revoke.mutateAsync({ params, body: { reason } }),
        sendPasswordReset: (reason: string) => passwordReset.mutateAsync({ params, body: { reason } }),
        setBan: (banned: boolean) => (reason: string) => ban.mutateAsync({ params, body: { banned, reason } }),
        setEmailVerified: (verified: boolean) => (reason: string) =>
            verify.mutateAsync({ params, body: { verified, reason } }),
        resetTwoFactor: (reason: string) => resetTwoFactor.mutateAsync({ params, body: { reason } }),
    };
}

type AccountChanges = ReturnType<typeof useAccountChanges>;

/** One account action: what it does (or why it can't run now) and its button. */
interface ManageAction {
    title: string;
    /** The change `change` runs, which its confirmation is issued for. */
    action: OperatorChange["action"];
    detail: string;
    label: string;
    disabled?: boolean;
    destructive?: boolean;
    dialog: Dialog;
    change: Change;
    done: string;
}

/** Signing out, password reset and suspension: for operators who can manage the platform. */
function accessActions(user: UserManagementProps["user"], changes: AccountChanges): ManageAction[] {
    const sessions = `${user.sessions} active ${user.sessions === 1 ? "session" : "sessions"}`;
    const access = accountAccessDialog(user.banned, user.email);
    return [
        {
            title: "Sign out everywhere",
            detail: user.sessions === 0 ? "No active sessions." : `Ends ${sessions}.`,
            label: "Sign out",
            disabled: user.sessions === 0,
            dialog: {
                title: `Sign ${user.email} out everywhere?`,
                description: "Every session on every device ends now.",
                okButton: "Sign out everywhere",
                destructive: true,
            },
            action: "revokeUserSessions",
            change: changes.revokeSessions,
            done: "Signed out everywhere",
        },
        {
            title: "Password reset",
            detail: "Emails a one-time link that expires in an hour.",
            label: "Send link",
            dialog: {
                title: `Email ${user.email} a password reset link?`,
                description: "Using the link signs them out everywhere.",
                okButton: "Send link",
            },
            action: "sendUserPasswordReset",
            change: changes.sendPasswordReset,
            done: "Reset link sent",
        },
        {
            title: user.banned ? "Restore account" : "Suspend account",
            detail: user.banned ? "Suspended: they can't sign in." : "Blocks sign-in and ends every session.",
            label: user.banned ? "Restore" : "Suspend",
            destructive: !user.banned,
            dialog: access,
            action: "setUserBan",
            change: changes.setBan(!user.banned),
            done: user.banned ? "Account restored" : "Account suspended",
        },
    ];
}

/** Email verification and two-factor reset: owner only, after confirming who someone is. */
function recoveryActions(user: UserManagementProps["user"], changes: AccountChanges): ManageAction[] {
    const verify = !user.emailVerified;
    return [
        {
            title: "Email verification",
            detail: user.emailVerified ? "Verified." : "Not verified.",
            label: verify ? "Mark verified" : "Mark unverified",
            dialog: verify
                ? {
                      title: `Mark ${user.email} verified?`,
                      description: "Only after you've confirmed they own it.",
                      okButton: "Mark verified",
                  }
                : {
                      title: `Mark ${user.email} unverified?`,
                      description: "They must verify it again.",
                      okButton: "Mark unverified",
                      destructive: true,
                  },
            action: "setUserEmailVerified",
            change: changes.setEmailVerified(verify),
            done: verify ? "Email verified" : "Email unverified",
        },
        {
            title: "Two-factor authentication",
            detail: user.twoFactorEnabled ? "Removes their authenticator and backup codes." : "Two-factor is off.",
            label: "Reset 2FA",
            disabled: !user.twoFactorEnabled,
            dialog: {
                title: `Reset two-factor for ${user.email}?`,
                description: "Confirm who they are first. They're signed out everywhere.",
                okButton: "Reset 2FA",
                destructive: true,
            },
            action: "resetUserTwoFactor",
            change: changes.resetTwoFactor,
            done: "Two-factor reset",
        },
    ];
}

const DELETE_CONSEQUENCE = "Erases their sign-in details, sessions, memberships, API keys and personal details.";

export function UserManagement({ user, canManage, isOwner, isSelf }: UserManagementProps) {
    const navigate = useNavigate();
    const auditReason = useAuditReason();
    const changes = useAccountChanges(user.id);
    const deleteAccount = useOperatorChange(appContracts.deleteUserAccount);
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const [pending, setPending] = useState(false);

    const perform = async (action: ManageAction) => {
        const reason = await auditReason(action.dialog, { action: action.action, target: user.id });
        if (!reason) return;
        setPending(true);
        try {
            await Toast.fromMutation(() => action.change(reason), action.done);
        } finally {
            setPending(false);
        }
    };

    const erase = async () => {
        const typed = await openInputDialog({
            title: `Delete ${user.email}?`,
            description: `${DELETE_CONSEQUENCE} This can't be undone.`,
            okButton: "Delete account",
            destructive: true,
            confirmationValue: user.email,
        });
        if (typed !== user.email) return;
        const reason = await auditReason(
            { title: `Delete ${user.email}?`, okButton: "Delete account", destructive: true },
            { action: "deleteUserAccount", target: user.id },
        );
        if (!reason) return;
        setPending(true);
        try {
            const deleted = await deleteAccount(
                { params: { userId: user.id }, body: { confirmationEmail: typed, reason } },
                "Account deleted",
            );
            if (deleted) await navigate({ href: "/operator/users" });
        } finally {
            setPending(false);
        }
    };

    const actions = [
        ...(canManage ? accessActions(user, changes) : []),
        ...(isOwner ? recoveryActions(user, changes) : []),
    ];
    return (
        <div className="flex flex-col gap-3">
            {isSelf && (
                <p className="text-copy-13 text-muted-foreground">
                    This is your own account. Manage it in Account and security.
                </p>
            )}
            <ListRowGroup>
                {actions.map((action) => (
                    <ActionRow
                        key={action.title}
                        title={action.title}
                        detail={action.detail}
                        label={action.label}
                        destructive={action.destructive}
                        disabled={pending || isSelf || action.disabled}
                        onClick={Actions.handler(() => perform(action))}
                    />
                ))}
                {isOwner && (
                    <ActionRow
                        title="Delete account"
                        detail={DELETE_CONSEQUENCE}
                        label="Delete account"
                        destructive
                        disabled={pending || isSelf}
                        onClick={Actions.handler(erase)}
                    />
                )}
            </ListRowGroup>
        </div>
    );
}

function ActionRow({
    title,
    detail,
    label,
    destructive,
    disabled,
    onClick,
}: {
    title: string;
    detail: string;
    label: string;
    destructive?: boolean;
    disabled?: boolean;
    onClick: () => void;
}) {
    return (
        <ListRow density="comfortable" className="justify-between gap-6">
            <div className="min-w-0 space-y-1">
                <p className="text-label-14">{title}</p>
                <p className="text-copy-13 text-muted-foreground">{detail}</p>
            </div>
            <Button
                size="sm"
                variant={destructive ? "destructive" : "outline"}
                className="shrink-0"
                disabled={disabled}
                onClick={onClick}
            >
                {label}
            </Button>
        </ListRow>
    );
}
