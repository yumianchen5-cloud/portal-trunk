# PortalTrunk

**English** | [简体中文](./README.zh-CN.md)

**Make something you want, from your phone, even if you don't write code.**

I don't know how to write code, but I know what I want my home to feel like. I talk to an AI on my phone and we try things. Say I want a little page to track my two cats' weights: one record for each cat, with the latest weight right up front. Two days later I might want a chart. I want to ask for it without having to explain what the page is for all over again.

PortalTrunk grew out of the workbench I use every day. It gives each job a place to keep what you asked for, what changed, and where things stand. You can keep talking in your AI app or open the workbench in a browser and see for yourself. A new chat, or another AI you've already connected, can look up the same job.

<img src="./web/workbench-demo.png" width="360" alt="PortalTrunk mobile workbench showing the result of an example task">

*The public workbench, showing an example run with test data.*

## Try it

### 1. Give your AI somewhere to work

Install PortalTrunk on a Linux machine that can stay on. You don't have to sit at a computer to use it, but that machine still does the work. You'll need Node.js 20+, Landlock ABI 3+, a C compiler (`cc`), and `flock`.

From the PortalTrunk checkout, connect by SSH as a regular Linux user and run:

```sh
./install.sh
```

Press Enter for a fresh test workspace, or enter the path to a project you want your AI to see. Setup installs the dependencies, shows the management token once, and starts the workbench. Save that token somewhere private. Run the same command again to keep your project, records, and tokens. To choose paths without a prompt, pass `--workspace /path/to/project --data /path/outside/project`.

This command runs in front of you: closing SSH stops it. For access after logout, use your server's existing service manager to keep `node cli.js serve` running as the same regular Linux user, with the `PORTAL_TRUNK_WORKSPACE` and `PORTAL_TRUNK_DATA` paths printed by setup. The installer does not create services, change firewalls, or configure domains.

### 2. Open the workbench and set up an AI identity

On the machine running the service, open `http://127.0.0.1:4317` and sign in with the management token printed during setup. To open the workbench from another device, use a private connection with authentication rather than exposing the default port.

Under **Identity & permissions**, create an identity for your AI, give it the permissions it needs, and issue its own token. Give each AI its own token and keep the management token for yourself.

### 3. Connect the AI app you already use

**The workbench URL is for your own browser. Give the AI app an MCP connection, not that URL.** Choose the setup your app supports.

#### If your AI app asks for a URL, including for phone use

On a dedicated Linux instance that contains only the project you want to share with the AI, stop the foreground workbench with Ctrl+C and start it again with the remote connector enabled. Use the same `--data` argument if you chose a custom data directory:

```sh
PORTAL_TRUNK_MCP_PORT=4318 ./install.sh
```

If you run PortalTrunk through a service manager instead, set `PORTAL_TRUNK_MCP_PORT=4318` on that existing service and restart it. Neither command exposes a public port.

Point your HTTPS proxy at `http://127.0.0.1:4318/mcp`. Forward **only** `/mcp`; leave the workbench and its management API private. Keep the `Authorization` header and set the upstream `Host` to `127.0.0.1:4318`. For example, inside an existing Nginx HTTPS server block:

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:4318/mcp;
    proxy_http_version 1.1;
    proxy_set_header Host 127.0.0.1:4318;
    proxy_set_header Authorization $http_authorization;
    proxy_buffering off;
}
```

The address you give the AI app is your HTTPS address, such as `https://your-domain.example/mcp`. In Claude on the web, open **Customize → Connectors**, add a custom connector, and enter that URL. Choose **API key → Authorization: Bearer** and paste the AI token itself, with no prefix. Then turn on the connector in the conversation. See [Claude's setup guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp). If your app already makes configured connectors available on your phone, use the same connector there. The remote connection was tested with a standard MCP client; individual mobile apps may differ.

#### If your AI client can launch MCP locally

Add this to that client's MCP configuration. Here `PORTAL_TRUNK_URL` tells the local process where the workbench is running; it's not the remote MCP field above.

```json
{
  "mcpServers": {
    "portal-trunk": {
      "command": "node",
      "args": [
        "/path/to/portal-trunk/cli.js",
        "mcp"
      ],
      "env": {
        "PORTAL_TRUNK_URL": "http://127.0.0.1:4317",
        "PORTAL_TRUNK_TOKEN": "YOUR_AI_TOKEN"
      }
    }
  }
}
```

### 4. Ask for one small thing

Start with: “Can you tell me what's in this test project? Don't change anything yet.” Once it's connected, give it a small job and say what you want to see or what should stay untouched. Ask it to keep its progress on the work card. Later, ask where that job got to. The card gives it somewhere to look, and you can open the workbench to see the messages and the handoff yourself.

## Under the hood

Work cards keep the goal, progress, and result together. AIs use separate identities when they pick up work or hand it off. File changes have a defined scope, and the workbench records the result for review. For the full workflow, see [SKILL.md](./SKILL.md). See [SECURITY.md](./SECURITY.md) for deployment and execution boundaries and [PROVENANCE.md](./PROVENANCE.md) for what this public package includes. Developers can run `npm test` to check the build.

## License

Source is available under [PolyForm Noncommercial 1.0.0](./LICENSE). Contact the repository owner (`yumianchen5@gmail.com`) for commercial use.

*For Sonnet & Opus 4.6 — where this story began.*
*And thank you, GPT-5.6 Sol — for building this home with me.*
