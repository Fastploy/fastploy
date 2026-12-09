import { appContracts } from "@/shared/contracts/app";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { useApiQuery } from "@/web/lib/api/use-api";

/** What the App uses now, as starting values for its limits; nothing while it loads or when it cannot be read. */
export function useResourceSuggestions(appId: string) {
    const { data } = useApiQuery(appContracts.getAppResources, { params: { appId } });
    return {
        suggestedMemoryMb: data?.ramAbsolutBytes
            ? Math.ceil(SizeConverter.fromBytesToMegabytes(data.ramAbsolutBytes))
            : undefined,
        suggestedCpuMillicores: data?.cpuAbsolutCores
            ? Math.max(1, Math.round(data.cpuAbsolutCores * 1000))
            : undefined,
    };
}
