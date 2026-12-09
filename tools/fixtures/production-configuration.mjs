export function productionConfiguration() {
    return {
        PUBLIC_URL: "https://platform.test",
        FP_PLATFORM_DOMAIN: "apps.platform.test",
        FP_CLOUDFLARE_ZONE_ID: "a".repeat(32),
        FP_EMAIL_FROM: "Fastploy <mail@platform.test>",
        FP_ACME_EMAIL: "ops@platform.test",
        FP_CHECKPOINT_REMOTE: "backups:bucket/control-plane",
        FP_CANARY_COMPUTE_ID: "11111111-1111-4111-8111-111111111111",
        FP_DEAD_MAN_URL: "https://hc-ping.test/check",
        POSTGRES_PASSWORD: "test-postgres-password",
        BETTER_AUTH_SECRET: "test-auth-secret",
        FP_ENCRYPTION_KEY: "test-encryption-key",
        FP_AGENT_GATEWAY_KEY: "test-agent-key",
        FP_CLOUDFLARE_DNS_API_TOKEN: "test-cloudflare-token",
        FP_SMTP_URL: "smtps://mailer:test-smtp-password@smtp.platform.test:465",
        FP_CHECKPOINT_KEY: "a".repeat(64),
        FP_CHECKPOINT_RCLONE_CONFIG: "[backups]\ntype = s3\nprovider = AWS\n",
        CLOUDFLARE_TUNNEL_TOKEN: "test-tunnel-token",
    };
}
