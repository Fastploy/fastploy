import { isCanvasKey } from "./graph-controls.utils";

/** The keydown a key on `target` sends, as the window's listener receives it. */
function keyOn(target: Element, init: KeyboardEventInit = {}) {
    let received: KeyboardEvent | undefined;
    const listen = (event: KeyboardEvent) => {
        received = event;
    };
    window.addEventListener("keydown", listen);
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true, ...init }));
    window.removeEventListener("keydown", listen);
    return received as KeyboardEvent;
}

function mount(html: string) {
    document.body.innerHTML = html;
    return document.querySelector("[data-target]") as Element;
}

afterEach(() => {
    document.body.innerHTML = "";
});

it("takes a key pressed on the page or a button", () => {
    expect(isCanvasKey(keyOn(mount("<button data-target>Zoom</button>")))).toBe(true);
    expect(isCanvasKey(keyOn(document.body))).toBe(true);
});

it("leaves keys typed into a field, a contenteditable, a dialog or a menu", () => {
    expect(isCanvasKey(keyOn(mount("<input data-target />")))).toBe(false);
    expect(isCanvasKey(keyOn(mount("<textarea data-target></textarea>")))).toBe(false);
    expect(isCanvasKey(keyOn(mount("<div contenteditable data-target></div>")))).toBe(false);
    expect(isCanvasKey(keyOn(mount("<div contenteditable='plaintext-only' data-target></div>")))).toBe(false);
    expect(isCanvasKey(keyOn(mount("<div role='dialog'><button data-target></button></div>")))).toBe(false);
    expect(isCanvasKey(keyOn(mount("<div role='menu'><div role='menuitem' data-target></div></div>")))).toBe(false);
});

it("leaves a select's typeahead to the select, open or closed", () => {
    // Radix Select: a combobox trigger while closed, a listbox of options while open.
    expect(isCanvasKey(keyOn(mount("<button role='combobox' data-target>Region</button>")))).toBe(false);
    expect(isCanvasKey(keyOn(mount("<div role='listbox'><div role='option' data-target>fra</div></div>")))).toBe(false);
});

it("leaves a key with a modifier, or one something already handled", () => {
    const button = mount("<button data-target>Zoom</button>");
    expect(isCanvasKey(keyOn(button, { metaKey: true }))).toBe(false);
    expect(isCanvasKey(keyOn(button, { ctrlKey: true }))).toBe(false);
    expect(isCanvasKey(keyOn(button, { altKey: true }))).toBe(false);
    const handled = new KeyboardEvent("keydown", { key: "f", cancelable: true });
    handled.preventDefault();
    expect(isCanvasKey(handled)).toBe(false);
});
