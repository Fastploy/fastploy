import { useCallback, useRef, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { RunOutputState } from "@/shared/model/app-job.model";
import type { ParsedAppLogLine } from "@/shared/utils/app-log.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { LogLines } from "@/web/components/custom/log-lines";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { useApiContext } from "@/web/lib/api/api-provider";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useAutoScroll } from "@/web/lib/hooks/use-auto-scroll";
import { useSerializedPolling } from "@/web/lib/hooks/use-serialized-polling";
import { RunLog } from "./run-log";

const READ_EVERY_MS = 2_000;

type Output = {
    lines: ParsedAppLogLine[];
    /** Undefined until the first answer. */
    state?: RunOutputState;
    serverOffline: boolean;
    /** Why the last read failed; the next one tries again. */
    problem?: string;
    /** It was read before the run ended. */
    followed: boolean;
};

/** Reads on until the run ended and Fastploy kept its output. */
function useRunOutput(appId: string, runId: string) {
    const { client } = useApiContext();
    const [log] = useState(() => new RunLog());
    const [output, setOutput] = useState<Output>({ lines: [], serverOffline: false, followed: false });
    const reading = useRef<Promise<void>>(undefined);
    const read = useCallback(() => {
        const next = async () => {
            const since = log.since();
            try {
                const { output: part, ...answer } = await client.call(appContracts.getRunOutput, {
                    params: { appId, runId },
                    query: since ? { since } : {},
                });
                const lines = log.add(part);
                setOutput(({ followed }) => ({ ...answer, lines, followed: followed || answer.state !== "ENDED" }));
            } catch (error) {
                const { summary } = presentFailure(error);
                setOutput((current) => ({ ...current, problem: summary }));
            }
        };
        // Two reads at once would both start from the same line.
        reading.current ??= next().finally(() => {
            reading.current = undefined;
        });
        return reading.current;
    }, [client, log, appId, runId]);
    useSerializedPolling(read, READ_EVERY_MS, true, output.state !== "ENDED");
    return output;
}

/** A run's output as its Server writes it, then what Fastploy kept of it. Each run needs its own, by `key`. */
export default function RunOutput({ appId, runId }: { appId: string; runId: string }) {
    const output = useRunOutput(appId, runId);
    // A run that had ended opens at its first line; one in progress follows its newest.
    const scroll = useAutoScroll(output.followed ? output.lines.at(-1)?.id : undefined);
    if (output.lines.length === 0 && output.state !== "ENDED") return <EmptyState {...waitingFor(output)} />;
    const notice = staleNotice(output);
    return (
        <>
            {notice && (
                <Alert variant="warning">
                    <AlertDescription>{notice}</AlertDescription>
                </Alert>
            )}
            <div
                ref={scroll.ref}
                onScroll={scroll.onScroll}
                role="log"
                aria-label="Run output"
                className="min-h-0 flex-1 overflow-auto rounded-md bg-surface-input p-3"
            >
                <LogLines
                    lines={output.lines}
                    placeholder={output.state === "ENDED" ? "This run printed nothing." : "No output yet."}
                />
            </div>
        </>
    );
}

/** Why the lines shown may not be the newest. */
function staleNotice({ state, serverOffline, problem }: Output) {
    if (state === "ENDED") return undefined;
    if (problem) return `The newest output could not be read. ${problem}`;
    return serverOffline && "Its Server is offline. The rest of the output appears here once it is back.";
}

type Waiting = Record<Exclude<RunOutputState, "ENDED">, { title: string; description: string }>;

const WAITING: Waiting = {
    WAITING: { title: "Starting the run", description: "Output appears here once its Server started it." },
    LIVE: { title: "No output yet", description: "Lines appear here as the run prints them." },
    READING: { title: "Reading the output", description: "The run ended. Its output appears here in a moment." },
};
const WAITING_FOR_SERVER: Waiting = {
    WAITING: {
        title: "Waiting for its Server",
        description: "Its Server is offline. The run starts once it is back, or fails after 15 minutes.",
    },
    LIVE: {
        title: "Its Server is offline",
        description: "The run may still go on there. Its output appears here once the Server is back.",
    },
    READING: {
        title: "Its Server is offline",
        description: "The run ended. Its output appears here once the Server is back.",
    },
};

function waitingFor({ state, serverOffline, problem }: Output) {
    if (problem) return { title: "The output could not be read", description: problem };
    if (!state || state === "ENDED") return { title: "Loading the output" };
    return (serverOffline ? WAITING_FOR_SERVER : WAITING)[state];
}
