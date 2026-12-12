# Revision Request plugin

Create `.rr` proposals from the current source, open them in the Revision Request VS Code preview, and check the user's review results. Proposed changes remain pending until reviewed. Ordinary direct-edit requests do not invoke this workflow.

This folder is a self-contained local plugin package with skills and a stdio MCP launcher. It connects to the existing VS Code extension; it does not bundle a second review engine.

## Requirements

- A local desktop plugin host with support for skills and stdio MCP.
- Node.js **22 or newer** on `PATH` for this plugin's launcher. No npm installation is needed.
- The [Revision Request VS Code extension](https://marketplace.visualstudio.com/items?itemName=kyjung2357.revision-request), enabled in an open, trusted local workspace.

The extension-generated adapter runs with VS Code's own runtime. That is separate from the Node prerequisite for this plugin's small launcher. Remote and virtual VS Code workspaces are unsupported. No model API key or hosted MCP server is needed.

## Install from this repository

The repository includes a local marketplace at `.agents/plugins/marketplace.json`, pointing to `./plugin`. In the desktop host's **Add marketplace** flow, select the repository root, then install **Revision Request** from that marketplace.

Installers may cache a copy of this folder. Use the installed plugin root when running the commands below. The root `plugin.json` and `mcp.json` follow the portable Agent Plugins format; `.codex-plugin/plugin.json` and `.mcp.json` provide compatibility metadata for Codex hosts.

Adding this repository as a local marketplace does not publish it to the public plugin directory.

## Connect the intended workspace

1. Open and trust the intended local workspace in VS Code with Revision Request enabled.
2. Run **Revision Request: Copy MCP Configuration**, select the intended workspace, and choose **Generic JSON**.
3. Save that copied JSON to a local file and import it:

   ```text
   node "<plugin-root>/scripts/configure.cjs" --from "<absolute-path-to-generated-json>"
   ```

   On Windows with **PowerShell 7 or newer**, you can import the copied JSON directly. In Windows PowerShell 5.1, save it as a UTF-8 file and use `--from` above so non-ASCII paths are preserved:

   ```powershell
   Get-Clipboard -Raw | node "<plugin-root>/scripts/configure.cjs" --stdin
   ```

4. Reconnect the plugin's `revision_request` MCP server and keep the VS Code window open. Call `rr_list_workspaces`, choose the exact root containing the requested file, and pass its returned `workspaceUri` to `rr_diagnose` and `rr_list_requests`. Call `rr_get_format` without arguments to load the current guide. An empty request list is a successful check.

The helper saves the validated generated configuration in `~/.revision-request/mcp.json`. It preserves the extension's command, arguments, and environment. The launcher starts that adapter over stdio without a shell. The adapter's repeatable `--workspace <URI>` arguments register up to 16 roots; it does not search for additional workspaces or guess extension paths. For multiple roots the launcher adds `--workspace-mode explicit`, making older adapters fail clearly rather than select only the last root.

To add another root, copy Generic JSON from that root's VS Code window and import it without removing existing roots:

```text
node "<plugin-root>/scripts/configure.cjs" --from "<absolute-path-to-generated-json>" --add
```

`--add` also works with `--stdin`. It requires compatible runtime, adapter, registry, instance, and environment settings and preserves existing entries. Reconnect after adding configuration. Use `--replace` only to intentionally replace the entire saved connection and its registered roots.

Switching between already registered roots needs no reconfiguration. Call `rr_list_workspaces` and use the exact returned `workspaceUri` on each read, create, discovery, status, preview, or authorized decision call; paths remain relative to that root. With multiple configured roots the selector is required, even if only one root is live. With one root it may be omitted. No call changes a shared current workspace, and an unavailable or ambiguous root never falls back to another window. Do not select the first root or a same-named file in another root.

The default saved configuration may be shared across chats; per-call selection keeps their targets independent. Tools cannot add roots automatically. To validate the saved configuration and referenced paths without executing it:

```text
node "<plugin-root>/scripts/configure.cjs" --check
```

A custom absolute config path can be supplied with `--config` to either script or through the launcher's `REVISION_REQUEST_MCP_CONFIG` environment variable. Configure and launch must use the same file.

The configuration helper does not install extensions or modify Codex settings. `--check` validates local configuration; `rr_get_format` checks only the adapter and works offline. Neither proves the VS Code bridge is connected.

## Diagnose and update

Run **Revision Request: Diagnose MCP Connection** in VS Code, or check the configured workspace from the plugin without needing MCP tools:

```text
node "<plugin-root>/scripts/launch-mcp.cjs" --diagnose
```

After connecting, call `rr_list_workspaces` to see all configured roots, including unavailable or ambiguous ones. `rr_diagnose` accepts `workspaceUri` to report one root's bridge, versions, supported features, and recovery steps; without arguments it reports all configured roots. A successful local bridge check does not prove that the agent has discovered `rr_*` tools; call `rr_list_requests` from that agent with the intended selector to verify access.

The release process synchronizes this plugin's version, format guide, schema, and capability metadata with the extension. Installers keep cached copies, so updating the extension does not itself replace an installed plugin. If diagnostics reports an older adapter or plugin, update the affected components through their normal hosts and reconnect once; do not edit caches manually. Keep the existing root registrations. Switching between them afterward only changes the per-call `workspaceUri`.

For repository development, run `npm run sync:plugin` to regenerate release files or `npm run check:plugin` to detect drift. Both VSIX builds and plugin packaging synchronize these files automatically. `docs/FORMAT.md`, `schemas/revision-request.schema.json`, `compatibility.json`, and the root `package.json` are the owning sources.

## Use it

> Use Revision Request to propose these changes and open the preview for my review.

The authoring skill reads the exact target and hash, creates a pending request, opens its preview, and reports the request for review. When a separately edited copy already exists, it can use `rr_create_request_from_files` to compare the two saved workspace files. Both workflows leave the source unchanged.

Entries follow the changed lines: even one unchanged line between edits requires separate entries. Consecutive changed lines may share one decision; a wholly inserted or deleted block can stay together. Shared subject matter or an enclosing LaTeX environment does not justify including unchanged lines. Reasons are optional.

After handing off the preview, use `rr_get_request_status` to check decisions without reopening the review or moving the user's viewport. Report the returned pending, accepted, and ignored counts and any stale or unavailable status. A missing `.rr` file is not evidence of acceptance.

Accept, Ignore, and Undo belong to the user by default. Agent decision tools require explicit authorization and the VS Code User setting `revisionRequest.mcp.allowAgentDecisions` already enabled. Plugin setup leaves that setting unchanged.

If the intended root is not registered, run the plugin's setup workflow, copy that window's generated Generic JSON, and import it with `--add`, then reconnect. If generated paths become obsolete, refresh the configuration within the requested setup scope. If two VS Code windows have the same root open, close the duplicate window; never route the call to another available root.

For direct `.rr` authoring without a live connection, the skill includes the same format guide and JSON schema shipped with the extension. Live previews and review-status checks still require VS Code.

## The user's review UI

Opening or reopening a preview moves to the first pending change; a request with none starts at the top. Ordinary Accept, Ignore, Undo, and refreshes keep the review position. Automatic opening uses `revisionRequest.previewMode`: `always` by default, `once` for the first activation of each opened document, or `manual`. **Open RR as JSON** keeps the current source-editing session open, and closing a preview does not cause an immediate reopen loop. See [Settings](https://github.com/kyjung2357/revision-request/blob/main/docs/SETTINGS.md) for legacy-setting compatibility and other options.

- **Quick Review** is a human keyboard workflow. Its button sits above **Accept all / Ignore all**, with another entry in the Requests sidebar. Left or Right switches Accept/Ignore, Tab confirms and advances, and Escape exits. It starts off; menus and code editing pause its review keys.
- **⋯** contains **Why** and supported language actions. Missing reasons disable Why. Commenting or adding LaTeX red/blue review markup changes the pending draft; **Accept** applies it. **Set up LaTeX review macros…** reuses working imports, or copies the bundled macro file if needed and proposes its import for review. See [Review actions](https://github.com/kyjung2357/revision-request/blob/main/docs/REVIEW_ACTIONS.md).
- **Create Revision Request** is available in the sidebar and Command Palette. Its **Select original → Git commit** option compares a committed file with a saved modified copy without checkout. The recipient must have the matching baseline at the request's path. Git selection is a VS Code UI feature; `rr_create_request_from_files` accepts saved workspace files, not a commit identifier.

These UI features do not grant agents permission to make review decisions or bypass the default MCP restriction.

See the [MCP guide](https://github.com/kyjung2357/revision-request/blob/main/docs/MCP.md) and [format reference](https://github.com/kyjung2357/revision-request/blob/main/docs/FORMAT.md) for tool arguments and JSON rules.

MIT licensed; see [LICENSE](LICENSE).
