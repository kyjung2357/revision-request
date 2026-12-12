# Revision Request

**Revision Request** is a VS Code extension that lets you review proposed changes and decide which ones to apply to your files.

Each `.rr` file contains a revision request for one existing UTF-8 text file (for example, `.py`, `.ts`, `.md`, `.json`, and `.tex`). Opening it does not modify the original.

**Accept** applies the change, **Ignore** leaves the original unchanged.

<!-- demo:start -->
![Revision Request demo](media/intro.gif)
<!-- demo:end -->

## Installation

- Search for `revision request` in the Extensions view in VS Code.
- Download via [marketplace](https://marketplace.visualstudio.com/items?itemName=kyjung2357.revision-request).

## Review a revision request

1. Open the project folder containing the original file in VS Code, and place the `.rr` request inside that workspace.
2. Open the `.rr` file. By default, its preview opens automatically at the first pending change. Use **Open RR as JSON** to inspect the source, or **Open Preview** to return to the review. [Preview Mode](docs/SETTINGS.md) offers **Always** (default), **Once**, and **Manual**.
3. Compare the removed and proposed text in the default unified view, or switch to side-by-side columns. Use **Accept** or **Ignore** for each change; ordinary decisions keep your scroll position.
4. When finished, keep the `.rr` file to retain available Undo controls, or delete it. By default, **Accept** or **Ignore** asks whether to delete the request when it completes the review, including individual decisions, edited proposals, Quick Review, and **Accept all / Ignore all**.

Try the [example requests](examples/README.md) for replacements, added and deleted lines, an empty starting file, and clearing all content.

For a `.ipynb.rr` request, the preview shows notebook cells in either comparison layout, with rendered Markdown and math, code, saved text output, and saved graphs. Independently reviewable changed source lines have **Accept**, **Ignore**, and **Undo** controls. **Accept all in this cell** and **Ignore all in this cell** decide only the remaining pending changes, preserving earlier decisions. Structural cell additions/deletions and inseparable JSON changes remain atomic. The preview uses saved output and labels unchanged output from edited code; it does not run cells. See [notebook review](docs/REVIEW_ACTIONS.md#notebook-review).

Accepting changes requires workspace trust and a saved original. During a tracked review, saved edits outside pending blocks are preserved automatically, including line additions and deletions. Edits inside a pending block mark that item as conflicting; other items remain reviewable. Editing an already accepted or ignored area preserves its decision but disables its Undo. See [editing the original during review](docs/REVIEW_ACTIONS.md#edit-the-original-during-review).

### Buttons

- **Accept**: Apply and save the selected change to the original file.
- **Ignore**: Record the decision without changing the original.
- **Quick Review**: Use the button in the preview action row, or the sidebar lightning icon. Either Left or Right arrow switches between Accept and Ignore; Tab applies the choice and moves to the next pending change. Clicking elsewhere in the preview or pressing Escape exits the mode. See [keyboard review](docs/REVIEW_ACTIONS.md#quick-review).
- **Accept all / Ignore all**: Decide all remaining pending changes in the request. Accept all is unavailable while a pending conflict remains; Ignore all keeps your current source and discards the proposals.
- **Undo**: Return an accepted or ignored change to pending. Undoing Accept restores that change's original text while preserving other accepted changes. Undo remains available while the `.rr` exists and that entry has not been changed by a later manual source edit.
- **Click proposed text to edit it.** Click another pending proposal to continue typing there, or click a line number or row margin to return to review. Edits are saved to the `.rr` file. Choose **Accept** to apply a proposal to the original.
- **Change menu (⋯)**: **Accept all up to here** accepts every pending change above and including the selected block. The menu also offers **Show change explanation** and **Keep original as comments**. The latter preserves the original complete lines as comments before the active proposed text. Unsupported contexts and pure insertions disable it. It edits the pending draft only; **Accept** saves it to the original. Escape discards the draft, and the editor undo shortcut reverses the transformation. See [language actions](docs/REVIEW_ACTIONS.md).
- **File link**: Click the filename beneath **FILE** (unified) or **ORIGINAL** (side-by-side) to open the editable target file.
- **Toggle Comparison Layout**: Use the preview title-bar button to switch between side-by-side columns and a unified view with removed text followed by added text. Unified is the default; choose another default in Settings. The preview remembers your choice.
- **Native diff**: Use this Explorer context-menu command on a `.rr` file to open VS Code's built-in comparison.
- **Open RR as JSON**: Use the preview title-bar button or Explorer context menu to edit the stored request. This keeps the current JSON viewing session open in every preview mode.

## Share a LaTeX review as a PDF

Use **Generate PDF from RR** to create or rebuild `file.tex.rr.pdf`. **Open PDF review** opens the built-in viewer, which saves Accept/Ignore choices automatically. **Import review from PDF** waits for those saves and immediately applies the saved choices to the original and `.rr`; undecided entries remain pending. Opening the request or replacing its PDF does not import anything automatically.

Generation requires local LaTeX and latexdiff, and asks you to trust the proposed LaTeX before compiling. PDF form and menu support varies by viewer; Overleaf displays the comparison but does not support decisions in its internal viewer. See [PDF review](docs/PDF_REVIEW.md) for the workflow and compatibility limits.

## Create a request with an AI agent

Ask your AI agent to create a `.rr` request without modifying the original. Group consecutive changed lines when they form one reviewable change; an unchanged line between edits always separates them. Isolated single-line changes are valid. The [request format](docs/FORMAT.md) explains the JSON structure and replacements, insertions, and deletions.

MCP lets the agent read the original, create requests, open previews, and check your review decisions through the extension. Open and trust your local workspace in VS Code with Revision Request enabled, then ask your agent:

> Read the [Revision Request MCP guide](https://github.com/kyjung2357/revision-request/blob/main/docs/MCP.md) and help me connect this AI client to Revision Request. Use the configuration generated by the VS Code extension, and verify access to my workspace after connecting.

The agent may need you to run **Revision Request: Copy MCP Configuration** or reconnect your AI client. **Agent Accept, Ignore, and Undo through MCP are disabled by default.** See the [MCP guide](docs/MCP.md) for setup and tool details. MCP is optional when an agent writes a `.rr` file directly.

For the desktop plugin with bundled skills and an MCP launcher, see [plugin setup](plugin/README.md). Register multiple roots once, then select the exact root on each call; see [workspace selection](docs/MCP.md#choose-a-workspace-for-each-call). If tools are missing or instructions seem outdated, run **Revision Request: Diagnose MCP Connection**; see [connection diagnostics](docs/MCP.md#diagnose-a-connection).

## Create a request from your own edits

Use this workflow when you have made your own edits and want someone else to review them.

1. Open and trust the workspace containing the target file in VS Code. Save your files.
2. Click **Create Revision Request** in the sidebar's **Create** section, or run **Revision Request: Create Revision Request** from the Command Palette. The **Requests** section below lists existing requests.
3. Click **Select original**. Choose **Workspace file** for a saved original, or **Git commit** to select a file and one of its latest 100 commits at its current path on the current branch. Renamed paths are not followed. The commit picker shows the message, date, and short hash.
4. Select the saved **Modified copy**. Git mode initially uses the current saved target file; you can choose a different copy.
5. Optionally check **Generate a review PDF** for a saved LaTeX workspace original (`.tex`, `.ltx`, or `.latex`), then click **Create Revision Request** to save `original.ext.rr` beside the target. Neither input is changed, and an existing request is never overwritten. Send the generated request, with its changes still pending, to the reviewer.

The PDF option is unchecked by default and disabled until a supported workspace original is selected. Git originals are not supported for this option. When checked, the normal **Build PDF** confirmation follows request creation; cancelling or failing the PDF build keeps the new `.rr`.

A request made from two saved files opens in the review preview. A Git-based request shows a creation message with **Open RR as JSON** instead: the current file may already contain the proposed changes. This workspace remembers the selected baseline and blocks reviewing it against a different starting file.

The reviewer needs Revision Request and a copy of the original with the same contents at the request's workspace-relative `path`. For a Git-based request, that means the selected commit's file contents. If they already have that original, you only need to send the `.rr` file. Git selection reads committed content without switching commits, staging, or changing working files. An agent can also compare two saved workspace files through [`rr_create_request_from_files`](docs/MCP.md#create-a-request-from-two-saved-files).

### Using the repository CLI

From a clone of this repository, run `npm ci` once, then:

```sh
npm run request -- --workspace . --original paper/section.tex --proposed paper/section.proposed.tex --reason "Clarify the definition."
```

This creates `paper/section.tex.rr` without changing either input. Optional `--output proposals/section.tex.rr` selects another existing folder inside the workspace; keep the filename `section.tex.rr`. Existing requests are never overwritten. Run `npm run request -- --help` for all options.

Saved-file and CLI comparisons preserve line endings and the UTF-8 BOM. Git comparisons ignore CRLF/LF differences introduced by checkout; the resulting request preserves the reviewer's file line endings. Changes that entries cannot represent, such as a final-newline-only change, are rejected.

## Other functions

- **Navigate changes**: Opening or reopening a preview moves to its first pending change, or the top when none remain. The 15px scrollbar marks pending changes in red and green. Accepted changes keep a green marker and ignored changes keep a red one. Click a marker to jump to its change or drag the thumb to scroll. It sits between side-by-side columns or at the right edge in unified view. Accept, Ignore, Undo, and ordinary refreshes preserve your place; Quick Review advances after each decision.

- **TeX / PDF**: On a pending change's red row, **TeX** opens the current original at that line; **PDF** locates it in the compiled PDF using LaTeX Workshop SyncTeX. Earlier accepted changes and tracked manual line additions and deletions are accounted for. Other file types show **Source**, with PDF navigation disabled.

- **Resize columns**: Drag the narrow line immediately left of the center scrollbar; the preview remembers its position. Both code areas keep the same wrapping width. Double-click to restore equal widths. With the divider focused, use Left/Right arrows, Shift for larger steps, or Home/End for the width limits.

- **Edit proposal**: Click pending code to edit it in place; Alt+click adds cursors within the block. Original and proposed highlights update as you type, using the same language-specific rules as the preview. **Accept** applies the edited text, and **Ignore** discards the draft and ignores the proposal. Ctrl+Enter (also Cmd+Enter on macOS) accepts; configure it with `revisionRequest.acceptShortcut`. Escape cancels the draft. See [editing and shortcuts](docs/REVIEW_ACTIONS.md).

## Settings

See [Settings](docs/SETTINGS.md) for preview behavior, appearance, completed-request cleanup, and MCP permissions, with their defaults.

## Limits

Requests are limited to 20 MiB, source text and each fragment to 5 MiB of UTF-8 text, and each reason to 50,000 UTF-8 bytes. Up to 10,000 entries are allowed, subject to bounded comparison time. NUL characters, invalid Unicode, binary files, non-UTF-8 files, absolute paths, traversal, and unsafe filenames are rejected.

See the [JSON schema](schemas/revision-request.schema.json) and [MCP connection guide](docs/MCP.md).

## Develop

```sh
npm ci
npm run check
npm run build
npm test
```

Press **F5** to launch an Extension Development Host. Test Accept against disposable files.

Additional checks: `npm run test:extension`, `npm run test:mcp`, and `npm run test:ui` (Edge or Chrome required).

Run `npm run package` to create a VSIX and a matching plugin ZIP; their paths are printed. Install the VSIX with **Extensions → Install from VSIX...**.

Run `npm run test:plugin` for the plugin connection checks and `npm run package:plugin` to create its ZIP package. The repo marketplace in `.agents/plugins/marketplace.json` also supports local installation directly from `plugin/`.

Tested on **Windows with VS Code 1.146.0**. macOS, Linux, and VS Code 1.96 remain untested.

## License

Revision Request is released under the [MIT License](LICENSE), which permits commercial reuse with its required notices. Bundled third-party components retain their respective licenses. Their copyright and license notices are included in `THIRD_PARTY_NOTICES.txt` with the extension. Keep those notices when redistributing the extension.
