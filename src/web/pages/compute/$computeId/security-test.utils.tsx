import { render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { ComputeLockdownView } from "@/shared/model/compute-lockdown.model";
import type { ServerAccessView } from "@/shared/model/server-access.model";
import type { ComputeSecurityView } from "@/shared/model/server-security.model";
import type { ServerTerminalView } from "@/shared/model/server-terminal.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";

/** What `GET /computes/:computeId/security` answers, with every part empty unless given. */
export function computeSecurity(
    parts: {
        security?: Partial<ComputeSecurityView>;
        lockdown?: Partial<ComputeLockdownView>;
        terminal?: Partial<ServerTerminalView>;
        access?: Partial<ServerAccessView>;
    } = {},
) {
    return {
        security: {
            servers: [],
            score: null,
            state: null,
            counts: { critical: 0, high: 0, medium: 0, low: 0 },
            ...parts.security,
        },
        lockdown: { lockdown: "STANDARD" as const, servers: [], rules: [], serverOptions: [], ...parts.lockdown },
        terminal: { enabled: false, servers: [], sessions: [], ...parts.terminal },
        access: { servers: [], keys: [], removals: [], ...parts.access },
    };
}

type TestApi = ReturnType<typeof createTestApi>;

/** Renders a Security tab component inside a fresh test API, answering as `answer` sets up before it renders. */
export function renderWithApi(ui: ReactElement, answer: (api: TestApi) => void = () => undefined) {
    const api = createTestApi();
    answer(api);
    const routing = createTestRouter();
    const wrapper = ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>
                <TooltipProvider>{children}</TooltipProvider>
            </api.wrapper>
        </routing.wrapper>
    );
    const rendered = render(ui, { wrapper });
    return { api, ...rendered };
}

/** The calls the test API received for one contract, in order. */
export function callsTo(api: TestApi, contract: unknown) {
    return api.calls.filter((call) => call.contract === contract);
}
