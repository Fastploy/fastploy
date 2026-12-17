import { render, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { Contract } from "@/shared/api/contract";
import { appContracts } from "@/shared/contracts/app";

const LEVEL = {
    platform_owner: "owner",
    platform_operator: "manager",
    platform_support: "reader",
    platform_auditor: "reader",
} as const;

/**
 * `/me` for someone in the operator console: their platform role (none for a customer) and whether two-factor
 * sign-in is on, from which their operator level follows as the server computes it.
 */
export function operatorMe({
    platformRole = "platform_operator",
    twoFactorEnabled = true,
}: {
    platformRole?: keyof typeof LEVEL | null;
    twoFactorEnabled?: boolean;
} = {}) {
    const level = platformRole ? LEVEL[platformRole] : null;
    return {
        user: { id: "operator-1", email: "ops@example.com", name: "Ops", twoFactorEnabled },
        organization: null,
        organizations: [],
        platformRole,
        can: {
            manageOrganization: false,
            manageTeam: false,
            manageIntegrations: false,
            manageCompute: false,
            manageDomains: false,
            accessBackups: false,
            operator: level && !twoFactorEnabled ? "reader" : level,
        },
        projects: {},
        apps: {},
    };
}

type TestApi = ReturnType<typeof createTestApi>;

/**
 * A console page or component on the fake API and a test router, as the given operator, with the routes `answer` sets up; `sent`
 * lists what it sent to a change.
 */
export function renderConsole(
    ui: ReactElement,
    { me = operatorMe(), answer }: { me?: ReturnType<typeof operatorMe>; answer?: (api: TestApi) => void } = {},
) {
    const api = createTestApi();
    api.answer(appContracts.getMe, me);
    answer?.(api);
    const Routing = createTestRouter("/operator").wrapper;
    const view = render(ui, {
        wrapper: ({ children }) => (
            <Routing>
                <api.wrapper>{children}</api.wrapper>
            </Routing>
        ),
    });
    const sent = (contract: Contract) =>
        api.calls.filter((call) => call.contract === contract).map(({ params, body }) => ({ params, body }));
    return { api, view, sent };
}

/** A console page's markup once its read answered and its heading showed, for asserting on what it says. */
export async function consoleHtml(
    ui: ReactElement,
    answer: (api: TestApi) => void,
    me: ReturnType<typeof operatorMe> = operatorMe(),
) {
    const { view } = renderConsole(ui, { me, answer });
    await waitFor(() => expect(view.container.querySelector("h1")).toBeTruthy());
    return view.container.innerHTML;
}
