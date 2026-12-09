/** The URL shown in the field: everything but the secret ID. Copy still takes the whole URL. */
export function maskedDeployHookUrl(url: string) {
    return url.replace(/([?&]id=).+$/, "$1••••••••");
}
