import { useLocation } from "@tanstack/react-router";
import { useMemo } from "react";

export function useSearchParams(): URLSearchParams {
    const search = useLocation({ select: (location) => location.searchStr });
    return useMemo(() => new URLSearchParams(search), [search]);
}
