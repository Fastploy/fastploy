/**
 * An Environment's name as the UI shows it: "staging" from a fastploy.yaml reads "Staging", like the
 * "Production" every Project starts with. Only a plain lowercase word is capitalised: "pr-482", "eu-west" and
 * names with capitals are slugs or the customer's own, and stay as written.
 */
export function environmentLabel(name: string): string {
    return /^[a-z]+$/.test(name) ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}
