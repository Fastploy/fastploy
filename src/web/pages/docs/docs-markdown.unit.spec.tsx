import { cleanup, render as renderDom, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { docsHref, headingId, renderMarkdown } from "./docs-markdown";

const Routing = createTestRouter().wrapper;
const render = (ui: React.ReactElement) => renderDom(ui, { wrapper: Routing });

const markdown = `# The title

Intro with **bold**, *emphasis*, ~~gone~~, \`a < b\` and a [page](cli.md#login).
Second line  
after a break, and [an outside link](https://example.com).

## First section

- one
- two

1. first
2. second

> A note.

### A detail

| Key | Meaning |
| --- | --- |
| \`port\` | The port |

---

## Second section

\`\`\`yaml
# comment
web:
  command: "yarn start"
\`\`\`

\`\`\`sh
# install
fastploy login
\`\`\`
`;

describe("docs Markdown", () => {
    afterEach(cleanup);

    it("renders a page for people: title and lead apart, anchored headings, steps, tables and callouts", () => {
        const { lead, body, headings } = renderMarkdown(markdown);
        expect(headings).toEqual([
            { id: "first-section", text: "First section" },
            { id: "second-section", text: "Second section" },
        ]);
        render(
            <div>
                <p data-testid="lead">{lead}</p>
                {body}
            </div>,
        );
        expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
        // The paragraph after the title is the lead, not part of the body.
        expect(screen.getByTestId("lead").textContent).toContain("Intro with bold");
        expect(screen.getByRole("heading", { level: 2, name: "First section" }).getAttribute("id")).toBe(
            "first-section",
        );
        expect(screen.getByRole("heading", { level: 3, name: "A detail" }).getAttribute("id")).toBe("a-detail");
        expect(screen.getByRole("link", { name: "page" }).getAttribute("href")).toBe("/docs/cli#login");
        expect(screen.getByRole("link", { name: "an outside link" }).getAttribute("rel")).toBe("noreferrer");
        expect(screen.getByText("a < b").tagName).toBe("CODE");
        expect(screen.getByText("bold").tagName).toBe("STRONG");
        expect(screen.getByText("emphasis").tagName).toBe("EM");
        expect(screen.getByText("gone").tagName).toBe("DEL");
        expect(screen.getAllByRole("listitem")).toHaveLength(4);
        expect(screen.getByRole("columnheader", { name: "Key" })).toBeTruthy();
        expect(screen.getByRole("cell", { name: "The port" }).className).toBe("");
        expect(screen.getByRole("cell", { name: "port" }).className).toBe("dc-key");
        expect(screen.getByText("first").closest("ol")?.className).toBe("dc-steps");
        expect(screen.getByText("A note.").closest("blockquote")?.className).toBe("dc-callout");
        expect(screen.getByRole("separator")).toBeTruthy();
    });

    it("keeps a link to a section of the page on the page, and names each copy button by its language", () => {
        const { body } = renderMarkdown(
            "# T\n\nThe lead.\n\nSee [below](#later).\n\n```yaml\na: 1\n```\n\n```\nplain\n```\n",
        );
        render(<div>{body}</div>);
        expect(screen.getByRole("link", { name: "below" }).getAttribute("href")).toBe("#later");
        expect(screen.getByRole("button", { name: "Copy yaml code" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
    });

    it("keeps a link inside a heading as text, since the heading is already a link", () => {
        const { body } = renderMarkdown("# Notes\n\n## Fixed [PR 7](https://github.com/acme/app/pull/7)\n");
        const { container } = render(<div>{body}</div>);
        expect(container.querySelectorAll("h2 a")).toHaveLength(1);
        expect(container.querySelector("h2")?.textContent).toBe("Fixed PR 7");
    });

    it("highlights YAML and shell comments, and copies the code as written", () => {
        const { body } = renderMarkdown(markdown);
        const { container } = render(<div>{body}</div>);
        expect(container.querySelector(".tok-propertyName")?.textContent).toBe("web");
        expect(container.querySelector(".tok-string")?.textContent).toBe('"yarn start"');
        expect([...container.querySelectorAll(".tok-comment")].map((node) => node.textContent)).toEqual([
            "# comment",
            "# install",
        ]);
        expect(container.querySelectorAll("pre")[1].textContent).toBe("# install\nfastploy login");
        cleanup();
        const { container: plain } = render(<div>{renderMarkdown("```\njust text\n```").body}</div>);
        expect(plain.querySelector("code")?.textContent).toBe("just text");
    });

    it("maps Markdown links to docs pages and anchors to ids", () => {
        expect(docsHref("index.md")).toBe("/docs/index");
        expect(docsHref("secrets.md#zeeli-vault")).toBe("/docs/secrets#zeeli-vault");
        expect(docsHref("/llms.txt")).toBe("/llms.txt");
        expect(headingId("Deploy on push!")).toBe("deploy-on-push");
        cleanup();
        const { container } = render(<div>{renderMarkdown("No title").body}</div>);
        expect(container.textContent).toBe("No title");
    });
});
