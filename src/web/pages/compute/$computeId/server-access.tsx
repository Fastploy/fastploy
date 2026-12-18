import { zodResolver } from "@hookform/resolvers/zod";
import { IconAlertTriangleFilled, IconInfoCircleFilled, IconKeyFilled } from "@tabler/icons-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import * as z from "zod";
import { securityContracts } from "@/shared/contracts/app/security";
import type {
    ServerAccessServer,
    ServerAccessView,
    SshKeyGroup,
    SshKeyRemovalView,
} from "@/shared/model/server-access.model";
import { shortFingerprint, signInMethod } from "@/shared/utils/server-access.utils";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { MoreRows } from "@/web/components/custom/list-limit";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { ServerName } from "@/web/components/custom/server-name";
import { StatusWord } from "@/web/components/custom/status-word";
import type { WordTone } from "@/web/components/custom/status-word.utils";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Form } from "@/web/components/ui/form";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { SecuritySubHead } from "./security-layout";

const UPDATE_AGENT = "Sign-ins and SSH keys arrive with the next Fastploy OS update, which updates the Server Agent.";

const SIGN_INS_SHOWN = 5;
const KEYS_SHOWN = 5;

/** Every sign-in on the Servers in the last 30 days, newest first, other than the Server terminal. */
export function ServerSignIns({ view }: { view: ServerAccessView }) {
    const signIns = view.servers
        .filter((server) => server.status === "REPORTED")
        .flatMap((server) => server.signIns.map((signIn) => ({ server: server.name, signIn })))
        .sort((a, b) => new Date(b.signIn.at).getTime() - new Date(a.signIn.at).getTime());
    const waiting = view.servers.filter((server) => server.status !== "REPORTED");
    const reported = view.servers.length - waiting.length;
    const gaps = view.servers.filter((server) => server.status === "REPORTED" && server.signInGap);
    return (
        <>
            <SecuritySubHead
                title="Sign-ins"
                count={signIns.length > 0 ? `${signIns.length} in the last 30 days` : undefined}
                help="Who signed in to each Server in the last 30 days, other than the Server terminal."
            />
            <div className="list-group">
                {signIns.length === 0 && reported > 0 && (
                    <p className="cp-empty-line">
                        {waiting.length > 0
                            ? "No sign-ins in the last 30 days on the Servers that reported"
                            : "No sign-ins in the last 30 days"}
                    </p>
                )}
                <MoreRows
                    limit={SIGN_INS_SHOWN}
                    noun="sign-ins"
                    rows={signIns.map(({ server, signIn }) => (
                        <div
                            key={`${server}-${signIn.at.toString()}-${signIn.account}-${signIn.source}`}
                            className="row cp-signin"
                        >
                            <span className="cp-acct">{signIn.account}</span>
                            <span className={cn("cp-method", signIn.method === "SSH_PASSWORD" && "text-warn-text")}>
                                {signIn.method === "SSH_PASSWORD" ? (
                                    <IconAlertTriangleFilled aria-hidden="true" />
                                ) : (
                                    <IconKeyFilled aria-hidden="true" />
                                )}
                                {signInMethod(signIn)}
                                {signIn.keyFingerprint && (
                                    <span className="mono">{shortFingerprint(signIn.keyFingerprint)}</span>
                                )}
                            </span>
                            <span className="cp-from mono">{signIn.source || "—"}</span>
                            <ServerName name={server} className="cp-s-srv mono" />
                            <RelativeTime at={signIn.at} className="cp-when" />
                        </div>
                    ))}
                />
                {waiting.map((server) => (
                    <div key={server.nodeId} className="row cp-signin-wait">
                        <span className="mono">{server.name}</span>
                        <ServerWaiting server={server} />
                    </div>
                ))}
            </div>
            {gaps.map((server) => (
                <p key={server.nodeId} className="cp-warn-line">
                    <IconInfoCircleFilled aria-hidden="true" />
                    <span>
                        <span className="mono">{server.name}</span>: {server.signInGap}
                    </span>
                </p>
            ))}
        </>
    );
}

function ServerWaiting({ server }: { server: ServerAccessServer }) {
    if (server.status === "WAITING") return <span className="cp-quiet">Waiting for the first report</span>;
    return <span className="cp-quiet">Update the Server Agent. {UPDATE_AGENT}</span>;
}

/** Every SSH key once, with each Server and account that accepts it, and the latest removals. */
export function SshKeys({ computeId, view }: { computeId: string; view: ServerAccessView }) {
    const outdated = view.servers.filter(({ status }) => status === "UPDATE_AGENT");
    const notes = view.servers.flatMap((server) => keyNotes(server));
    return (
        <>
            <SecuritySubHead
                title="SSH keys"
                count={view.keys.length || undefined}
                help="The keys each account on the Servers accepts."
            />
            {outdated.length > 0 && (
                <p className="cp-off-note">
                    {outdated.map(({ name }) => name).join(", ")}: {UPDATE_AGENT}
                </p>
            )}
            {notes.map((note) => (
                <p key={note} className="cp-off-note">
                    <IconAlertTriangleFilled className="text-warn-text" aria-hidden="true" />
                    {note}
                </p>
            ))}
            <div className="list-group">
                {view.keys.length === 0 ? (
                    <p className="cp-empty-line">No SSH keys on the Servers</p>
                ) : (
                    <MoreRows
                        limit={KEYS_SHOWN}
                        noun="keys"
                        rows={view.keys.map((key) => (
                            <KeyRow key={key.fingerprint} computeId={computeId} sshKey={key} />
                        ))}
                    />
                )}
            </div>
            <Removals removals={view.removals} />
        </>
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
        <div className="row cp-sshkey">
            <div className="cp-cmw">
                <span className="cp-cm">
                    <span className="mono">{sshKey.comments.join(", ") || shortFingerprint(sshKey.fingerprint)}</span>
                </span>
                <ul className="cp-where">
                    {sshKey.uses.map((use) => (
                        <li key={`${use.nodeId}-${use.account}-${use.file}`}>
                            <span className="mono">
                                {use.account}@{use.serverName}
                            </span>
                            <span className="mono">{use.file}</span>
                            {use.from && <span>only from {use.from}</span>}
                            {use.command && <span className="mono">runs {use.command}</span>}
                            <RemoveKeyButton computeId={computeId} fingerprint={sshKey.fingerprint} use={use} />
                        </li>
                    ))}
                </ul>
            </div>
            <span className="cp-fp mono" title={sshKey.fingerprint}>
                {shortFingerprint(sshKey.fingerprint)}
            </span>
            <span className="cp-typ mono">{sshKey.type}</span>
        </div>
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
            <button type="button" className="cp-remove" onClick={() => setOpen(true)}>
                Remove
            </button>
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

const REMOVAL_STATES: Record<SshKeyRemovalView["state"], { label: string; tone: WordTone }> = {
    PENDING: { label: "Waiting for the Server", tone: "warn" },
    SUCCEEDED: { label: "Removed", tone: "ok" },
    FAILED: { label: "Failed", tone: "danger" },
    EXPIRED: { label: "Not picked up", tone: "warn" },
};

function Removals({ removals }: { removals: SshKeyRemovalView[] }) {
    if (removals.length === 0) return null;
    return (
        <details className="cp-sec-more">
            <summary>Recent removals</summary>
            <div className="list-group">
                {removals.map((removal) => (
                    <div key={removal.id} className="row cp-removal">
                        <StatusWord tone={REMOVAL_STATES[removal.state].tone}>
                            {REMOVAL_STATES[removal.state].label}
                        </StatusWord>
                        <span className="min-w-0 flex-1">
                            <span className="mono">
                                {removal.account}@{removal.serverName}
                            </span>{" "}
                            <span className="mono cp-quiet">{shortFingerprint(removal.fingerprint)}</span>
                            <span className="cp-quiet block">
                                {removal.requestedByEmail}, <RelativeTime at={removal.createdAt} />
                                {removal.error && ` · ${removal.error}`}
                            </span>
                        </span>
                    </div>
                ))}
            </div>
        </details>
    );
}
