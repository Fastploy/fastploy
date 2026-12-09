import { cleanup, render as renderUi, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { AppEventsDialog } from "./app-events-dialog";

let api = createTestApi();
const answerEvents = (events: unknown) => api.answer(appContracts.listAppEvents, events);
const eventCalls = () => api.calls.filter(({ contract }) => contract === appContracts.listAppEvents);
const render = (ui: ReactElement) => {
    const routing = createTestRouter();
    return renderUi(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>{children}</api.wrapper>
            </routing.wrapper>
        ),
    });
};

beforeEach(() => {
    api = createTestApi();
});

const event = {
    id: "e1",
    eventTime: new Date("2026-10-13T10:00:00Z"),
    reason: "EXITED",
    note: "The container exited with code 1; it starts again in 40s.",
    type: "Warning",
    replica: "r3f9c2a1b7e4d",
    count: 1,
};
const digest = "a".repeat(12) + "b".repeat(52);
const pulled = {
    ...event,
    id: "e2",
    reason: "PULLING",
    note: `Pulling the image "web@sha256:${digest}".`,
    type: "Normal",
    count: 1,
};

afterEach(cleanup);

describe("AppEventsDialog", () => {
    it("loads the App's events each time it opens", async () => {
        answerEvents([event]);
        const app = createTestApp({ id: "app-1", name: "web" });
        const { rerender } = render(<AppEventsDialog app={app} open onOpenChange={() => undefined} />);

        expect(await screen.findByText("Exited")).toBeTruthy();
        expect(screen.getByText("Replica r3f9c2a1b7e4d")).toBeTruthy();
        rerender(<AppEventsDialog app={app} open={false} onOpenChange={() => undefined} />);
        rerender(<AppEventsDialog app={app} open onOpenChange={() => undefined} />);
        expect(await screen.findByText("Exited")).toBeTruthy();
        expect(eventCalls()).toHaveLength(2);
        expect(eventCalls()[0]?.params).toEqual({ appId: "app-1" });
    });

    it("shows each event in product words with what the Compute said", async () => {
        answerEvents([event, pulled]);
        render(<AppEventsDialog app={createTestApp({ id: "app-1" })} open onOpenChange={() => undefined} />);

        const [warning, normal] = await screen.findAllByRole("listitem");
        expect(warning.textContent).toContain("Warning: Exited");
        expect(warning.textContent).toContain("The container exited with code 1; it starts again in 40s.");
        expect(warning.textContent).toContain("EXITED");
        expect(normal.textContent).toContain("Downloading image");
        expect(normal.textContent).not.toContain("Warning");
        expect(normal.textContent).not.toContain("1 times");
        const note = screen.getByText(`Pulling the image "web".`);
        expect(note.getAttribute("title")).toBeNull();
        expect(normal.querySelector("time")?.getAttribute("title")).toBe("13 Oct 2026, 10:00:00 UTC");
    });

    it("leaves out a message that only repeats the title", async () => {
        const started = { ...event, id: "e3", reason: "STARTED", note: "Container started", type: "Normal", count: 1 };
        answerEvents([started]);
        render(<AppEventsDialog app={createTestApp({ id: "app-1" })} open onOpenChange={() => undefined} />);

        expect(await screen.findAllByText("Container started")).toHaveLength(1);
    });

    it("names each check that failed, by the Agent's words", async () => {
        const check = {
            ...event,
            id: "e4",
            reason: "CHECK_FAILED",
            note: "The readiness check fails: answered 503",
        };
        answerEvents([check]);
        render(<AppEventsDialog app={createTestApp({ id: "app-1" })} open onOpenChange={() => undefined} />);

        const [item] = await screen.findAllByRole("listitem");
        expect(item?.textContent).toContain("Readiness check failed");
        expect(item?.textContent).toContain("answered 503");
    });

    it("names no Replica for an event of the whole App, such as the autoscaler's", async () => {
        const scaled = {
            ...event,
            id: "e5",
            reason: "SCALED_UP",
            note: "2 → 4 Replicas: CPU use was 140% of the CPU reserved, above the 70% target.",
            type: "Normal",
            replica: "",
        };
        answerEvents([scaled]);
        render(<AppEventsDialog app={createTestApp({ id: "app-1" })} open onOpenChange={() => undefined} />);

        const [item] = await screen.findAllByRole("listitem");
        expect(item?.textContent).toContain("Replicas added");
        expect(item?.textContent).toContain("140% of the CPU reserved");
        expect(item?.textContent).not.toContain("Replica ");
    });

    it("says when there are no events", async () => {
        answerEvents([]);
        render(<AppEventsDialog app={createTestApp({ id: "app-1" })} open onOpenChange={() => undefined} />);

        expect(await screen.findByText("No events in the last 7 days")).toBeTruthy();
    });

    it("says why events did not load", async () => {
        answerEvents(new ApiProblem(403, { title: "Forbidden" }));
        render(<AppEventsDialog app={createTestApp({ id: "app-1" })} open onOpenChange={() => undefined} />);
        expect(await screen.findByText("You don't have access to this.")).toBeTruthy();
    });
});
