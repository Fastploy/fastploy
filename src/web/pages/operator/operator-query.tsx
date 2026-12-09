import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";

/** A console read: a placeholder while it loads, the problem when it failed, and the page once it is there. */
export function OperatorQuery<T>({
    query,
    children,
}: {
    query: UseQueryResult<T, unknown>;
    children: (data: T) => ReactNode;
}) {
    if (query.isError) return <ErrorBlock presentation={presentFailure(query.error)} />;
    if (query.data === undefined) return <Skeleton className="h-64 w-full" />;
    return children(query.data);
}
