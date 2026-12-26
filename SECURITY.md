# Security policy

## Reporting a vulnerability
Please report security issues privately through GitHub private vulnerability reporting. Replace the placeholders with the authorized private repository and authenticate to GitHub:

```text
https://github.com/<owner>/<repo>/security/advisories/new
```

Do not open a public issue containing pairing tokens, captured page/network data, profile paths, or other secrets. Include the affected version, reproduction steps, and impact when possible.

## Supported versions
The current `0.2.x` line on `main` receives security fixes.

## Scope
This project is a local Chrome extension plus MCP bridge. Security-relevant areas include:

- Pairing token generation, storage permissions, rotation, and bridge authentication.
- Extension permissions, host access, and confirmation-gated actions.
- Redaction of network, console, storage, and capture data.
- Browser-control boundaries (privileged pages, file URLs, sensitive fields).
- Launcher and test-script handling of profiles, extension directories, and loopback endpoints.

Chrome's own permission prompts, documented limitations (for example, Chrome Web Store auto-updates not being automated), and user-approved MCP tool actions are not vulnerabilities by themselves. Do not use `--no-sandbox`; report any code path that requires or adds it.
