import type { ReactNode } from "react";
import type { InputOf, OutputOf } from "@/shared/api/client";
import type { Contract } from "@/shared/api/contract";
import { securityContracts } from "@/shared/contracts/app/security";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { Toast } from "@/web/lib/utils/toast.utils";

type ComputeSecurity = OutputOf<typeof securityContracts.getComputeSecurity>;
type TrafficBlocking = OutputOf<typeof securityContracts.getTrafficBlocking>;

/** While a security check or a lockdown change is out, its results are read again this often. */
const SETTLING_REFRESH_MS = 3_000;

/** The Compute's security reads, shared by every section that shows part of them; `settling` reads them again. */
export function useComputeSecurity(computeId: string, settling?: (data: ComputeSecurity) => boolean) {
    return useApiQuery(
        securityContracts.getComputeSecurity,
        { params: { computeId } },
        { refetchInterval: ({ state }) => (state.data && settling?.(state.data) ? SETTLING_REFRESH_MS : false) },
    );
}

/** The Servers a terminal can open on: none while the Server terminal is off. */
export function useTerminalServers(computeId: string) {
    const { data } = useComputeSecurity(computeId);
    return data?.terminal.enabled ? data.terminal.servers : [];
}

/** A section's content once its read arrived: a placeholder while it loads, the problem when it failed. */
export function Loaded<T>({
    query,
    children,
}: {
    query: { data: T | undefined; error: unknown };
    children: (data: T) => ReactNode;
}) {
    if (query.data !== undefined) return children(query.data);
    if (query.error) return <ErrorBlock presentation={presentFailure(query.error)} />;
    return <Skeleton className="h-32 w-full" />;
}

/** One read of the blocking settings, shared by the four blocking sections. */
export function TrafficBlockingSection({
    computeId,
    children,
}: {
    computeId: string;
    children: (view: TrafficBlocking) => ReactNode;
}) {
    const query = useApiQuery(securityContracts.getTrafficBlocking, { params: { computeId } });
    return <Loaded query={query}>{children}</Loaded>;
}

/** A security change through the API, shown as a toast that ends in `success` or the problem's summary. */
export function useSecurityChange<C extends Contract>(contract: C) {
    const mutation = useApiMutation(contract, { problems: "caller" });
    return {
        pending: mutation.isPending,
        run: (input: InputOf<C>, success: string) => Toast.fromMutation(() => mutation.mutateAsync(input), success),
    };
}
