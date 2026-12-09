# Organization authorization boundary

Fastploy scopes every user-facing resource query to an explicit Organization identity. Browser sessions use the Active Organization, REST API keys are permanently bound to one Organization, and background work uses separately named trusted-system operations; an absent Organization never means unrestricted access. This keeps isolation enforceable without introducing a new authorization framework.
