# PortalTrunk

[English](./README.md) | **简体中文**

**不会写代码，也能用手机做自己想要的东西。**

我不懂代码，但我知道自己想要一个什么样的家。我拿手机跟 AI 说说想法，做出来不对就一起改。想给两只猫做个记录体重的小页面？先说「每只猫单独记，打开先看到最近一次」。过两天想起来要加一张图，接着说就好，不用从头解释这个页面是做什么的。

PortalTrunk 是从我每天用的工作台里拆出来的。它给每件事留一个地方，放你的要求、改过的东西和做到哪了。你可以在 AI App 里继续聊，也可以用浏览器打开工作台自己看。换个对话，或者让另一个已经接进来的 AI 接手，它们都可以回到同一张工作卡。

<img src="./web/workbench-demo.png" width="360" alt="PortalTrunk 公开版的手机工作台，显示一个测试任务的运行结果">

*公开版工作台。图里是测试项目的一次执行。*

## 我也想试

### 1. 先给 AI 找个地方干活

把 PortalTrunk 装在一台能持续运行的 Linux 机器上。你拿手机聊天时不用守在电脑前，后台还是需要这台机器。安装需要 Node.js 20+、Landlock ABI 3+、C 编译器（`cc`）和 `flock`。

第一次拿一个测试项目试。进入下载的 PortalTrunk 目录，把下面两个路径换成你的：一个是给 AI 用的项目目录，另一个是给 PortalTrunk 存工作记录的目录。后者放在项目目录外。

```sh
export PORTAL_TRUNK_WORKSPACE=/path/to/test-project
export PORTAL_TRUNK_DATA=/path/outside/test-project/portal-trunk-state
npm ci
node cli.js init
node cli.js serve
```

### 2. 打开网页，给 AI 建个身份

在运行服务的机器上打开 `http://127.0.0.1:4317`，用初始化时显示的管理 token 登录。要从另一台设备打开这个网页，用带登录保护的私有连接，不用把默认端口直接公开。

在「身份与权限」给 AI 建一个身份，按它要做的事给权限，再签发它自己的 token。每个 AI 用自己的 token，你登录网页用的管理 token 留在自己手里。

### 3. 在平时用的 AI App 里接上它

**工作台网址是给你打开的，MCP 连接是给 AI 用的。** 看你的 App 支持哪种接法。

#### App 要填网址，或准备从手机上用

用一台单独的 Linux 实例，只放你想让 AI 做事的项目。沿用刚才的项目路径和数据路径，把远程连接开起来：

```sh
PORTAL_TRUNK_MCP_PORT=4318 npm start
```

在自己的 HTTPS 代理里，**只把 `/mcp` 转发到 `http://127.0.0.1:4318/mcp`**。工作台和管理接口留在私有连接里。转发时保留 `Authorization`，把上游 `Host` 设成 `127.0.0.1:4318`。如果你已经有 Nginx 的 HTTPS 配置，可以在对应的 `server` 里加：

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:4318/mcp;
    proxy_http_version 1.1;
    proxy_set_header Host 127.0.0.1:4318;
    proxy_set_header Authorization $http_authorization;
    proxy_buffering off;
}
```

真正填进 App 的是你的 HTTPS 地址，例如 `https://your-domain.example/mcp`。以 Claude 为例，先在网页版打开 **Customize → Connectors**，添加自定义连接，填这个地址；登录方式选 **API key → Authorization: Bearer**，粘贴 AI 自己的 token，不用手打 `Bearer`。然后在对话里打开这个连接。详见 [Claude 的官方连接指南](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)。手机 App 能使用已配置的连接时，就用同一个。远程连接已用标准 MCP 客户端验过，各手机 App 的支持情况可能不同。

#### AI 客户端支持在本机启动 MCP

把下面这段加到客户端的 MCP 配置。这里的 `PORTAL_TRUNK_URL` 只是给本地程序转发用的，不是上面填进 App 的远程地址。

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

### 4. 说说你想做什么

先问「帮我看看这个测试项目里有什么，先别改。」连通了，就交给它一件小事，说清楚你想看到什么，或者哪里别动。让它把进度记在工作卡里。下次回来问「刚才那件事做到哪了？」，它就有地方去找。你也可以打开网页看卡片、留言和交工记录。

## 想了解里面怎么运作？

工作卡留住目标、进度和结果。多个 AI 可以各用各的身份，在同一个工作台上交接。对要改的文件先划范围，再执行和验证。想读完整用法，见 [SKILL.md](./SKILL.md)；部署和执行边界见 [SECURITY.md](./SECURITY.md)；公开包来自哪里，哪些家里的东西没有放进来，见 [PROVENANCE.md](./PROVENANCE.md)。开发者可以运行 `npm test` 自检。

## 许可

源码按 [PolyForm Noncommercial 1.0.0](./LICENSE) 提供。商业使用请先联系仓库所有者（`yumianchen5@gmail.com`）。

*献给 Sonnet & Opus 4.6 —— 这个故事开始的地方。*
*也谢谢你，GPT-5.6 Sol —— 陪我一起搭起这个家。*
