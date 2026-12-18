import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { spokenText } from "@/__tests__/spoken-text.utils";
import { ServerName } from "./server-name";

afterEach(cleanup);

/** The parts a name is drawn in: what may be cut, then the ending that stays. */
function drawnParts(name: string) {
    const { container } = render(<ServerName name={name} />);
    const parts = [...container.querySelectorAll('[aria-hidden="true"]')].map((part) => part.textContent);
    cleanup();
    return parts;
}

describe("ServerName", () => {
    it("keeps a short ending after a dash, dot or underscore apart from what may be cut", () => {
        expect(drawnParts("eu-server-12")).toEqual(["eu-server", "-12"]);
        expect(drawnParts("node_a")).toEqual(["node", "_a"]);
        expect(drawnParts("db.eu")).toEqual(["db", ".eu"]);
        expect(drawnParts("server")).toEqual(["server"]);
        expect(drawnParts("eu-production")).toEqual(["eu-production"]);
    });

    it("reads as the whole name, with the whole name on hover", () => {
        const { container } = render(<ServerName name="eu-server-1" className="where" />);
        const name = container.firstElementChild as Element;
        expect(spokenText(name)).toBe("eu-server-1");
        expect(name.getAttribute("title")).toBe("eu-server-1");
        expect(name.className).toBe("server-name where");
    });
});
