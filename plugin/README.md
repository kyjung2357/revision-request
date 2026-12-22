# Revision Request plugin

Ask an agent to suggest edits in a `.rr` file, review them in VS Code, and check which changes you accepted.

## Requirements

- A desktop client with plugin, skill and stdio MCP support
- Node.js 22 or newer on `PATH` for the plugin launcher
- [Revision Request for VS Code](https://marketplace.visualstudio.com/items?itemName=kyjung2357.revision-request) in a trusted local folder

## Install from this repository

In **Add marketplace**, select the repository root containing `.agents/plugins/marketplace.json`. Install **Revision Request** from that marketplace. The plugin ZIP contains the contents of `plugin/`. Use it only with a host that accepts a standalone plugin package.

## Connect the intended workspace

1. Open the project folder in VS Code.
2. Run **Revision Request: Connect to Codex**, select the folder and confirm the settings path.
3. Reconnect the plugin’s `revision_request` MCP server. Leave the VS Code window open.

Use **Revision Request: Manage MCP Workspaces** to add or remove folders and refresh runtime paths. Restart the server after each change. You can use registered folders across chats without switching a global setting.

### Configure from Generic JSON

If you prefer the terminal or need a custom settings file, follow the [configuration guide](https://github.com/kyjung2357/revision-request/blob/main/docs/MCP.md#configure-the-plugin-from-generic-json).

## Diagnose and update

If tools are missing, run **Revision Request: Diagnose MCP Connection** in VS Code. Ask your agent to list the configured workspaces and check the intended one. See [connection diagnostics](https://github.com/kyjung2357/revision-request/blob/main/docs/MCP.md#diagnose-a-connection).

Update the extension and plugin separately, then reconnect. Older plugin launchers may fail to start with multiple folders.

## Use it

> Propose edits to the introduction in `paper.tex` and open the Revision Request preview. Keep the original unchanged.

> In the same request, shorten the pending suggestion about notation. Leave my earlier decisions alone.

> Explain each suggested change in the review menu. Keep the source free of review comments.

> Check which suggestions I accepted and which are still pending.

For LaTeX proposals, the agent can generate and open a [review PDF](https://github.com/kyjung2357/revision-request/blob/main/docs/PDF_REVIEW.md#automatic-builds-through-mcp). The first build asks permission in VS Code for the trusted folder. The agent checks the build log and can retry recoverable failures. Ask for the source preview only to skip the PDF.

## The user's review UI

Open **⋯ → Show change explanation** to read a reason. Choose **Accept**, **Ignore**, or **Undo** in VS Code. Agent decisions through MCP are disabled by default. See [review actions](https://github.com/kyjung2357/revision-request/blob/main/docs/REVIEW_ACTIONS.md) and the [MCP tool reference](https://github.com/kyjung2357/revision-request/blob/main/docs/MCP.md#tools).

[MIT](LICENSE)
