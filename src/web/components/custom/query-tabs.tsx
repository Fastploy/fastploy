import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { Tabs } from "@/web/components/ui/tabs";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";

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
    const navigate = useNavigate();
    const searchParams = useSearchParams();
    const requestedValue = searchParams.get(param);
    const value = requestedValue && values.includes(requestedValue) ? requestedValue : defaultValue;

    const onValueChange = (nextValue: string) => {
        const params = new URLSearchParams(searchParams.toString());
        params.set(param, nextValue);
        CatchUtils.detach(navigate({ href: `?${params}`, replace: true, resetScroll: false }), "Switching the tab");
    };

    return (
        <Tabs value={value} onValueChange={onValueChange} className={className}>
            {children}
        </Tabs>
    );
}
