import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { AgentProgress } from "@/shared/agent-protocol/v1/enroll";
import { computeContracts } from "@/shared/contracts/app/compute";
import { useApiContext } from "@/web/lib/api/api-provider";

/** An install step the new Server's installer reported. */
export type InstallStep = Pick<AgentProgress, "step" | "state" | "detail">;
/** What a change that makes a setup code answers: the Compute, and the command that holds the code. */
type IssuedSetup = { computeId: string; installerCommand: string; setupCode: string };
type Setup = { computeId: string; command: string; setupCode: string };

/** While the installer runs, its progress is read this often. */
const INSTALL_REFRESH_MS = 3_000;

const isInstalled = (steps: InstallStep[]) =>
    steps.some(({ step, state }) => step === "installed" && state === "SUCCEEDED");

/**
 * The install a setup code started, read again until its Server is installed. The key holds the code, so what answers
 * for an earlier code never shows for a newer one; it stays outside the Compute's keys, which an install invalidates.
 */
function useInstall(setup: Setup | undefined) {
    const { client } = useApiContext();
    return useQuery({
        queryKey: ["app", "server-install", setup?.computeId, setup?.setupCode],
        queryFn: ({ signal }) =>
            client.call(
                computeContracts.getServerInstall,
                { params: { computeId: setup?.computeId ?? "" }, body: { setupCode: setup?.setupCode ?? "" } },
                { signal },
            ),
        enabled: setup !== undefined,
        refetchInterval: ({ state }) => (isInstalled(state.data?.steps ?? []) ? false : INSTALL_REFRESH_MS),
    });
}

/**
 * One Server's install, as the dialogs that add a Server follow it: the command with its setup code, then each step
 * its installer reports, until the Server is installed. A new code starts over; a code that answers after a newer
 * one was asked for, or after `reset`, is dropped.
 */
export function useServerSetup() {
    const queryClient = useQueryClient();
    const [setup, setSetup] = useState<Setup>();
    // The last code asked for was refused: the change has shown its problem, and the page offers to ask again.
    const [failed, setFailed] = useState(false);
    const request = useRef(0);
    useEffect(() => {
        return () => {
            request.current += 1;
        };
    }, []);

    const begin = async (issue: () => Promise<IssuedSetup>) => {
        const version = ++request.current;
        setSetup(undefined);
        setFailed(false);
        // A refused change has shown its problem already.
        const issued = await issue().catch(() => undefined);
        if (request.current !== version) return;
        if (!issued) {
            setFailed(true);
            return;
        }
        setSetup({ computeId: issued.computeId, command: issued.installerCommand, setupCode: issued.setupCode });
    };
    const reset = () => {
        request.current += 1;
        setSetup(undefined);
        setFailed(false);
    };

    const install = useInstall(setup);
    const steps = setup ? (install.data?.steps ?? []) : [];
    const installed = isInstalled(steps);
    // The new Server shows on the Compute's page and in the list.
    useEffect(() => {
        if (installed) void queryClient.invalidateQueries({ queryKey: ["app", "computes"] });
    }, [installed, queryClient]);

    const serverName = setup ? (install.data?.serverName ?? undefined) : undefined;
    return { setup, failed, steps, serverName, installed, begin, reset };
}
