import { listChangeText } from "./list-change.utils";

it("names what a list adds and removes, and nothing for a new order", () => {
    expect(listChangeText(["A", "B"], ["A", "B", "C"])).toBe("adds C");
    expect(listChangeText(["A", "B"], ["B", "D"])).toBe("adds D; removes A");
    expect(listChangeText(["A", "B"], ["B", "A"])).toBeUndefined();
});
