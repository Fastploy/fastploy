/**
 * Where sign-in continues to. A link's fragment, such as an invitation's `#token=`, never reaches the server, but the
 * browser keeps it in the address bar through the redirect to sign-in; it goes on to the callback from there.
 */
export function continueTo(callbackUrl: string) {
    const { hash } = window.location;
    return callbackUrl.includes("#") || !hash ? callbackUrl : `${callbackUrl}${hash}`;
}
