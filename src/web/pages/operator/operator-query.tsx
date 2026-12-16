import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { ConsoleHead } from "./console-ui";

/**
 * A console read: its page's shape while it loads, the problem when it failed, and the page once it is there. A page
 * whose head is the answer (`answer`) holds the head's place too, so the answer lands where its placeholder was.
 */
export function OperatorQuery<T>({
    query,
    answer,
    children,
}: {
    query: UseQueryResult<T, unknown>;
    answer?: boolean;
    children: (data: T) => ReactNode;
}) {
    if (query.isError)
        return (
            <>
                {answer && <ConsoleHead loading />}
                <ErrorBlock presentation={presentFailure(query.error)} />
            </>
        );
    if (query.data === undefined) return <ConsoleLoading answer={answer} />;
    return children(query.data);
}

/** A console page while its reads load: the head's place when it is the answer, and rows at their own height. */
export function ConsoleLoading({ answer }: { answer?: boolean }) {
    return (
        <>
            {answer && <ConsoleHead loading />}
            <div className="list-group" role="status" aria-label="Loading">
                {["a", "b", "c", "d", "e"].map((row) => (
                    <div key={row} className="op-kv">
                        <Skeleton className="h-4 w-48" />
                    </div>
                ))}
            </div>
        </>
    );
}
