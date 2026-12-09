import { parentNames } from "./domain-name.utils";

it("lists a hostname and its parents, most specific first, without the top-level label", () => {
    expect(parentNames("eu.apps.example.co.uk")).toEqual([
        "eu.apps.example.co.uk",
        "apps.example.co.uk",
        "example.co.uk",
        "co.uk",
    ]);
    expect(parentNames("localhost")).toEqual([]);
});
