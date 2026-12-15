import { useMemo } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { ReferenceOption } from "@/web/components/custom/reference-suggestions.utils";
import { useApiQuery } from "@/web/lib/api/use-api";

type ReferenceNames = { shared: string[]; services: { service: string; appName: string; names: string[] }[] };

/** Shared variables first, as `environment.NAME`, then each other App's, named after the App. */
export function referenceOptions({ shared, services }: ReferenceNames): ReferenceOption[] {
    return [
        ...shared.map((name) => ({ service: "environment", name, detail: "Shared variable" })),
        ...services.flatMap(({ service, appName, names }) => names.map((name) => ({ service, name, detail: appName }))),
    ];
}

/** What `${{` suggests in the App's variables; read only for someone who can change them. */
export function useReferenceOptions(appId: string, enabled: boolean): ReferenceOption[] {
    const { data } = useApiQuery(appContracts.listAppReferenceVariables, { params: { appId } }, { enabled });
    return useMemo(() => (data ? referenceOptions(data) : []), [data]);
}
