import { IconLockFilled } from "@tabler/icons-react";
import { cleanup, render, screen } from "@testing-library/react";
import {
    PublicBrand,
    PublicCard,
    PublicFooter,
    PublicIntro,
    PublicMark,
    PublicNotice,
    PublicPage,
    PublicTitle,
} from "./public-page";

afterEach(cleanup);

describe("PublicPage", () => {
    it("names the tab, sets the card's width, and keeps its ground and footer", () => {
        const { container } = render(
            <PublicPage title="Sign in" width="narrow" footer={<PublicFooter />}>
                <PublicCard>
                    <PublicIntro>
                        <PublicBrand />
                        <PublicTitle title="Deploy Apps on your own Servers." lede="One line under it." />
                    </PublicIntro>
                </PublicCard>
            </PublicPage>,
        );
        expect(document.title).toBe("Sign in · Fastploy");
        expect(container.querySelector(".pb-col")?.getAttribute("data-width")).toBe("narrow");
        expect(container.querySelector(".pb-traffic")?.getAttribute("aria-hidden")).toBe("true");
        expect(screen.getByRole("heading", { level: 1, name: "Deploy Apps on your own Servers." })).toBeTruthy();
        expect(screen.getByText("Fastploy")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Docs" }).getAttribute("href")).toBe("/docs");
        expect(screen.getByText(`© ${new Date().getFullYear()} Fastploy`)).toBeTruthy();
    });

    it("stands with its ground alone, the default width and no title, while the page loads", () => {
        document.title = "Fastploy";
        const { container } = render(<PublicPage />);
        expect(document.title).toBe("Fastploy");
        expect(container.querySelector(".pb-col")?.hasAttribute("data-width")).toBe(false);
        expect(container.querySelector(".pb-card")).toBeNull();
    });

    it("says what happened in place of a form, with the link that moves on", () => {
        render(<PublicNotice message="Account created. Verify your email, then sign in." />);
        expect(screen.getByRole("status").textContent).toBe("Account created. Verify your email, then sign in.");
        expect(screen.getByRole("link", { name: "Return to sign in" }).getAttribute("href")).toBe("/auth");
    });

    it("leaves out the heading inside a dialog, which has its own, and marks the tone", () => {
        const { container } = render(
            <>
                <PublicTitle lede="Enter the code from your authenticator app." />
                <PublicMark icon={IconLockFilled} tone="danger" />
            </>,
        );
        expect(screen.queryByRole("heading")).toBeNull();
        expect(container.querySelector(".pb-mark")?.getAttribute("data-tone")).toBe("danger");
    });
});
