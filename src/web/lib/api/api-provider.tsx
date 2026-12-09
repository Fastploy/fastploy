import { createContext, type ReactNode, use } from "react";
import { type ApiClient, createApiClient } from "@/shared/api/client";

type ApiContextValue = {
    /** The typed client for `/api/app` and `/api/v1`, calling the page's own origin with the session cookie. */
    client: ApiClient;
};

const ApiContext = createContext<ApiContextValue>({
    client: createApiClient({ origin: "" }),
});

/** Supplies the typed client to the hooks below it; `AppProviders` mounts it once, and tests give a fake client. */
export function ApiProvider({ children, ...value }: ApiContextValue & { children: ReactNode }) {
    return <ApiContext value={value}>{children}</ApiContext>;
}

export function useApiContext() {
    return use(ApiContext);
}
