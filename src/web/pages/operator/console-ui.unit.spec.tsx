import { cleanup, render } from "@testing-library/react";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { AccountState, ComputeState, OrganizationState, RunState } from "./console-ui";

afterEach(cleanup);

const view = (node: React.ReactNode) => render(<TooltipProvider>{node}</TooltipProvider>).container;

it.each([
    ["PENDING", "Queued"],
    ["SUPERSEDED", "Replaced"],
    ["ERROR", "Failed"],
    ["COMPLETED", "Done"],
    ["SUCCESS", "Done"],
    ["RUNNING", "Running"],
    ["SKIPPED", "Skipped"],
    ["DENIED", "Denied"],
])("says the run state %s as %s, the workspace's word for it", (status, word) => {
    expect(view(<RunState status={status} />).textContent).toBe(word);
});

it("marks a failed run in the danger tone and a running one with a loader", () => {
    expect(view(<RunState status="FAILED" />).querySelector(".danger-text")).not.toBeNull();
    expect(view(<RunState status="RUNNING" />).querySelector(".loader")).not.toBeNull();
});

it.each([
    ["READY", "Connected"],
    ["UNREACHABLE", "Needs attention"],
    ["DECOMMISSIONING", "Removing"],
    ["CONNECTING", "Setup pending"],
    ["SOMETHING_NEW", "Setup pending"],
])("names Compute %s as %s, like the Compute page", (status, word) => {
    expect(view(<ComputeState status={status} />).textContent).toBe(word);
});

it("reads an Organization and an account as Active, Suspended or Deleted", () => {
    expect(view(<OrganizationState status="ACTIVE" />).textContent).toBe("Active");
    expect(view(<OrganizationState status="SUSPENDED" reason="Unpaid" />).textContent).toBe("Suspended");
    expect(view(<AccountState banned={false} deleted={false} />).textContent).toBe("Active");
    expect(view(<AccountState banned deleted={false} />).textContent).toBe("Suspended");
    expect(view(<AccountState banned={false} deleted />).textContent).toBe("Deleted");
});
