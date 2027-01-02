# Review actions

## Create and share a request

Open a trusted local project and save the files. Run **Revision Request: Create Revision Request** in the Command Palette or use **Create Revision Request** in the sidebar. Choose **Select original**, then select the saved **Modified copy**.

| Original | How the comparison works |
| --- | --- |
| **Workspace file** | Compares two saved files. The new request opens in the preview. The optional **Generate a review PDF** checkbox is available for supported LaTeX originals (`.tex`, `.ltx`, `.latex`). It starts unchecked. Cancelling the separate build confirmation or failing compilation keeps the new request. |
| **Git commit** | Reads a committed file without switching branches or changing the working tree. Select from up to 100 recent commits at the current path on the current branch. Renames are not followed. The saved working file is the initial modified copy. The creation message offers **Open RR as JSON** because your working file may already contain the proposed edits. PDF generation during creation is unavailable for this mode. |

Creation writes `original.ext.rr` beside the target and preserves both inputs. Send the request with its entries pending. The reviewer needs the matching original at the request’s workspace-relative path. A Git-based request needs the committed version. This workspace remembers the selected baseline and can block review against a different original.

The [repository CLI](../README.md#using-the-repository-cli) accepts `--output proposals/section.tex.rr` to place the request in another existing folder. Keep the complete original filename plus `.rr`. Saved-file comparison preserves the UTF-8 BOM and line endings. Git comparison tolerates checkout differences between CRLF and LF. A change to the final newline alone cannot be represented.

## Comparison and navigation

The preview defaults to unified view, with removed text followed by proposed text. Use **Toggle Comparison Layout** in the preview title bar for side-by-side columns. Long lines wrap before the action buttons; side-by-side rows stay aligned. Set the initial layout in [Settings](SETTINGS.md).

Opening a request or using **Open Preview** moves to its first pending change, starting with the removed rows in unified view. A request with none pending starts at the top. Ordinary Accept, Ignore, Undo, and refreshes preserve your place. Reopening preserves an unsaved draft but does not leave a hidden editor or old decision button focused.

Press **Ctrl+F** (**Cmd+F** on macOS) or select **Find in Review** in the preview title bar to search the original and proposed text in either layout. Turn on **.rr** beside **ab** to search only the visible change blocks, including both versions and any unsaved draft. Turn it off to include the surrounding text again. **Match Case** and **Match Whole Word** work in either scope. In the search box, press **Enter** or **F3** for the next match and **Shift+Enter** or **Shift+F3** for the previous match. Press **Esc** to close the search.

Press **Ctrl+H** or expand the arrow beside the search box to replace text. **Tab** moves to the replacement field. **Replace** (**Enter**) changes the selected match. **Replace All** (**Ctrl+Enter**) saves all matches together. The count includes only text stored in the `after` field of pending `.rr` proposals. Original text, accepted and ignored entries, and conflicts stay untouched. Finish editing any open draft first. A replacement that restores the original removes the redundant proposal.

The 15px scrollbar marks pending removals in red and additions in green. Accepted blocks fill the scrollbar width in green and ignored blocks fill it in red. Nearby decisions stack vertically so each marker still takes you to its own change. Undo restores the pending markers. Click a marker to jump to its block, or drag the thumb to scroll. In side-by-side view, drag the divider immediately left of the scrollbar to resize the columns; double-click it to restore equal widths. Both code areas keep the same wrapping width.

Pending changes that fit on one or two visible lines show **Accept**, **Ignore**, and **▼** in the left margin. Select **▼** to reveal the source, PDF, and **⋯** buttons. Longer changes show **⋯** beside **Ignore** and keep navigation visible on the second row.

For LaTeX changes, **.rr.pdf** opens the corresponding change in the review PDF to the right. If **⋯** occupies that slot, choose **⋯ → Go to .rr.pdf**. The shortcut is disabled until a review PDF exists. A PDF generated after a decision may no longer contain that change.

The copy button at the upper right of a red block copies all its original lines. The one on a green block copies the proposal, including any unsaved edits. Both preserve indentation and blank lines and omit the line numbers and diff markers.

Use **.tex** or **.pdf** to open the original beside the preview. Both buttons stay in the same row after **Accept** or **Ignore**, including in a retained, completed review. They jump to the first line of the accepted text or the original text you kept. For a pending or ignored insertion or an accepted deletion, they use the next surviving line, or the last source line at the end of the file. The preview keeps its focus and both buttons reuse the group on its right. **.tex** centers the original line. **.pdf** opens the compiled document in a read-only viewer and briefly highlights that line using SyncTeX. It leaves the TeX editor closed and never starts a build. Other file types show **Source** and disable **.pdf**.

PDF navigation needs a trusted workspace and a compiled PDF inside it. It uses the document root and the LaTeX Workshop output directory, job name, and auxiliary directory settings. For line jumps, compile the original with `-synctex=1` and make `synctex` available on PATH. If the source is newer than SyncTeX, the viewer checks for a unique text match on the indicated page. If that check fails, it marks the position as approximate until you recompile. If the position is unavailable, the PDF opens with a notice.

Earlier accepted changes and tracked manual insertions and deletions are included when locating the current line. Both buttons work in either layout and while editing a proposal; they do not apply or discard the draft. Unsaved source edits must be saved or undone first; navigation is unavailable for a conflicting or unverifiable entry.

## Follow related changes

A tag on the left of a change links entries with the same name in this preview. A new change with at most one line on each side can have one optional tag. For example, **move-1** can link a removed theorem to its new location. Hover over a tag or focus it with the keyboard to see its position. **1/2** means the first of two changes with that exact tag, regardless of the Group selection. Click the tag to visit the next match or hold **Shift** and click to go back. Navigation wraps at both ends.

In a text review, right-click the tag and choose **Select all with this tag**. The [Group dialog](#review-related-changes-together) opens with matching pending changes selected. Check the selection before deciding. **move-1** and **move-2** stay separate. You can still review entries individually.

All tags, including **move-1**, stay visible on the left after **Accept** or **Ignore** and when you reopen a retained request. Click a tag to navigate between pending and reviewed changes. Group selection includes only pending changes. **Undo** restores the change and its numbered tags to the active list. **Clean** removes the resolved entries and their undo history. Tags stay in the `.rr` file, outside the original and the exported review PDF.

## Review related changes together

In a text review, choose **Group…** beside the status counts. Select two or more pending changes, such as a moved list item and all its references. Search by line, text, tag or explanation. Check one or more tags below the search box to show results matching any checked tag. **Untagged** finds changes without tags. Clear all checkboxes in the filter to show all search results. Selections survive filtering. Choose **Preview group** to compare every selected change in source order. Expand **Full text after acceptance** to see the resulting document with earlier decisions and saved edits preserved.

**Accept group** applies the selection together. **Ignore group** keeps the source unchanged. Both leave unrelated decisions alone. If the review changes, reopen the chooser and check the new selection. Resolve any conflicts before including those entries.

**Undo group** returns only the last group to pending while the source and request remain at that revision in the current extension session. Keep the `.rr` when prompted at completion if you want to undo the group. Automatic deletion also removes this option. Individual review controls remain available.

## Notebook review

For `.ipynb.rr` requests, both layouts keep the notebook cell view: Markdown and math are rendered alongside code, saved text output, and saved graphs. Python `.py` files continue to use the regular text review.

Each independently reviewable changed source line has **Accept**, **Ignore**, and **Undo** controls. A line decision applies or undoes only that source change and preserves the other decisions in that cell. Accepting, ignoring, or undoing a source change may safely split an eligible multiline entry; opening the preview never does. The cell header's **Accept all in this cell** and **Ignore all in this cell** decide only its remaining pending changes; they do not replace earlier accepted or ignored decisions.

Whole-cell additions and deletions remain atomic. Inseparable JSON changes can link multiple cells into one decision. A multiline JSON chunk that cannot be split safely, or several decoded source lines stored in one JSON string on a single physical line, can remain a block with one decision. The [notebook authoring rules](FORMAT.md#structure) explain how separate source JSON lines support individual decisions without changing the request schema.

The preview does not run cells. It shows outputs saved in the notebook and labels unchanged saved output when the proposed code differs from the original.

## Edit the original during review

Once the extension has verified a local review, you can edit the original directly and save it. Changes outside pending blocks are adopted automatically: gray context updates, remaining proposals follow shifted lines, and later Accept operations preserve your manual edits. The request's original line numbers and proposal text stay in the JSON; current positions and the last verified source are stored in VS Code's local review state and checked again when reopening.

VS Code keeps the active review in workspace state. When local workspace storage is available, the extension compresses older snapshots of the same request there and verifies them when reopened. The first review after upgrading may take longer while it moves those snapshots. Deleting the request through Revision Request also clears its saved history.

| Manual source edit | Review behavior |
| --- | --- |
| Unrelated gray text, or lines added/deleted before a proposal | Adopt the saved edit and update current positions. |
| An accepted or ignored area | Keep the manual text and its decision badge; disable Undo for that entry. |
| A pending original block, its insertion anchor, or an ambiguous location | Mark that entry as conflicting. Accept, proposal editing, Keep original as comments, and source/PDF navigation are unavailable for it. Other entries remain reviewable. |

Click **Refresh original** next to the filename to refresh all pending changes from the saved file in one step. The preview updates the original text in the `.rr` and leaves the source file, proposed text and existing decisions intact. A proposal that already matches the saved text drops out of the request. Insertions have no original text to refresh. If the boundaries are unclear or the updated block would violate the tag limit, it stays marked as a conflict. The preview reports how many blocks it skipped. Later Undo restores the refreshed original.

A manual change to the final newline can make the separator for a pending append ambiguous. The extension marks that append as conflicting. If you remove the separator needed to restore a deleted last line, Undo for that deletion can become unavailable. Other independent changes remain reviewable.

The complete original block of a pending entry is protected, including common characters without stronger highlights. Manually typing the proposed result does not mark the entry Accepted. Ignore can discard a conflicting proposal without changing your current source. Accept all is unavailable while any pending conflict remains; Ignore all still discards all pending proposals. Quick Review stops at a conflict instead of silently skipping or deciding it. Conflicts remain pending and do not trigger completion cleanup.

Unsaved original edits pause application until saved or undone. Opening the request can still record the verified saved original, so saving an unrelated edit afterward does not require a new request. If the source changes during a refresh, the extension retries against the latest saved contents; repeated changes pause the operation instead of using stale text. Source changes also invalidate older review actions, and the extension checks the latest source again immediately before writing. A prior local review record is required for automatic tracking. A newly received request still uses exact line and fragment validation, and a mismatch is not automatically relocated.

## Edit a pending proposal

Click proposed code to edit it in place, in either layout. Multiline blocks remain one decision. **Alt+click** adds cursors within that block for simultaneous typing, deletion, and pasting. Changes stay highlighted while editing. As you type, both the original and proposed highlights update against the current draft using the same language-specific rules as the preview.

| Control | Result |
| --- | --- |
| **Click another pending proposal** | Save any edits to the current proposal and continue typing in the clicked proposal. |
| **Finish editing**, or click a line number, row margin, or unchanged text | Return to review. If you edited the proposal, the preview saves it to the `.rr` file. Choose **Accept** to apply it to the original. |
| **Accept** | Apply and save the current edited proposal to the original, with no separate Save step. |
| **Ctrl+Enter** / **Cmd+Enter** | Accept from the editor. Change or disable this with `revisionRequest.acceptShortcut` in [Settings](SETTINGS.md). |
| **Ignore** | Discard the draft and ignore that proposal without changing the original. |
| **Escape** | Return multiple cursors to one; with one cursor, discard the draft. |
| Editor undo shortcut | Undo typing or a menu transformation within the draft. |

## Start new review

On a completed or empty text request, select **Start new review** and confirm. Revision Request saves an exact copy of the previous `.rr` beside it with a timestamp and the suffix `.rr-history`. The copy records the proposals and decisions for reference. The active `.rr` starts empty from the current saved source, including manual edits. Earlier decisions no longer have Undo in this new review. Cancel to keep working with the old review. Save unsaved edits before trying again.

## Clean and reset

**Clean**, next to **Quick Review**, permanently removes accepted and ignored entries from the saved `.rr` in one click. It keeps the current source, including accepted edits, and updates pending line numbers to match it. If all entries were reviewed, the request file stays with an empty list. **Undo** and **Pending all** cannot restore removed entries. Regenerate any review PDF for the cleaned request.

**Pending all**, immediately left of **Accept all**, returns every accepted or ignored entry to pending in one operation. It undoes accepted source changes while preserving unrelated manual edits; ignored entries only change status. If any reviewed entry cannot safely be undone, nothing is reset. The button is disabled when everything is already pending. It also works in a retained, closed request and does not ask to delete it.

Accepted or ignored entries must first be returned to pending with **Undo** before editing. Accepting text restored to the original removes that proposal entry without changing the original.

By default, **Accept** or **Ignore** that finishes the last pending change asks **Delete this .rr file?**. This also applies to edited proposals, Quick Review, and **Accept all / Ignore all**. Opening a completed or empty request, Undo, and failed decisions do not trigger this question. See [completion settings](SETTINGS.md) to remember a choice or skip the question.

If the request has a companion `.rr.pdf`, check **Also delete** and choose **Yes** to send both files to the Recycle Bin or Trash. The box starts unchecked each time. **Remember my choice** applies only to the `.rr` file. Automatic cleanup keeps the PDF. The original source and its compiled PDF stay in place.

## Read a change explanation

Open **⋯ → Show change explanation** to read the entry’s `reason` in a **Why** popover. An indicator on **⋯** marks a nonblank explanation. For a pending entry without one, the explanation action is disabled. Accepted and ignored entries with an explanation keep a read-only **⋯** menu while the request remains available. Notebook reviews show explanations for the corresponding cell groups.

An agent can [add or revise a pending explanation](MCP.md#change-only-the-explanation) without touching the proposed text. The `editedInReview` marker tracks a local draft edit and survives an explanation-only update. It conveys neither approval nor authorship. **Keep original as comments** is a separate action that edits the draft itself.

## Change menu

Open **⋯** on a pending change to use **Accept all up to here**, **Show change explanation**, or **Keep original as comments**. For one or two visible lines, first expand **▼**.

**Accept all up to here** accepts every pending change above and including this block, following the displayed source order. Earlier accepted or ignored decisions and later pending changes stay as they are. While editing this block, the action includes its current draft. All selected changes are applied together; a conflicting pending change in this range blocks the whole action. A conflict below this block does not block it. Completing the review uses the same request-deletion question as Accept all.

**Show change explanation** shows the explanation without moving the comparison rows; the popover heading remains **Why**. Missing or blank explanations disable this item.

**Keep original as comments** preserves the original complete lines as comments before the active proposed text. For a change within a line, it keeps the whole original line, including unchanged text around the changed fragment. It uses the current draft for the proposed text, so edits you have already made remain active. For a deletion, it keeps only the commented original lines. A pure insertion has no original lines to preserve, so this action is disabled.

For example, replacing `old` with `new` in a LaTeX sentence produces:

```tex
% The value is old.
The value is new.
```

The action edits the pending draft in either layout. Click another pending proposal to continue editing there, or click a row margin to return to review. Both save the edited proposal. **Accept** applies it to the original. You can edit the result, discard unsaved changes with Escape, or undo the transformation with the editor undo shortcut.

| File type | Comment syntax |
| --- | --- |
| LaTeX | `%` line comments |
| Python | `#` line comments |
| JavaScript/TypeScript, C/C++, C#, Java, Go, Rust, Swift, Kotlin, JSONC | `//` line comments |
| Markdown | HTML comments in safe plain-text contexts |
| Strict JSON and unsupported file types | Unavailable |

Unsupported or unsafe contexts disable the action and provide an explanation. Strings, incomplete syntax, and Markdown contexts that cannot safely contain HTML comments can prevent it. The action does not check whether the resulting program still runs correctly.

## Quick Review

In unified view, **Quick Review** sits left of **Pending all / Accept all / Ignore all** in the same action row. In side-by-side view, status indicators sit below the **ORIGINAL** filename on the left; on the same baseline in the right column, **Quick Review** sits at the left and **Pending all / Accept all / Ignore all** at the right. You can also use the lightning button beside **Requests** in the sidebar. If there is no selected request preview, the sidebar lets you choose one. There is no additional Quick Review button in the editor title bar.

Quick Review starts off when a preview is created or reloaded. While off, the button has yellow text and a filled lightning shape on a dark yellow background, without a border; switching it on reverses the foreground and background colors.

| Key | Action |
| --- | --- |
| **Left** or **Right arrow** | Toggle between Accept and Ignore; both arrows cycle between those two choices. The **⋯** menu is excluded. |
| **Tab** | Execute the selected decision. After it succeeds, select Accept on the next pending change and center that block in the viewport. For a block taller than the viewport, center its proposed action row. Scrolling stops at the file boundaries. |
| **Ctrl+Z** (**Cmd+Z** on macOS) | Return the last individual Accept or Ignore in this Quick Review session to pending and focus its Accept button. Press again to undo earlier decisions in reverse order. Inside a proposal editor, this shortcut undoes typing. |
| **Escape** | Turn Quick Review off. |

Enabling the mode selects Accept for the first visible or nearest pending block. Opening a request through the sidebar starts at the first pending change. Toggling the current preview does not reset it to the beginning.

Clicking in the preview, activating a control with Enter or Space, editing a proposal, or switching the comparison layout exits Quick Review. The selected action still runs. On a conflicting item, use an arrow to select Ignore and Tab to apply it. A decision must finish before another can run. A failed decision keeps the same selection. After the last decision, you can still undo it while the request is open, including at the deletion prompt. Exiting Quick Review or reloading the preview clears this shortcut’s history.

## Portable PDF review

For LaTeX requests, **Generate PDF from RR** creates or rebuilds the separate `.rr.pdf`. **Open PDF review** opens the built-in viewer with automatic saving. In the viewer, use **⋯ → Go to .rr** to open the matching change in the preview to the right of the PDF. **Import review from PDF** waits for pending saves, then applies saved decisions to the original and `.rr`; undecided entries remain pending. Opening the request or replacing the PDF never imports decisions automatically. See [PDF review](PDF_REVIEW.md) for returning the document, viewer support, and generation requirements.
