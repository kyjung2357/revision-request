# Revision Request format

## File extension

Each `.rr` file describes revisions to one existing UTF-8 text file. Name it by appending `.rr` to the complete original filename, including its extension: `main.py.rr`, `manuscript.tex.rr`, or `notes.md.rr`.

Keep one `.rr` per original file in a workspace. Before proposing changes, check the original's `existingRequestPaths` from `rr_read_target`. When writing directly, check the intended output and the `path` field of existing workspace requests, including requests in other folders or with different filenames. A completed request still counts while its file exists.

Report the existing request path. When the user already chose to revise that request, continue without asking again. Otherwise ask whether to keep or revise it and wait for the answer. If several already exist, list their paths and ask which one to keep. Creating a numbered copy, moving the request aside, overwriting it, or deleting it on your own bypasses this rule.

## Explain a change

Use the optional `reason` on each entry for the explanation shown in **⋯ → Show change explanation**. Write a short, specific reason in the user’s language when the change would otherwise be hard to judge. An assumption, a corrected edge case, or a consequence often helps. **When the user asks for explanations, provide one for each change in scope.** Omit it or use `""` for an obvious edit that needs no explanation.

Keep review explanations out of source comments, including LaTeX `%` comments. Only the proposed file contents belong in `after`. For example, the reason below explains a mathematical error without adding any prose to the Python file.

```json
{
  "line": 2,
  "before": "x + x",
  "after": "x * x",
  "reason": "Doubling x gives 6 when x is 3. The square must be 9.",
  "status": "pending"
}
```

## Structure

```json
{
  "path": "src/main.py",
  "time": "2026-11-10T19:00:00-05:00",
  "request": [
    {
      "line": 2,
      "before": "x",
      "after": "y",
      "reason": "Use the selected variable.",
      "status": "pending"
    },
    {
      "line": 3,
      "before": "x + x",
      "after": "x * x",
      "reason": "Calculate the square by multiplication.",
      "status": "pending"
    }
  ]
}
```

- `path`: a relative path using `/`, based on the VS Code workspace folder containing the request. The same base applies even when the request is in a subfolder. The target file must already exist inside that workspace; files inside `.git` are not allowed.
- `time`: creation time in ISO 8601 with a timezone. Request creation tools add it automatically. For a hand-written request without `time`, the extension fills it from the request file's creation time when reviewed. Existing timestamps are preserved.
- `request`: an array of atomic revision entries, each reviewed with Accept or Ignore. Use the smallest independently reviewable change; consecutive lines alone are not a reason to merge entries. The saved format allows an empty array. MCP creation requires a nonempty proposal. MCP amendments require a live request and at least one pending change after the update.
- `line`: required, **1-based first line in the original file when the request was created**. Accepting other entries does not change this number.
- `before`: exact text to replace, or `null` to insert. It begins in the specified original line and may span consecutive lines separated by LF (`\n` in JSON). It must match uniquely, including spaces and tabs. The first and last lines may be fragments; intervening lines must be complete. Unmatched text before and after the block is preserved.
- `after`: replacement text or an LF-separated block, preserving unchanged text within the affected lines of `before`, or `null` to delete the complete original block.
- `reason` is optional plain text up to 50,000 UTF-8 bytes. An absent, empty or whitespace-only reason leaves the explanation action disabled on a pending entry. The popover heading is **Why**.
- `tags` is optional. Use at most one tag for a single-line insertion, deletion or replacement. If either `before` or `after` contains LF, up to 16 distinct tags are allowed. Visual wrapping does not affect this limit. A type uses 1–32 lowercase English letters, Hangul syllables, digits or hyphens. Start each hyphen-separated part with a letter or Hangul syllable. Examples include `move`, `add`, `delete` and `proof-fix`.
- A positive suffix of up to nine digits without a leading zero makes a temporary tag. Use the same `"tags": ["move-1"]` on the deletion and insertion for one move, and `move-2` for a different move. Choose a fresh number for an unrelated group. Plain tags persist. Numbered tags leave the active list on Accept or Ignore and return on Undo. The extension manages `undoTags` for that purpose. Never supply `undoTags` through MCP.
- `status`: required; exactly `pending`, `ignored`, or `accepted`. Creation tools always write `pending`.

On hosts with `review-tags`, use `rr_list_tag_types` to see the types available in this folder. Agents can assign or clear registered tags and numbered variants without a tag permission prompt. Only `rr_update_tag_types` changes the folder's list and requires reviewer approval. A tag-only amendment uses `tags: [{entryIndex, tags: ["move-1"]}]` in `rr_update_request`. Supply an empty array to clear the selected entry's tags. Omitting the field on a replacement keeps the existing assignments. If an edit reduces a multi-tag block to one line, supply the single tag to keep or an empty array. Older reviews retain their saved tags through decisions and Undo.

When submitting entries through MCP, leave out `time` and `status`. The server supplies both. The zero-based `entryIndex` returned by `rr_get_request` only identifies an entry within that revision. Keep it out of the saved file. For explanation-only changes to pending entries use `rr_update_request` with `reasons: [{entryIndex, reason}]`. Omit `reason` on a text replacement to keep the current explanation, or supply `""` to clear it. Read the new request ID and revision after an update.

LF (`\n`) separates logical lines inside `before` and `after`; CR (`\r`) is rejected, including CRLF. Use LF in the request even when the saved file uses CRLF. The extension preserves saved line endings and the BOM separately. A non-null `before` with N LF separators consumes N + 1 consecutive original lines.

Replacement/deletion blocks cannot consume any of the same original lines, even when their text fragments differ. Combine related edits on those lines. An insertion strictly inside another block is invalid; insertion at its start or immediately after it is allowed. Multiple insertions at one anchor retain array order.

When authoring a request, build entries from the line-level diff. **An unchanged line is a hard boundary:** split whenever even one unchanged line lies between edits, including an unchanged blank line, comment, label, or environment delimiter. A shared purpose, rename, time interval, explanation, or enclosing environment is never an exception.

Consecutive changed lines can share one entry when they form one independently reviewable change. Isolated edits should use single-line entries. Keep matching context within the changed lines; do not add unchanged whole lines at the start, end, or between edits. The preview supplies surrounding context.

| Changed lines in the original | Entries |
| --- | --- |
| 10-11 changed, 12 unchanged, 13 changed | One for 10-11 and one for 13 |
| 10 and 21 changed; 11-20 unchanged, with the same rename on both changed lines | Separate entries for 10 and 21 |
| A completely new equation, including its new delimiters and blank lines | One multiline insertion |

Keep prose, display math, and neighboring LaTeX environments separate. In an existing environment, change only the affected lines; do not include unchanged `\begin`, `\end`, `\label`, or body lines to keep the environment together. A proposition and its proof are not one entry merely because they are related.

A completely inserted or deleted block may stay together because every included line is added or removed. Keep the delimiters and required nested environments of such a block together. This does not authorize combining separated edits inside an existing environment.

These are authoring rules for reviewable grouping. The reader preserves the entry boundaries supplied in a request, except for the safe notebook source-line split on an explicit review action described below. Language-aware highlighting alone does not change the exact matching rules or split an entry.

For example, one decision can replace two adjacent changed lines without a reason:

```json
{"line": 8, "before": "total = price\nreturn total", "after": "total = price * quantity\nreturn round(total, 2)", "status": "pending"}
```

Generated files use the property order shown above; JSON property order has no effect.

Accept, Ignore, and Undo save each entry's `status` in the `.rr` JSON. New entries start as `pending`. **Changing `status` by hand does not apply or undo changes to the original file.** Agents must not mark entries accepted or ignored to claim human review.

For `.ipynb` targets, both snapshots must be valid Jupyter notebooks (nbformat 4). The `.rr` schema is unchanged: `line` refers to a physical line in the original notebook JSON, not a decoded cell-source line. To support individual source-line decisions, agents should create one entry per changed source JSON line whenever it can be applied independently. In a multiline `source` array, keep separately changed string-element lines in separate entries when possible, preserving their exact JSON escaping and punctuation. Keep unrelated cell edits separate.

Keep whole structural cell additions and deletions atomic, including the JSON punctuation needed to leave a valid notebook. A multiline JSON chunk may remain one block when it cannot be split safely. Multiple decoded source lines stored in one JSON string on a single physical line may also remain one block; the preview does not imply arbitrary semantic splitting.

Accepting, ignoring, or undoing an individual source change may split an eligible multiline replacement into separate stored entries when its physical JSON source-string lines are independently applicable. The split and decision are saved together, preserving the raw proposed result and all other statuses. Opening the preview never splits entries.

Independently mapped source-line entries have their own **Accept**, **Ignore**, and **Undo** controls. **Accept all in this cell** and **Ignore all in this cell** decide only that cell's remaining pending changes; accepted and ignored decisions remain unchanged. Inseparable entries spanning multiple changed cells link their decisions. See [notebook review](https://github.com/kyjung2357/revision-request/blob/main/docs/REVIEW_ACTIONS.md#notebook-review).

Before writing, the extension checks the latest verified source and the selected entry. In an existing local review, saved manual edits outside pending blocks are preserved, and current positions are tracked separately: the original `line`, `before`, and `after` fields are not rewritten to follow those edits. A conflicting pending entry cannot be accepted; a manually changed resolved entry cannot be undone. These local conflict and position records are not new JSON fields. See [external edits during review](https://github.com/kyjung2357/revision-request/blob/main/docs/REVIEW_ACTIONS.md#edit-the-original-during-review).

Opening a request never silently repairs the original. Without a prior local review record, the extension retains exact line and fragment validation and does not relocate a mismatched request automatically. This format does not contain a full-source hash, so matching its fragments is not proof that every unrelated line is identical to the creation source. Reopening accepted multiline replacements, replacements with empty `after`, or deletions requires the saved baseline; the extension does not guess their original line endings. Proposals that would merge separate CR and LF separators are rejected. A retained or imported request that cannot be verified cannot authorize source changes or establish completed review.

## Add or delete lines

Use JSON `null` to distinguish an absent line from text. The string `""` means empty text or a blank line; it is not an insertion/deletion marker. `before: null` and `after: null` together are invalid.

Insert a complete new line **before original line 3**:

```json
{
  "line": 3,
  "before": null,
  "after": "validate()",
  "reason": "Validate before the next step.",
  "status": "pending"
}
```

To insert several consecutive lines as one decision, use an LF-separated `after`, such as `"validate()\nrun()"`. To append, set `line` to the original line count plus one. An empty file uses line 1. Several insertions at the same line appear in their array order. To insert a blank line, use `before: null` and `after: ""`.

Delete original line 4:

```json
{
  "line": 4,
  "before": "obsolete()",
  "after": null,
  "reason": "Remove the obsolete call.",
  "status": "pending"
}
```

For deletion, `before` must contain the **entire original block**, including indentation, with LF separators and without the final physical line ending. For example, `"obsolete()\ncleanup()"` deletes two complete lines in one decision. `after: ""` instead replaces the matched text with empty text and retains a logical line. These operations change file content; they do not create or delete the target file itself.
