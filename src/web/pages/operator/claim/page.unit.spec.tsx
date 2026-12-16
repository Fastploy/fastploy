import { screen } from "@testing-library/react";

vi.mock("./claim-form", () => ({ default: () => <form aria-label="Claim form" /> }));

import { operatorMe, renderConsole } from "@/__tests__/operator-console-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import PlatformClaimPage from "./page";

const Routing = createTestRouter("/operator/claim").wrapper;
const customer = { ...operatorMe({ platformRole: null }), user: { ...operatorMe().user, email: "ada@example.com" } };

it("sends platform operators to the operator console", async () => {
    const { api } = renderConsole(
        <Routing>
            <PlatformClaimPage />
        </Routing>,
        { me: operatorMe({ platformRole: "platform_support" }) },
    );
    const link = await screen.findByRole("link", { name: "Open the platform console" });
    expect(link.getAttribute("href")).toBe("/operator");
    expect(api.calls.some(({ contract }) => contract === appContracts.getPlatformClaim)).toBe(false);
});

it("offers the one-time claim while the platform is unclaimed", async () => {
    renderConsole(
        <Routing>
            <PlatformClaimPage />
        </Routing>,
        {
            me: customer,
            answer: (api) => api.answer(appContracts.getPlatformClaim, { claimed: false }),
        },
    );
    expect(await screen.findByText("Claim platform owner")).toBeTruthy();
    expect(
        screen.getByText(
            (_, node) =>
                node?.className === "pb-lede" &&
                node.textContent === "Signed in as ada@example.com. This account becomes the first platform owner.",
        ),
    ).toBeTruthy();
    expect(screen.getByRole("form", { name: "Claim form" })).toBeTruthy();
});

it("explains how to get access once the platform is claimed", async () => {
    renderConsole(
        <Routing>
            <PlatformClaimPage />
        </Routing>,
        {
            me: customer,
            answer: (api) => api.answer(appContracts.getPlatformClaim, { claimed: true }),
        },
    );
    expect(await screen.findByText("Platform already claimed")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Claim form" })).toBeNull();
});
