import { referenceOptions } from "./use-reference-options";

it("lists shared variables under environment, then each App's under its reference name", () => {
    expect(
        referenceOptions({
            shared: ["API_KEY"],
            services: [{ service: "main-db", appName: "Main DB", names: ["DATABASE_URL", "HOST"] }],
        }),
    ).toEqual([
        { service: "environment", name: "API_KEY", detail: "Shared variable" },
        { service: "main-db", name: "DATABASE_URL", detail: "Main DB" },
        { service: "main-db", name: "HOST", detail: "Main DB" },
    ]);
});
