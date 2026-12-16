import type { ReactNode } from "react";
import { cn } from "@/web/lib/utils/utils";
import type { WordTone } from "./status-word.utils";

/** The design's status word: a dot and the state's word, in the state's colour. */
export function StatusWord({ tone, className, children }: { tone: WordTone; className?: string; children: ReactNode }) {
    return (
        <span className={cn("status", tone !== "off" && `${tone}-text`, className)}>
            <span className={cn("dot", tone)} aria-hidden="true" />
            {children}
        </span>
    );
}
