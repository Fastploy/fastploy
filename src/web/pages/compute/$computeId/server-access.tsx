import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import * as z from "zod";
import { securityContracts } from "@/shared/contracts/app/security";
import { formatRelativeTime } from "@/shared/format/date";
import type {
    ServerAccessServer,
    ServerAccessView,
    SshKeyGroup,
    SshKeyRemovalView,
} from "@/shared/model/server-access.model";
import { describeSignIn, shortFingerprint } from "@/shared/utils/server-access.utils";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import EmptyState from "@/web/components/custom/empty-state";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent } from "@/web/components/ui/card";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Form } from "@/web/components/ui/form";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";

const UPDATE_AGENT = "Sign-ins and SSH keys arrive with the next Fastploy OS update, which updates the Server Agent.";

/** Each Server's latest sign-in, with the rest of the last 30 days behind it. */
export function ServerSignIns({ view }: { view: ServerAccessView }) {
    if (view.servers.length === 0) return null;
    return (
        <Card>
            <CardContent className="space-y-6">
                {view.servers.map((server) => (
                    <section key={server.nodeId} aria-label={server.name} className="space-y-2">
                        <span className="font-mono text-label-14 text-foreground">{server.name}</span>
                        <SignInList server={server} />
                    </section>
                ))}
            </CardContent>
        </Card>
    );
}

function SignInList({ server }: { server: ServerAccessServer }) {
    const { formatDateTime } = useDateFormat();
    if (server.status !== "REPORTED") return <ServerWaiting server={server} />;
    const [latest, ...older] = server.signIns;
    return (
        <div className="space-y-2">
            {latest ? (
                <p className="text-copy-13 text-foreground">
                    Last sign-in: {describeSignIn(latest)},{" "}
                    <span title={formatDateTime(latest.at)}>{formatRelativeTime(latest.at)}</span>
                </p>
            ) : (
                <p className="text-copy-13 text-muted-foreground">No sign-ins in the last 30 days</p>
            )}
            {server.signInGap && <p className="text-copy-13 text-muted-foreground">{server.signInGap}</p>}
            {older.length > 0 && (
                <details>
                    <summary className="cursor-pointer text-copy-13 text-muted-foreground hover:text-foreground">
                        {older.length} earlier {older.length === 1 ? "sign-in" : "sign-ins"}
                    </summary>
                    <ListRowGroup className="mt-2">
                        {older.map((signIn) => (
                            <ListRow key={`${signIn.at.toString()}-${signIn.account}-${signIn.source}`}>
                                <span className="min-w-0 flex-1 text-copy-13 text-foreground">
                                    {describeSignIn(signIn)}
                                </span>
                                <span className="text-copy-13 text-muted-foreground tabular-nums">
                                    {formatDateTime(signIn.at)}
                                </span>
                            </ListRow>
                        ))}
                    </ListRowGroup>
                </details>
            )}
        </div>
    );
}

function ServerWaiting({ server }: { server: ServerAccessServer }) {
    if (server.status === "WAITING") {
        return <p className="text-copy-13 text-muted-foreground">Waiting for the first report</p>;
    }
    return (
        <div className="flex flex-wrap items-center gap-2 text-copy-13 text-muted-foreground">
            <StatusBadge>Update the Server Agent</StatusBadge>
            {UPDATE_AGENT}
        </div>
    );
}

/** Every SSH key once, with each Server and account that accepts it, and the latest removals. */
export function SshKeys({ computeId, view }: { computeId: string; view: ServerAccessView }) {
    const outdated = view.servers.filter(({ status }) => status === "UPDATE_AGENT");
    const notes = view.servers.flatMap((server) => keyNotes(server));
    return (
        <Card>
            <CardContent className="space-y-4">
                {outdated.length > 0 && (
                    <p className="text-copy-13 text-muted-foreground">
                        {outdated.map(({ name }) => name).join(", ")}: {UPDATE_AGENT}
                    </p>
                )}
                {notes.map((note) => (
                    <p key={note} className="text-copy-13 text-warning">
                        {note}
                    </p>
                ))}
                {view.keys.length === 0 ? (
                    <EmptyState size="sm" title="No SSH keys on the Servers" />
                ) : (
                    <ListRowGroup>
                        {view.keys.map((key) => (
                            <KeyRow key={key.fingerprint} computeId={computeId} sshKey={key} />
                        ))}
                    </ListRowGroup>
                )}
                <Removals removals={view.removals} />
            </CardContent>
        </Card>
    );
}

function keyNotes(server: ServerAccessServer) {
    return [
        ...(server.keysTruncated ? [`${server.name} has more keys than Fastploy lists; the first 500 show.`] : []),
        ...(server.malformedKeyLines > 0
            ? [
                  `${server.name} has ${server.malformedKeyLines} ${server.malformedKeyLines === 1 ? "line" : "lines"} in its authorized_keys files that OpenSSH cannot read. Fastploy leaves them as they are.`,
              ]
            : []),
    ];
}

function KeyRow({ computeId, sshKey }: { computeId: string; sshKey: SshKeyGroup }) {
    return (
        <ListRow density="comfortable" className="items-start">
            <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-mono text-copy-13 text-foreground" title={sshKey.fingerprint}>
                        {shortFingerprint(sshKey.fingerprint)}
                    </span>
                    <span className="text-copy-13 text-muted-foreground">{sshKey.type}</span>
                    {sshKey.comments.map((comment) => (
                        <span key={comment} className="text-copy-13 text-foreground">
                            {comment}
                        </span>
                    ))}
                </div>
                <ul className="space-y-1">
                    {sshKey.uses.map((use) => (
                        <li
                            key={`${use.nodeId}-${use.account}-${use.file}`}
                            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-copy-13 text-muted-foreground"
                        >
                            <span className="font-mono text-foreground">
                                {use.account}@{use.serverName}
                            </span>
                            <span className="font-mono">{use.file}</span>
                            {use.from && <span>only from {use.from}</span>}
                            {use.command && <span className="font-mono">runs {use.command}</span>}
                            <RemoveKeyButton computeId={computeId} fingerprint={sshKey.fingerprint} use={use} />
                        </li>
                    ))}
                </ul>
            </div>
        </ListRow>
    );
}

const removeFormZodModel = z.object({
    confirmation: z.string().min(1, "Type the account name."),
    code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code from your authenticator app."),
});

type RemoveForm = z.infer<typeof removeFormZodModel>;

function RemoveKeyButton({
    computeId,
    fingerprint,
    use,
}: {
    computeId: string;
    fingerprint: string;
    use: SshKeyGroup["uses"][number];
}) {
    const [open, setOpen] = useState(false);
    const remove = useApiMutation(securityContracts.removeSshKey, { problems: "caller" });
    const form = useForm<RemoveForm>({
        resolver: zodResolver(removeFormZodModel),
        defaultValues: { confirmation: "", code: "" },
    });
    const close = () => {
        setOpen(false);
        form.reset();
    };
    const submit = form.handleSubmit(async (values) => {
        try {
            await remove.mutateAsync({
                params: { computeId },
                body: { ...values, nodeId: use.nodeId, account: use.account, fingerprint },
            });
        } catch (error) {
            form.setError("code", { message: presentFailure(error).summary });
            return;
        }
        toast.success("The Server removes the key within seconds");
        close();
    });
    return (
        <>
            <Button variant="ghost" size="sm" className="text-danger hover:text-danger" onClick={() => setOpen(true)}>
                Remove
            </Button>
            <Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
                <DialogContent size="sm">
                    <DialogHeader>
                        <DialogTitle>Remove key from {use.account}</DialogTitle>
                        <DialogDescription>
                            {shortFingerprint(fingerprint)} stops working for {use.account} on {use.serverName}. The
                            Server keeps every other line of its authorized_keys files. A cloud provider's tools, such
                            as cloud-init, can add a key back when the Server restarts.
                        </DialogDescription>
                    </DialogHeader>
                    <Form {...form}>
                        <form onSubmit={Actions.handler(submit)} className="contents">
                            <DialogBody className="space-y-4">
                                <InputFormField
                                    control={form.control}
                                    name="confirmation"
                                    label={<>Type {use.account} to confirm</>}
                                    inputProps={{ autoComplete: "off" }}
                                />
                                <InputFormField
                                    control={form.control}
                                    name="code"
                                    label={<>Authenticator code</>}
                                    inputProps={{ inputMode: "numeric", autoComplete: "one-time-code", maxLength: 6 }}
                                />
                            </DialogBody>
                            <DialogFormFooter onCancel={close} submitLabel="Remove key" />
                        </form>
                    </Form>
                </DialogContent>
            </Dialog>
        </>
    );
}

const REMOVAL_STATES: Record<
    SshKeyRemovalView["state"],
    { label: string; tone: "neutral" | "success" | "destructive" | "warning" }
> = {
    PENDING: { label: "Waiting for the Server", tone: "neutral" },
    SUCCEEDED: { label: "Removed", tone: "success" },
    FAILED: { label: "Failed", tone: "destructive" },
    EXPIRED: { label: "Not picked up", tone: "warning" },
};

function Removals({ removals }: { removals: SshKeyRemovalView[] }) {
    if (removals.length === 0) return null;
    return (
        <details>
            <summary className="cursor-pointer text-copy-13 text-muted-foreground hover:text-foreground">
                Recent removals
            </summary>
            <ListRowGroup className="mt-2">
                {removals.map((removal) => (
                    <ListRow key={removal.id} density="comfortable" className="items-start">
                        <StatusBadge
                            size="sm"
                            tone={REMOVAL_STATES[removal.state].tone}
                            busy={removal.state === "PENDING"}
                        >
                            {REMOVAL_STATES[removal.state].label}
                        </StatusBadge>
                        <div className="min-w-0 flex-1 space-y-1 text-copy-13">
                            <p className="text-foreground">
                                <span className="font-mono">
                                    {removal.account}@{removal.serverName}
                                </span>{" "}
                                {shortFingerprint(removal.fingerprint)}
                            </p>
                            <p className="text-muted-foreground">
                                {removal.requestedByEmail}, {formatRelativeTime(removal.createdAt)}
                                {removal.error && ` · ${removal.error}`}
                            </p>
                        </div>
                    </ListRow>
                ))}
            </ListRowGroup>
        </details>
    );
}
