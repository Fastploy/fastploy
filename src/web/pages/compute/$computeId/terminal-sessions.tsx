import { zodResolver } from "@hookform/resolvers/zod";
import { IconPlayerPlayFilled, IconTerminal2Filled } from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { keys } from "@/shared/api/keys";
import { securityContracts } from "@/shared/contracts/app/security";
import {
    type OpenServerTerminalModel,
    openServerTerminalZodModel,
    type ServerTerminalSessionView,
    type ServerTerminalView,
} from "@/shared/model/server-terminal.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { MoreRows } from "@/web/components/custom/list-limit";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { ServerName } from "@/web/components/custom/server-name";
import { Avatar } from "@/web/components/ui/avatar";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Form } from "@/web/components/ui/form";
import { Label } from "@/web/components/ui/label";
import { Switch } from "@/web/components/ui/switch";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { Actions } from "@/web/lib/utils/actions.utils";
import { SecuritySubHead } from "./security-layout";
import { useSecurityChange } from "./security-queries";

const ServerTerminal = lazy(() => import("./server-terminal"));
const RecordingView = lazy(() => import("./recording-view"));

export default function TerminalSessions({ computeId, view }: { computeId: string; view: ServerTerminalView }) {
    const setEnabled = useSecurityChange(securityContracts.setServerTerminalEnabled);
    const toggle = (enabled: boolean) =>
        setEnabled.run(
            { params: { computeId }, body: { enabled } },
            enabled ? "Server terminal turned on" : "Server terminal turned off",
        );
    return (
        <>
            <SecuritySubHead
                first
                title="Server terminal"
                help="A recorded root shell from the dashboard, without SSH. It needs a reason and a fresh two-factor code; the output is recorded."
                actions={
                    <>
                        <label htmlFor={`server-terminal-${computeId}`} className="cp-switch-line">
                            Allow
                            <Switch
                                id={`server-terminal-${computeId}`}
                                aria-label="Allow the Server terminal"
                                checked={view.enabled}
                                disabled={setEnabled.pending}
                                onCheckedChange={Actions.handler(toggle)}
                            />
                        </label>
                        {view.enabled && view.servers.length > 0 && (
                            <OpenTerminalButton computeId={computeId} servers={view.servers} />
                        )}
                    </>
                }
            />
            <SessionList computeId={computeId} sessions={view.sessions} />
        </>
    );
}

/** Opens a recorded root shell on one of the Servers, after a reason and a two-factor code. */
export function OpenTerminalButton({
    computeId,
    servers,
}: {
    computeId: string;
    servers: { id: string; name: string }[];
}) {
    const [open, setOpen] = useState(false);
    const [serverId, setServerId] = useState<string>();
    const server = servers.find(({ id }) => id === serverId) ?? servers[0];
    const [session, setSession] = useState<string>();
    const queryClient = useQueryClient();
    const openTerminal = useApiMutation(securityContracts.openServerTerminal, { problems: "caller" });
    const form = useForm<OpenServerTerminalModel>({
        resolver: zodResolver(openServerTerminalZodModel),
        defaultValues: { reason: "", code: "" },
    });
    const close = (next: boolean) => {
        setOpen(next);
        if (next) return;
        // The session just ended; the Security tab lists it with its recording.
        if (session)
            CatchUtils.detach(
                queryClient.invalidateQueries({
                    queryKey: keys.prefix(securityContracts.getComputeSecurity, { computeId }),
                }),
                "Reading the terminal sessions again",
            );
        setSession(undefined);
        form.reset();
    };
    const submit = form.handleSubmit(async (values) => {
        try {
            const opened = await openTerminal.mutateAsync({
                params: { computeId },
                body: { ...values, serverId: server.id },
            });
            setSession(opened.sessionId);
        } catch (error) {
            form.setError("code", { message: presentFailure(error).summary });
        }
    });
    return (
        <>
            <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
                <IconTerminal2Filled />
                Open terminal
            </Button>
            <Dialog open={open} onOpenChange={close}>
                <DialogContent size={session ? "full" : "sm"} className={session ? "h-[min(85dvh,820px)]" : undefined}>
                    <DialogHeader>
                        <DialogTitle>
                            {servers.length > 1 && !session ? "Open a terminal" : `Terminal on ${server.name}`}
                        </DialogTitle>
                        <DialogDescription>
                            {session
                                ? "Close this window to end the session."
                                : "Give a reason and your authenticator code."}
                        </DialogDescription>
                    </DialogHeader>
                    {session ? (
                        <DialogBody className="min-h-0 flex-1">
                            <Suspense fallback={null}>
                                <ServerTerminal sessionId={session} serverName={server.name} />
                            </Suspense>
                        </DialogBody>
                    ) : (
                        <Form {...form}>
                            <form onSubmit={Actions.handler(submit)} className="contents">
                                <DialogBody className="space-y-4">
                                    {servers.length > 1 && (
                                        <div className="space-y-2">
                                            <Label htmlFor={`terminal-server-${computeId}`}>Server</Label>
                                            <ChoiceSelect
                                                value={server.id}
                                                onValueChange={setServerId}
                                                triggerProps={{ id: `terminal-server-${computeId}` }}
                                                options={servers.map(({ id, name }) => ({ value: id, label: name }))}
                                            />
                                        </div>
                                    )}
                                    <InputFormField
                                        control={form.control}
                                        name="reason"
                                        label={<>Reason</>}
                                        inputProps={{ placeholder: "Check why the disk is filling up" }}
                                    />
                                    <InputFormField
                                        control={form.control}
                                        name="code"
                                        label={<>Authenticator code</>}
                                        inputProps={{
                                            inputMode: "numeric",
                                            autoComplete: "one-time-code",
                                            maxLength: 6,
                                        }}
                                    />
                                </DialogBody>
                                <DialogFormFooter onCancel={() => close(false)} submitLabel="Open terminal" />
                            </form>
                        </Form>
                    )}
                </DialogContent>
            </Dialog>
        </>
    );
}

const SESSIONS_SHOWN = 3;

function SessionList({ computeId, sessions }: { computeId: string; sessions: ServerTerminalSessionView[] }) {
    if (sessions.length === 0) {
        return (
            <div className="list-group">
                <p className="cp-empty-line">No terminal sessions yet</p>
            </div>
        );
    }
    return (
        <div className="list-group">
            <MoreRows
                limit={SESSIONS_SHOWN}
                noun="sessions"
                rows={sessions.map((session) => (
                    <div key={session.id} className="row cp-sess">
                        <Avatar name={session.userEmail} size="sm" />
                        <span className="cp-sess-text">
                            <span className="cp-why">{session.reason}</span>
                            <span className="cp-meta-l">
                                {session.userEmail}
                                {session.state !== "ENDED"
                                    ? ` · ${session.state === "ACTIVE" ? "Open" : "Connecting"}`
                                    : session.endReason
                                      ? ` · ${session.endReason}`
                                      : ""}
                            </span>
                        </span>
                        <ServerName name={session.serverName} className="cp-s-srv mono" />
                        <span className="cp-len">
                            {session.state === "ACTIVE" ? (
                                <span className="text-ok-text">Live</span>
                            ) : session.state !== "ENDED" ? (
                                "—"
                            ) : session.startedAt && session.endedAt ? (
                                duration(session.startedAt, session.endedAt)
                            ) : (
                                "—"
                            )}
                        </span>
                        <RelativeTime at={session.createdAt} className="cp-when" />
                        <span className="cp-rec">
                            {session.hasRecording && <RecordingButton computeId={computeId} session={session} />}
                        </span>
                    </div>
                ))}
            />
        </div>
    );
}

function duration(start: string, end: string) {
    const minutes = Math.max(0, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60_000));
    return minutes < 1 ? "Under 1 min" : `${minutes} min`;
}

function RecordingButton({ computeId, session }: { computeId: string; session: ServerTerminalSessionView }) {
    const { formatDateTime } = useDateFormat();
    const [recording, setRecording] = useState<string>();
    const fetchRecording = useApiMutation(securityContracts.getServerTerminalRecording, { problems: "caller" });
    const load = async () => {
        try {
            const result = await fetchRecording.mutateAsync({ params: { computeId }, body: { sessionId: session.id } });
            setRecording(result.recording);
        } catch (error) {
            toast.error(presentFailure(error).summary);
        }
    };
    return (
        <>
            <Button variant="ghost" size="sm" disabled={fetchRecording.isPending} onClick={Actions.handler(load)}>
                <IconPlayerPlayFilled />
                Recording
            </Button>
            <Dialog open={recording !== undefined} onOpenChange={(open) => !open && setRecording(undefined)}>
                <DialogContent size="full" className="h-[min(85dvh,820px)]">
                    <DialogHeader
                        actions={
                            recording && (
                                <Button variant="outline" size="sm" onClick={() => download(session, recording)}>
                                    Download
                                </Button>
                            )
                        }
                    >
                        <DialogTitle>Session on {session.serverName}</DialogTitle>
                        <DialogDescription>
                            {session.userEmail}, {formatDateTime(session.createdAt)}: {session.reason}
                            {session.recordingTruncated && " The recording stops at 5 MB of output."}
                        </DialogDescription>
                    </DialogHeader>
                    <DialogBody className="min-h-0 flex-1">
                        {recording && (
                            <Suspense fallback={null}>
                                <RecordingView recording={recording} />
                            </Suspense>
                        )}
                    </DialogBody>
                </DialogContent>
            </Dialog>
        </>
    );
}

function download(session: ServerTerminalSessionView, recording: string) {
    const url = URL.createObjectURL(new Blob([recording], { type: "application/x-asciicast" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${session.serverName}-${session.createdAt.slice(0, 19).replaceAll(":", "")}.cast`;
    link.click();
    URL.revokeObjectURL(url);
}
