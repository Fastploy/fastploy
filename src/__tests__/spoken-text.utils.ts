/** An element's text as assistive technology reads it: without what is `aria-hidden`, such as a name drawn in parts. */
export function spokenText(element: Element): string {
    const copy = element.cloneNode(true) as Element;
    for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
    return copy.textContent ?? "";
}
