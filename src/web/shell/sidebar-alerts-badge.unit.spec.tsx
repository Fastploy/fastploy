import { cleanup, render, screen } from "@testing-library/react";
import { UnreadAlertsBadge } from "./sidebar-alerts-badge";

afterEach(cleanup);

it("shows the count, caps it, and hides when nothing is unread", () => {
    const { rerender } = render(<UnreadAlertsBadge count={3} />);
    expect(screen.getByText("3").textContent).toBe("3 unread Alerts");
    rerender(<UnreadAlertsBadge count={120} />);
    expect(screen.getByText("99+").textContent).toBe("99+ unread Alerts");
    rerender(<UnreadAlertsBadge count={0} compact />);
    expect(screen.queryByText(/unread/)).toBeNull();
});
