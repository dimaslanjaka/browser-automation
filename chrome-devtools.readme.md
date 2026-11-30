# Chrome DevTools Integration with `pp launch-browser-agent`

This guide shows how to connect **Chrome DevTools MCP** and **chrome-devtools CLI** to an existing browser launched by `pp launch-browser-agent`.

---

## Prerequisites

1. Start your browser with fixed debugging port:
   ```bash
   pp launch-browser-agent --port=9222 --profile=agent-profile
   ```
   This launches Puppeteer with `--remote-debugging-port=9222` and outputs the WebSocket endpoint.

2. Verify port is listening:
   ```bash
   netstat -ano | findstr :9222
   ```

---

## Option 1: Chrome DevTools MCP Server (VS Code / Copilot)

### MCP Configuration (`.mcp.json`)

```json
{
  "mcpServers": {
    "chrome-devtools-mcp": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "chrome-devtools-mcp",
        "--browserUrl=http://localhost:9222"
      ]
    }
  }
}
```

**Key point:** Use `--browserUrl` (camelCase), NOT `--browser-url`.

### Usage in VS Code / Copilot

After restarting the MCP server (reload VS Code window):
- All Chrome DevTools tools will operate on your existing browser session
- Pages, cookies, and state are shared with `pp launch-browser-agent`

---

## Option 2: chrome-devtools CLI

### Start the background server ONCE

```bash
chrome-devtools start --browserUrl=http://localhost:9222
```

This connects to your existing browser and keeps the server running.

### Use commands (no flags needed)

```bash
# List pages in your existing browser
chrome-devtools list_pages

# Navigate a page
chrome-devtools navigate_page 1 --url "https://example.com"

# Take snapshot
chrome-devtools take_snapshot

# Fill form
chrome-devtools fill 1 "uid_123" "my text"

# Click element
chrome-devtools click 1 "uid_123"

# Screenshot
chrome-devtools take_screenshot --filePath screenshot.png

# Stop server when done
chrome-devtools stop
```

**Important:** The `--browserUrl` flag is ONLY for `chrome-devtools start`. Subsequent commands use the running server automatically.

---

## Complete Workflow Example

```bash
# Terminal 1: Start browser with debugging port
pp launch-browser-agent --port=9222 --profile=agent-profile

# Terminal 2: Start MCP server (for VS Code/Copilot)
# Uses .mcp.json config above - just reload VS Code

# Terminal 3: Or use CLI
chrome-devtools start --browserUrl=http://localhost:9222
chrome-devtools list_pages
chrome-devtools navigate_page 1 --url "https://sumatera.sitb.id/sitb2024/skrining"
chrome-devtools take_snapshot
# ... interact with the page ...
chrome-devtools stop
```

---

## What Gets Shared

When connected to `pp launch-browser-agent` browser:

| Shared | Not Shared |
|--------|------------|
| Open pages/tabs | Browser process ownership |
| Cookies & storage | Profile directory locks |
| Session state (login, etc.) | - |
| Fingerprint/stealth settings | - |
| Network conditions | - |

---

## Troubleshooting

| Issue | Fix |
|-------|-----|
| "Unknown argument: browserUrl" | Use `--browserUrl` only with `chrome-devtools start`, not other commands |
| MCP server launches new browser | Check `.mcp.json` uses `--browserUrl=http://localhost:9222` (camelCase) |
| Connection refused | Ensure `pp launch-browser-agent` is running and port 9222 is listening |
| Session expired on target site | Login manually in the browser, or use `pp` automation scripts to login first |

---

## References

- [chrome-devtools-mcp docs](https://github.com/ChromeDevTools/chrome-devtools-mcp)
- `pp launch-browser-agent --help` for all launcher options
- `chrome-devtools --help` for CLI commands
- `chrome-devtools start --help` for server options