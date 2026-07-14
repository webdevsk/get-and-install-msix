# get-and-install-msix

A Bun/TypeScript CLI tool that automatically finds, downloads, and installs the latest `.msixbundle` package for a Microsoft Store app — using [store.rg-adguard.net](https://store.rg-adguard.net/) as the link source and native Windows `Add-AppxPackage` for installation.

Built for cases where you want a repeatable, scriptable way to grab and (re)install Store apps (e.g. WhatsApp Desktop) without going through the Microsoft Store UI.

---

## Features

- Fetches direct download links via the `store.rg-adguard.net` `GetFiles` API (no browser automation needed — static HTML response).
- Parses anchor tags with regex against **raw HTML** (not `textContent`, which strips `href` attributes).
- Automatically excludes `.BlockMap` companion files.
- Picks the **highest version** automatically when multiple builds are returned.
- Safely terminates a running instance of the app (by process name) before install, without touching shared system processes like `RuntimeBroker.exe`.
- Installs via PowerShell's `Add-AppxPackage`, wrapped in `try/catch` for clean error propagation and exit codes.
- Fully configurable via CLI flags — no code edits needed to target a different app.
- Colored, staged console logging for easy debugging.

---

## Requirements

- [Bun](https://bun.sh) installed on Windows.
- Windows 10/11 with PowerShell available (built-in).
- Admin rights may be required depending on the target app's install scope.

---

## Usage

```bash
bun run get-and-install-msix.ts [options]
```

### Examples

Install WhatsApp Desktop (default config):
```bash
bun run get-and-install-msix.ts
```

Target a different app by Store ProductId:
```bash
bun run get-and-install-msix.ts --productId 9nbdxk71nk08 --appName WhatsAppBeta --processName WhatsApp.Root
```

Restrict to a specific architecture and skip the admin hint:
```bash
bun run get-and-install-msix.ts --arch x64 --no-admin
```

Show help:
```bash
bun run get-and-install-msix.ts --help
```

---

## CLI Options

| Flag | Description | Default |
|---|---|---|
| `--productId <id>` | Microsoft Store ProductId | `9nksqgp7f2nh` (WhatsApp Desktop) |
| `--ring <ring>` | Release ring: `RP`, `WIS`, `WIF`, etc. | `RP` |
| `--lang <locale>` | Locale for the store listing | `en-US` |
| `--appName <pattern>` | Substring the package filename must contain | `WhatsAppDesktop` |
| `--arch <list>` | Comma-separated architectures to accept | `neutral,x64,arm64` |
| `--out <path>` | Directory to save the downloaded bundle | `./downloads` |
| `--processName <list>` | Comma-separated process name(s) to close before install | `WhatsApp.Root` |
| `--no-admin` | Skip the elevation hint for the install step | off |
| `-h`, `--help` | Show usage help | — |

---

## How It Works

1. **Fetch** — POSTs to `store.rg-adguard.net/api/GetFiles` with the app's ProductId, ring, and locale, returning an HTML table of download links.
2. **Parse** — Scopes the search to the `#selectBoxInfo` table, extracts all anchor tags via regex, filters out `.BlockMap` files, matches against `--appName` + `--arch`, then sorts candidates by semantic version (descending) to select the newest build.
3. **Terminate** — Closes any running process(es) matching `--processName` via `Get-Process` + `Stop-Process` in PowerShell. Does **not** touch `RuntimeBroker.exe`, since it's shared infrastructure across all running UWP apps and can't be reliably attributed to a single app via parent/child PID.
4. **Download** — Streams the matched `.msixbundle` to `--out`.
5. **Install** — Runs `Add-AppxPackage -Path <file>` inside a PowerShell `try/catch` block via `Bun.spawn`, capturing stdout/stderr and propagating a non-zero exit code on failure.

---

## Error Handling

- Every PowerShell step (`terminate`, `install`) wraps its logic in native `try/catch` with `$ErrorActionPreference = "Stop"`, so failures throw structured exceptions instead of silently continuing.
- Each `Stop-Process` call is individually caught, so one process failing to close doesn't abort the whole termination step.
- Non-zero exit codes and captured `stderr` are surfaced back into the Bun process and thrown as JS `Error`s, caught by `main()`'s top-level `try/catch`.
- The script exits with code `0` on success and `1` on any failure, making it safe to chain in batch files or CI-style automation.

---

## Notes & Caveats

- `store.rg-adguard.net` is a third-party mirror of Microsoft Store CDN links, not an official Microsoft endpoint. Links are widely reported as safe but represent a third-party trust dependency.
- Some apps (e.g. WhatsApp Beta) are separate Store listings with their own ProductId — check the Store URL to get the correct ID.
- If `Add-AppxPackage` fails with an HRESULT error, the message usually indicates the real cause (e.g. developer mode disabled, signature untrusted, dependency missing).
- Extend `--processName` with a comma-separated list if an app spawns multiple differently-named processes that need closing before install.
