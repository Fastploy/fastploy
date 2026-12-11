import { eachApart, runSteps } from "./pass.utils";

const failure = new Error("database unavailable");
beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

it("runs every step in order, past one that fails, and logs that one under its name", async () => {
    const ran: string[] = [];
    await runSteps({
        "The first failed.": async () => {
            ran.push("first");
            throw failure;
        },
        "The second failed.": () => {
            ran.push("second");
            throw failure;
        },
        "The third failed.": async () => ran.push("third"),
    });

    expect(ran).toEqual(["first", "second", "third"]);
    expect(vi.mocked(console.error).mock.calls).toEqual([
        ["The first failed. The next pass tries again.", failure],
        ["The second failed. The next pass tries again.", failure],
    ]);
});

it("takes every item, past one that fails", async () => {
    const taken: string[] = [];
    await eachApart(
        ["a", "b", "c"],
        1,
        (item) => `${item} failed.`,
        async (item) => {
            if (item === "a") throw failure;
            taken.push(item);
        },
    );

    expect(taken).toEqual(["b", "c"]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith("a failed. The next pass tries again.", failure);
});
