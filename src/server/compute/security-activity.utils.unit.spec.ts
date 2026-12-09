import { describeFirewallRule, describeLockdown, describeRemovedRule } from "./security-activity.utils";

it("names lockdown changes and firewall rules for the Security activity history", () => {
    expect(describeLockdown("STRICT")).toBe("Set the lockdown to Strict");
    expect(describeLockdown("OFF")).toBe("Set the lockdown to Off");
    expect(
        describeFirewallRule({
            ports: "22",
            protocol: "TCP",
            source: "203.0.113.4",
            nodeId: "node-1",
            keepOpen: "HOUR",
        }),
    ).toBe("Opened TCP 22 to 203.0.113.4 on one Server for an hour");
    expect(describeFirewallRule({ ports: "60000-61000", protocol: "UDP", keepOpen: "ALWAYS" })).toBe(
        "Opened UDP 60000-61000 to anyone on every Server",
    );
    expect(describeFirewallRule({ ports: "8080", protocol: "TCP", keepOpen: "WEEK" })).toBe(
        "Opened TCP 8080 to anyone on every Server for a week",
    );
});

it("names the firewall rule someone removed", () => {
    const rule = { protocol: "TCP", portStart: 22, portEnd: 22, source: "203.0.113.4" };
    expect(describeRemovedRule({ ...rule, node: { name: "test-bed-1" } })).toBe(
        "Removed the firewall rule TCP 22 to 203.0.113.4 on test-bed-1",
    );
    expect(describeRemovedRule({ ...rule, portEnd: 30, source: null, node: null })).toBe(
        "Removed the firewall rule TCP 22-30 to anyone on every Server",
    );
});
