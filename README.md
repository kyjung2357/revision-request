# Revision Request

**Revision Request** lets you review proposed changes in VS Code before applying them to your files.

Each `.rr` file contains suggestions for one existing file. Open it to compare the original and proposed text. **Accept** saves a change to the original. **Ignore** leaves the original unchanged.

<!-- demo:start -->
![Revision Request demo](media/intro.gif)
<!-- demo:end -->

## Installation

Search for **Revision Request** in VS Code’s Extensions view or install it from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=kyjung2357.revision-request).

## Review a revision request

1. Open the project folder in VS Code. Keep the original file and its `.rr` request in the same workspace.
2. Open the `.rr` file. The preview starts at the first pending change by default.
3. Compare the two versions. Click the proposed text to edit it, then choose **Accept** or **Ignore**.
4. When the review ends, keep the request if you want to use **Undo** later.

Click a [tag](docs/REVIEW_ACTIONS.md#follow-related-changes) to jump to the next match. Right-click **move-1**, for example, to review a removal and insertion together.

Try the [examples](examples/README.md). For Jupyter notebooks, you can [review cells and individual lines](docs/REVIEW_ACTIONS.md#notebook-review) without running code.

### Buttons

- **Accept all** defaults to pending changes. If you also have ignored changes, you can choose to include them. **Don't ask again** saves your choice in **Accept All Scope**. **Ignore all** only affects pending changes.
- **Undo** returns one decision to pending. **Pending all** undoes all decisions when each can be reversed safely.
- **Quick Review** lets you switch between Accept and Ignore with the Left and Right arrow keys. Press Tab to confirm and advance, or Escape to exit.
- **⋯ → Show change explanation** opens the reason for a change, when provided. See [other review actions](docs/REVIEW_ACTIONS.md#change-menu).
- **Toggle Comparison Layout** switches between unified and side-by-side views.
- **Open RR as JSON** shows the saved request. **Open Preview** returns to the comparison.

## Share a LaTeX review as a PDF

Choose **Generate PDF from RR** and send the `.tex.rr.pdf` to your reviewer. In the original workspace, replace the PDF with the returned copy and choose **Import review from PDF**. New PDFs include only pending proposals and their explanations in the review attachment. The built-in menu works without embedded JavaScript, which is off by default.

In VS Code Explorer, `*.rr.pdf` opens in **Revision Request PDF Review** by default. To change it, search Settings for `workbench.editorAssociations` and choose an editor for `*.rr.pdf`. Leave `*.pdf` unchanged to keep your usual PDF viewer for other files.

![Generate a PDF, review it on another computer, and import the saved decisions](media/pdf-review.gif)

You’ll need local LaTeX and `latexdiff`. See [PDF review](docs/PDF_REVIEW.md) for supported viewers and how to return a completed review.

## Create a request with an AI agent

> Review the introduction in `paper.tex`. Propose changes in a `.rr` file and leave the original untouched.

With the [Codex plugin](plugin/README.md) installed, open your trusted project folder in VS Code, run **Revision Request: Connect to Codex**, then reconnect the plugin’s MCP server.

Ask for an explanation to see it under **⋯**. You can also ask the agent to revise a pending suggestion. Your earlier decisions stay in place. By default, agents cannot Accept, Ignore, or Undo through MCP.

See the [MCP guide](docs/MCP.md) for other clients and multiple projects. Agents can also write a [request file](docs/FORMAT.md) directly.

## Create a request from your own edits

1. Save your files and click **Create Revision Request** in the sidebar.
2. Under **Select original**, choose a **Workspace file** or a **Git commit**.
3. Select the **Modified copy**, then click **Create Revision Request**.

Share the resulting `.rr` file with someone who has the same original at the same project-relative path. Both input files stay unchanged. See [creating and sharing requests](docs/REVIEW_ACTIONS.md#create-and-share-a-request) for Git and PDF options.

### Using the repository CLI

Run `npm ci` in a clone of this repository, then compare two saved files.

```sh
npm run request -- --workspace . --original paper/section.tex --proposed paper/section.proposed.tex --reason "Clarify the definition."
```

This creates `paper/section.tex.rr`. Run `npm run request -- --help` for more options.

## Other functions

- Click a scrollbar marker to jump to a change. Drag the divider to resize the columns.
- **Source** or **.tex** opens the original line to the right of the preview. **.pdf** highlights that line in the compiled PDF using SyncTeX. **.rr.pdf** jumps to the change in an existing review PDF. Expand **▼** for navigation on changes that fit on one or two visible lines.
- Copy the original or proposed text with the button at the upper right of each red or green block.
- You can [edit the original during review](docs/REVIEW_ACTIONS.md#edit-the-original-during-review). Save your work before accepting a change.

## Settings

Adjust the [preview, shortcuts, cleanup and agent permissions](docs/SETTINGS.md) in VS Code.

## Limits

Each request covers one existing UTF-8 text file up to 5 MiB. A request can contain up to 10,000 entries and occupy up to 20 MiB. See the [format reference](docs/FORMAT.md) and [JSON schema](schemas/revision-request.schema.json).

## Develop

```sh
npm ci
npm run check
npm run build
npm test
```

Press **F5** to launch an Extension Development Host. Test Accept on disposable files.

Run `npm run release:check` before release and `npm run package` to build and verify the VSIX and plugin ZIP. See [release checks](docs/MCP.md#release-checks).

## License

[MIT](LICENSE). The extension includes third-party licenses in `THIRD_PARTY_NOTICES.txt`.
