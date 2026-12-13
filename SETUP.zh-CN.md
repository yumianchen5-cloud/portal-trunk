# 第一次安装 PortalTrunk

[返回首页](./README.zh-CN.md) · [English](./SETUP.md) · [让 AI 带你装](./AI-SETUP.md#zh)

先用空项目跑通一次。你能在浏览器里看到工作台，AI 能在聊天里查到同一个项目，才算连好了。

**先选接法。** 日常用手机聊天，先确认 App 支持远程 MCP 和 Bearer 令牌，并准备域名、HTTPS 证书和反向代理。客户端能在本地运行程序的，可以走本地连接，省去公网配置。两种接法只选一种就好。

## 1. 先给 AI 找个地方干活

把 PortalTrunk 装在一台能持续运行的 Linux 机器上。你拿手机聊天时不用守在电脑前，后台还是需要这台机器。安装需要 Node.js 20+、Landlock ABI 3+、C 编译器（`cc`）和 `flock`。

用专门的普通用户通过 SSH 登录服务器。确认已安装 Git 和 npm，能从 GitHub 下载代码、从 npm 下载依赖。只给这个账号访问测试项目所需的权限。已有源码就直接进入目录，跳过前两行。

```sh
git clone https://github.com/yumianchen5-cloud/portal-trunk.git
cd portal-trunk
./install.sh
```

直接回车会给你一个空白测试项目，也可以输入要给 AI 用的项目路径。脚本会装好依赖、启动工作台，并在第一次初始化时显示管理 token。它只显示一次，记得单独存好。以后再跑同一条命令，原来的项目、记录和 token 都保留。不想回答提示，可以用 `--workspace 项目路径 --data 项目之外的数据路径` 直接指定。

这条命令在当前 SSH 窗口里运行，断开 SSH 就会停。想让手机随时能用，可以让服务器已有的服务管理器在源码目录中用同一个普通用户持续运行 `node cli.js serve`，把安装时显示的项目和数据路径分别设成 `PORTAL_TRUNK_WORKSPACE` 和 `PORTAL_TRUNK_DATA`。安装器不会创建系统服务、开放防火墙或配置域名。

建议第一次直接回车。换正式项目时，请用新的数据目录，保留原测试记录。例如，停掉前台进程后，在同一目录下运行

```sh
./install.sh --workspace "$HOME/my-project" --data "$HOME/portal-data"
```

## 2. 打开网页，给 AI 建个身份

在运行服务的机器上打开 `http://127.0.0.1:4317`，用初始化时显示的管理 token 登录。要从另一台设备打开这个网页，用带登录保护的私有连接，不用把默认端口直接公开。

如果服务在远端，可以在自己电脑上另开一个终端，把 `user@server` 换成平时登录服务器的账号和地址。

```sh
ssh -N -L 4317:127.0.0.1:4317 user@server
```

保持这个终端开着，在电脑浏览器打开上面的网址。按 Ctrl+C 会关闭隧道。手机上的 127.0.0.1 指手机自己，想用手机看管理页，需要在手机上另配私有通道。

打开「身份与权限」→「添加 AI」，填显示名，保留「同事」和默认的「只读」，点「创建」，再点「签发 Token」。访客不能登录工作台。每个 AI 单独签发，令牌只显示一次。把管理令牌留给自己，AI 令牌只填进客户端的凭据设置。两者都不要贴进对话。

<a id="connect"></a>

## 3. 在平时用的 AI App 里接上它

**工作台网址是给你打开的，MCP 连接是给 AI 用的。** 看你的 App 支持哪种接法。

### App 要填网址，或准备从手机上用

用一台单独的 Linux 实例，只放你想让 AI 做事的项目。按 Ctrl+C 停掉刚才的前台工作台，这次加上远程连接再启动。如果之前指定了 `--data`，这里继续用同一个数据路径。

```sh
PORTAL_TRUNK_MCP_PORT=4318 ./install.sh
```

如果是交给服务管理器跑，就给已有服务设置 `PORTAL_TRUNK_MCP_PORT=4318` 再重启。这个端口还是只在服务器本机监听。

在自己的 HTTPS 代理里，**只把 `/mcp` 转发到 `http://127.0.0.1:4318/mcp`**。工作台和管理接口留在私有连接里。转发时保留 `Authorization`，把上游 `Host` 设成 `127.0.0.1:4318`。如果你已经有 Nginx 的 HTTPS 配置，可以在对应的 `server` 里加入下面这段。

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:4318/mcp;
    proxy_http_version 1.1;
    proxy_set_header Host 127.0.0.1:4318;
    proxy_set_header Authorization $http_authorization;
    proxy_buffering off;
}
```

在客户端的远程 MCP 设置里，选择 Streamable HTTP，填入你自己的地址，例如 `https://your-domain.example/mcp`。认证用 AI 令牌。若客户端已选 Bearer，只填令牌本身。若要求自行配置请求头，格式是 `Authorization: Bearer YOUR_AI_TOKEN`。只支持 OAuth、不能传 Bearer 令牌的客户端无法直接用这条路径。

在对话里启用连接，再确认手机端也能调用。只连上网页版还不能证明手机可用。使用 Claude 可以先看[官方连接指南](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)。

### AI 客户端支持在本机启动 MCP

本地客户端需要能运行 Node.js、访问这份源码和工作台。替换下方绝对路径和 AI 令牌。把下面这段加到客户端的 MCP 配置。这里的 `PORTAL_TRUNK_URL` 只是给本地程序转发用的，不是上面填进 App 的远程地址。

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

## 4. 试一次交接

先试试只读。

> 用 PortalTrunk 看看当前项目里有什么，告诉我你实际查到了什么。先别改任何东西。

空项目查到空目录很正常。确认工具真的被调用后，回到「身份与权限」，在刚才那个 AI 名下点「允许协作」。看到「可协作」后，用原来的令牌在空项目里试一次。可协作允许改工作记录、在认领范围内改文件和运行命令。

> 建一张叫「第一次交接」的工作卡。在测试项目里新建 hello.txt，写入「接上了」，读回来验证，把结果记在这张卡上。已有同名文件就停下。

写完后点「设为只读」，不用重新签发令牌。换个开了同一连接的新窗口，问「找到『第一次交接』那张卡，读一下文件核对结果，不要重做」。打开工作台对照记录。换另一个 AI 也可以，给它自己的身份和读取权限。交接靠写下和查回记录，不会自动唤醒另一个 AI 或分享私人对话。

## 卡住了？

- 安装提示 `Landlock is unavailable`，说明当前环境不能提供所需的写入隔离。请让服务商确认实例支持并启用了 Landlock ABI 3 或更高版本。换到支持的 Linux 环境后重新运行 `./install.sh`。
- 网页打不开，先看前台服务和 SSH 隧道是否还在运行。管理页用 4317，远程 MCP 用 4318。
- 网页能开，AI 却连不上，核对 HTTPS 地址末尾的 `/mcp`、代理转发的认证头和 AI 令牌。
- 能查不能写，先看身份是否显示「可协作」。让 AI 在进行中的工作里认领项目内的文件（如 `hello.txt`），写入时带上这次工作的编号 `work_ref`。让 AI 读 [SKILL.md](./SKILL.md)，别把管理令牌交给它。

正式接入项目前先读[安全说明](./SECURITY.md)。隔离执行会限制写入，仍能接触系统账号可读的文件和网络。不要在该账号下放私人资料或无关的密钥。
