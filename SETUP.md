# Install PortalTrunk

[Back to overview](./README.md) · [简体中文](./SETUP.zh-CN.md) · [Ask an AI to guide you](./AI-SETUP.md#en)

Start with an empty project. You're connected when you can open the workbench in a browser and your AI can inspect the same project from chat.

**Choose a connection first.** For mobile chat, check for remote MCP with Bearer authentication and prepare a domain, HTTPS certificate and reverse proxy. A client that can run local programs can skip the public endpoint and use local MCP. Choose one route.

## 1. Give your AI somewhere to work

Install PortalTrunk on a Linux machine that can stay on. You don't have to sit at a computer to use it, but that machine still does the work. You'll need Node.js 20+, Landlock ABI 3+, a C compiler (`cc`), and `flock`.

Sign in over SSH as a dedicated non-root user. Check that Git and npm are available and that the server can reach GitHub and the npm registry. Limit this account to the test project. If you have the source already, enter that directory and skip the first two lines.

```sh
git clone https://github.com/yumianchen5-cloud/portal-trunk.git
cd portal-trunk
./install.sh
```

Press Enter for a fresh test workspace, or enter the path to a project you want your AI to see. Setup installs the dependencies, shows the management token once, and starts the workbench. Save that token somewhere private. Run the same command again to keep your project, records, and tokens. To choose paths without a prompt, pass `--workspace /path/to/project --data /path/outside/project`.

This command runs in the foreground. Closing SSH stops it. For access after logout, use your server's existing service manager to keep `node cli.js serve` running from the checkout as the same regular Linux user, with the `PORTAL_TRUNK_WORKSPACE` and `PORTAL_TRUNK_DATA` paths printed by setup. The installer does not create services, change firewalls, or configure domains.

For a first run, press Enter. Use a fresh data directory when you switch to a real project. After stopping the foreground process, run the following from the same checkout with your own paths.

```sh
./install.sh --workspace "$HOME/my-project" --data "$HOME/portal-data"
```

## 2. Open the workbench and set up an AI identity

On the machine running the service, open `http://127.0.0.1:4317` and sign in with the management token printed during setup. To open the workbench from another device, use a private connection with authentication rather than exposing the default port.

For a remote server, open a second terminal on your computer. Replace `user@server` with your usual SSH destination.

```sh
ssh -N -L 4317:127.0.0.1:4317 user@server
```

Keep that terminal open and visit the address above on your computer. Ctrl+C closes the tunnel. On a phone, 127.0.0.1 points to the phone itself. Set up a private connection on that device if you want to view the dashboard there.

Open **Identity & permissions → Add AI**. Enter a display name, keep **Colleague** and **Read only**, choose **Create**, then **Issue token**. Visitors cannot sign in to the workbench. Issue a separate token for each AI. Copy it now as it appears only once. Keep the management token for yourself. Enter the AI token only in the client's credential settings. Keep both out of chats.

<a id="connect"></a>

## 3. Connect the AI app you already use

**The workbench URL is for your own browser. Give the AI app an MCP connection, not that URL.** Choose the setup your app supports.

### If your AI app asks for a URL, including for phone use

On a dedicated Linux instance that contains only the project you want to share with the AI, stop the foreground workbench with Ctrl+C and start it again with the remote connector enabled. Use the same `--data` argument if you chose a custom data directory.

```sh
PORTAL_TRUNK_MCP_PORT=4318 ./install.sh
```

If you run PortalTrunk through a service manager instead, set `PORTAL_TRUNK_MCP_PORT=4318` on that existing service and restart it. Neither command exposes a public port.

Point your HTTPS proxy at `http://127.0.0.1:4318/mcp`. Forward **only** `/mcp`. Leave the workbench and its management API private. Keep the `Authorization` header and set the upstream `Host` to `127.0.0.1:4318`. Inside an existing Nginx HTTPS server block, use this location.

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:4318/mcp;
    proxy_http_version 1.1;
    proxy_set_header Host 127.0.0.1:4318;
    proxy_set_header Authorization $http_authorization;
    proxy_buffering off;
}
```

In the remote MCP settings, choose Streamable HTTP and use your own address, such as `https://your-domain.example/mcp`. If the app supplies the Bearer prefix, paste just the AI token. For a custom header, use `Authorization: Bearer YOUR_AI_TOKEN`. An OAuth-only client that cannot send this token cannot connect directly this way.

Enable the connector in a conversation and test it on your phone too. A working web connection alone doesn't establish mobile support. Claude users can consult the [official connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

### If your AI client can launch MCP locally

The client needs Node.js, the source checkout and access to the workbench. Substitute the absolute path and the AI token. Add this to that client's MCP configuration. Here `PORTAL_TRUNK_URL` tells the local process where the workbench is running. Use the HTTPS endpoint above for remote MCP.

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

<a id="try"></a>

## 4. Try a handoff

Start with a read-only request.

> Use PortalTrunk to inspect the current project. Tell me what you actually found. Don't change anything yet.

An empty listing is fine for a fresh project. Check that a tool actually ran. In **Identity & permissions**, choose **Enable collaboration** for that AI. Once you see **Collaborate**, try this in the empty project with the same token. Collaboration allows changes to work records, scoped file edits and commands.

> Create a card called “First handoff”. Create hello.txt in the test project with the text “Connected”. Read it back and record the result on that card. Stop if the file already exists.

Choose **Set read only** after the write. Keep the same token and open a fresh chat with the same connector enabled. Ask it to “Find the First handoff card and check the file against the recorded result without redoing the work.” Compare it with the workbench. To try another AI, give it its own identity and read access. Handoffs depend on recording and retrieving work. They don't wake another AI or share private chats.

## Stuck?

- If setup reports `Landlock is unavailable`, ask the provider whether this instance supports and enables Landlock ABI 3 or later. Rerun `./install.sh` on a supported Linux host.
- Page unavailable? Check the foreground service and SSH tunnel. The dashboard uses 4317 and remote MCP uses 4318.
- Dashboard works but the AI can't connect? Check the HTTPS path ends in `/mcp`, the proxy forwards the authorization header and the client has the AI token.
- Reads work but edits fail? Check for **Collaborate**. Ask the AI to claim the project file (for example, `hello.txt`) on its active work and pass the work ID as `work_ref` when writing. Give the AI [SKILL.md](./SKILL.md) and keep your management token private.

Read [SECURITY.md](./SECURITY.md) before connecting a real project. Isolated execution limits writes. It still has network access and can read files available to the OS account. Keep personal data and unrelated secrets away from that account.
