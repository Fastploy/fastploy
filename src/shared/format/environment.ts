/**
 * An Environment's name as the UI shows it: "staging" from a fastploy.yaml reads "Staging", like the
 * "Production" every Project starts with. Names with capitals are the customer's and stay.
 */
export function environmentLabel(name: string): string {
    return name === name.toLowerCase() ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}
