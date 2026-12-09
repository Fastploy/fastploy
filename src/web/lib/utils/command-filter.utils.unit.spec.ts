import { commandFilter } from "./command-filter.utils";

it("matches whole search words in the name or keywords, and ranks names that start with the search first", () => {
    expect(commandFilter("WordPress", "draw", ["blog"])).toBe(0);
    expect(commandFilter("draw.io", "draw")).toBe(1);
    expect(commandFilter("Self-hosted draw.io", "draw")).toBe(0.8);
    expect(commandFilter("PostgreSQL", "sql db", ["db", "sql"])).toBe(0.5);
    expect(commandFilter("PostgreSQL", "  ")).toBe(1);
    expect(commandFilter("PostgreSQL", "POST")).toBe(1);
});
