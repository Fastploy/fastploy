/** The logos of the services Fastploy connects to, drawn from their own artwork in `public/provider-icons`. */
type LogoProps = { alt: string; className?: string };

export function CloudflareLogo({ alt, className }: LogoProps) {
    return <img src="/provider-icons/cloudflare.svg" alt={alt} width={460} height={271} className={className} />;
}

/** Zeeli Vault's app icon: the white shield on its blue tile. */
export function ZeeliVaultLogo({ alt, className }: LogoProps) {
    return <img src="/provider-icons/zeeli-vault.svg" alt={alt} width={24} height={24} className={className} />;
}
