const DESTRUCTIVE_ACTION =
    /^(delete|remove|detach|revoke|forget|disconnect|discard|destroy|purge|wipe|turn off|retry deletion)\b/i;

/**
 * The confirm button's colour says what it does: the solid red of a destructive confirmation for anything that
 * removes or disables, even when the caller forgot to mark it, and the primary colour for everything else.
 */
export function confirmButtonVariant(data: { okButton?: string; destructive?: boolean }) {
    return data.destructive || DESTRUCTIVE_ACTION.test(data.okButton ?? "") ? "destructive-solid" : "default";
}
