import { render, screen } from "@testing-library/react";
import { EnvironmentCodeEditor } from "./environment-code-editor";

it("renders distinct syntax spans for keys, values and comments", () => {
    render(<EnvironmentCodeEditor value={'# example\nTOKEN=example\nURL="https://example.test"'} readOnly />);
    const comment = screen.getByText("# example");
    const key = screen.getByText("TOKEN");
    const value = screen.getByText("example");
    expect(new Set([comment.className, key.className, value.className]).size).toBe(3);
    expect(comment.tagName).toBe("SPAN");
    expect(key.tagName).toBe("SPAN");
    expect(value.tagName).toBe("SPAN");
});
