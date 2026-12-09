export default function FastployLogo({ className }: { className?: string }) {
    return (
        <img
            src="/brand/fastploy-mark.svg"
            alt="Fastploy"
            width={32}
            height={32}
            loading="eager"
            className={className}
        />
    );
}
