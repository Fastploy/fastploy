import type { ReactNode } from "react";
import { Tabs } from "@/web/components/ui/tabs";
import { useSearchParams, useSetSearchParam } from "@/web/lib/hooks/use-search-params";

export default function QueryTabs({
    children,
    defaultValue,
    values,
    param = "tab",
    className,
}: {
    children: ReactNode;
    defaultValue: string;
    values: readonly string[];
    param?: string;
    className?: string;
}) {
    const searchParams = useSearchParams();
    const onValueChange = useSetSearchParam(param);
    const requestedValue = searchParams.get(param);
    const value = requestedValue && values.includes(requestedValue) ? requestedValue : defaultValue;

    return (
        <Tabs value={value} onValueChange={onValueChange} className={className}>
            {children}
        </Tabs>
    );
}
