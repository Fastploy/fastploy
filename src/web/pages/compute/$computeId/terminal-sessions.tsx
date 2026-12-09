import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { keys } from "@/shared/api/keys";
import { securityContracts } from "@/shared/contracts/app/security";
import { formatRelativeTime } from "@/shared/format/date";
import {
    type OpenServerTerminalModel,
    openServerTerminalZodModel,
    type ServerTerminalSessionView,
    type ServerTerminalView,
} from "@/shared/model/server-terminal.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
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
import { Switch } from "@/web/components/ui/switch";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { Actions } from "@/web/lib/utils/actions.utils";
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
        <Card>
            <CardContent className="space-y-6">
                <div className="flex items-center justify-between gap-6">
                    <label htmlFor={`server-terminal-${computeId}`} className="text-label-14 text-foreground">
                        Allow the Server terminal
                    </label>
                    <Switch
                        id={`server-terminal-${computeId}`}
                        checked={view.enabled}
                        disabled={setEnabled.pending}
                        onCheckedChange={Actions.handler(toggle)}
                    />
                </div>
                <SessionList computeId={computeId} sessions={view.sessions} />
            </CardContent>
        </Card>
    );
}

/** Opens a recorded root shell on one Server, after a reason and a two-factor code. */
export function OpenTerminalButton({ computeId, server }: { computeId: string; server: { id: string; name: string } }) {
    const [open, setOpen] = useState(false);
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
                Open terminal
            </Button>
            <Dialog open={open} onOpenChange={close}>
                <DialogContent size={session ? "full" : "sm"} className={session ? "h-[min(85dvh,820px)]" : undefined}>
                    <DialogHeader>
                        <DialogTitle>Terminal on {server.name}</DialogTitle>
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

function SessionList({ computeId, sessions }: { computeId: string; sessions: ServerTerminalSessionView[] }) {
    const paged = usePagedItems(sessions);
    const { formatDateTime } = useDateFormat();
    if (sessions.length === 0) {
        return <EmptyState size="sm" title="No terminal sessions yet" />;
    }
    return (
        <div>
            <ListRowGroup>
                {paged.items.map((session) => (
                    <ListRow key={session.id} density="comfortable" className="items-start">
                        <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="font-mono text-copy-13 text-foreground">{session.serverName}</span>
                                <span className="text-copy-13 text-muted-foreground">{session.userEmail}</span>
                                {session.state !== "ENDED" && (
                                    <StatusBadge size="sm" busy>
                                        {session.state === "ACTIVE" ? "Open" : "Connecting"}
                                    </StatusBadge>
                                )}
                            </div>
                            <p className="text-copy-13 text-foreground">{session.reason}</p>
                            <p className="text-copy-13 text-muted-foreground">
                                <span title={formatDateTime(session.createdAt)}>
                                    {formatRelativeTime(session.createdAt)}
                                </span>
                                {session.startedAt &&
                                    session.endedAt &&
                                    ` · ${duration(session.startedAt, session.endedAt)}`}
                                {session.endReason && ` · ${session.endReason}`}
                            </p>
                        </div>
                        {session.hasRecording && <RecordingButton computeId={computeId} session={session} />}
                    </ListRow>
                ))}
            </ListRowGroup>
            {paged.pager}
        </div>
    );
}

function duration(start: string, end: string) {
    const minutes = Math.max(0, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60_000));
    return minutes < 1 ? "under a minute" : `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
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
            <Button variant="outline" size="sm" disabled={fetchRecording.isPending} onClick={Actions.handler(load)}>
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
