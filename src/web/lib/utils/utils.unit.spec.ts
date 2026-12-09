import { cn } from "./utils";

it("keeps a type-scale size beside a text colour", () => {
    expect(cn("text-copy-13 text-muted-foreground")).toBe("text-copy-13 text-muted-foreground");
    expect(cn("text-button-14", "text-primary-foreground")).toBe("text-button-14 text-primary-foreground");
});

it("still lets a later size or colour replace an earlier one", () => {
    expect(cn("text-copy-13", "text-heading-16")).toBe("text-heading-16");
    expect(cn("text-copy-13", "text-sm")).toBe("text-sm");
    expect(cn("text-muted-foreground", "text-danger")).toBe("text-danger");
});
