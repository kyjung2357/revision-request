# PDF review

A LaTeX request can be shared as a standalone `.tex.rr.pdf`. The PDF contains rendered removed text in red with strikethrough, added text in blue, and controls for its pending changes. The receiver does not need the original TeX project or Revision Request to read it.

## Automatic builds through MCP

When you ask the Revision Request agent to create or amend a LaTeX proposal, it can build the PDF, check which pending changes received review controls and open the result in VS Code. Ask for just the source preview to skip this step. You can also ask the agent to build a saved request.

The first build in a trusted folder asks permission in VS Code. Allow automatic builds only if you trust the project and proposed LaTeX. This runs [local compilation tools](#generation-requirements) and lets the connected agent read diagnostics, which may include paths and source excerpts. Use **Revision Request: Manage Automatic PDF Builds** to change the folder permission. Accept, Ignore and Undo remain separate.

Automatic builds can replace only a byte-for-byte copy of an untouched export verified by the extension. A returned PDF with annotations or decisions, or a PDF from an older version without a saved fingerprint, is preserved. Review that file before regenerating it manually.

You can stop a build from the request preview or ask the agent to stop it. On failure, the agent can inspect the log itself and make up to three recovery attempts. It can retry a comparison without touching your proposal or correct a clear TeX syntax mistake in a pending change it was authorized to write. A request to build an existing proposal alone gives no editing permission. The agent reports any unresolved error and preserves the manuscript and saved review choices. See the [MCP workflow](MCP.md#build-a-latex-review-pdf).

## Generate, review, and return

1. Open the original `.tex.rr` in a trusted local VS Code workspace. Save the original and request, then click **Generate PDF from RR**. Confirm **Build PDF** only if you trust the source and proposed LaTeX; generation runs local compilation tools. The extension builds a separate review copy and writes the companion beside the request. Neither the original nor its decisions change.
2. Send the `.tex.rr.pdf` to the reviewer. In a PDF app that supports editable AcroForms, choose **Accept** or **Ignore** for each change, then save and return the PDF. Save the filled document itself; printing to PDF or flattening it removes the information needed for import.
3. Replace your companion with the returned file, then click **Import review from PDF**. The extension immediately applies accepted entries to the original and saves accepted/ignored statuses in `.rr`. Undecided entries remain pending; the review does not have to be complete. Import waits for any pending saves in the built-in PDF viewer.
4. Continue reviewing and import again when needed. The same choices are not applied twice. Changed PDF choices can update an earlier import while the source and request still match that import; unrelated local edits block application. When no pending entries remain, the usual completion cleanup is offered.

In a local VS Code workspace, click a `*.rr.pdf` in Explorer to open **Revision Request PDF Review**. To change the default, search Settings for `workbench.editorAssociations` and set the `*.rr.pdf` entry to your preferred editor. An explicit `*.rr.pdf` setting takes precedence. To restore the built-in viewer, set that entry to `revisionRequest.pdfReview`. This leaves ordinary `*.pdf` files alone.

**Open PDF review** in the request preview always uses the built-in viewer. Use the page field or arrows to navigate. Scroll with the wheel and hold Ctrl while scrolling to zoom at the pointer. The toolbar shows the current zoom level.

In the menu for a change, choose **⋯ → Go to .rr** below **Show TeX change** to open the matching entry in Preview to the right. The PDF keeps focus and your decisions stay unchanged. Keep the matching `.rr` next to the PDF. If the request no longer matches, regenerate the review PDF to refresh the links.

- **Fit width** uses the width of the first page. Wider review pages may require horizontal scrolling.
- **Fit review** fits the widest page, including the right-hand controls and any additional space for long equations. The viewer keeps this setting when you resize the pane. Zooming manually leaves either fit mode.

The built-in viewer marks changes on the right scrollbar. A pending deletion appears in red on the left, an insertion in green on the right, and a replacement in both colors. Accepted changes fill the bar in green and ignored changes fill it in red. Click a marker to jump to its review controls. Click again to cycle through overlapping markers. These markers are part of the viewer and do not change the exported PDF.

The viewer draws visible pages at up to twice the physical display resolution on each axis, with a limit of 12 million pixels per page. During rapid wheel zoom it scales the current image, then redraws at the new resolution. These display settings leave the exported PDF unchanged.

Each choice is saved to the PDF automatically. Wait for **Saving…** to disappear before sharing the file. If saving fails, the viewer displays an error and offers **Retry save** when recovery is possible. Accept/Ignore, explanations, and **Accept all up to here** work without executing PDF JavaScript. Saving PDF choices leaves the TeX source unchanged. **Import review from PDF** applies them. Merely opening the request or replacing its PDF never imports decisions.

The request preview shows PDF status below the buttons. If the PDF is out of date or an action fails, the error replaces the availability hint and any previous review counts. Follow the error message before importing again.

The toolbar shows the current build stage and elapsed time. **Stop** appears beside **Generating PDF…** as soon as you request a build. It works while the job is queued and through annotation. If the VS Code confirmation dialog has focus, press **Esc** or choose **Cancel**. Stopping keeps the existing PDF and its saved choices intact. Once the final save begins, let it finish.

If a build request or **Stop** gets no reply for 5 seconds, the preview checks the job with the extension. If the same job is still cancellable, the preview sends **Stop** once more. After another 5 seconds without confirmation, it stops waiting and reports the status as unconfirmed. **Check status** reconnects to the existing job without starting another build or changing review decisions. If the extension remains unreachable, close the preview and use **Revision Request: Open Preview** on the same `.rr`.

During an active build the preview checks for missed updates after 15 seconds of silence. If the same stage and message persist for 3 minutes, it offers **Check status**. These limits apply to the preview. The host may still be compiling, cancelling or saving. A timeout never confirms cancellation or releases a host transaction.

If a build fails, the toolbar shows the stage and the error. If the LaTeX comparison or compilation fails, click **Show log** to the right of **Import review from PDF** to expand the diagnostics below the toolbar. For a comparison timeout, check the elapsed time and any retry attempts. The log omits the full comparison text. Drag to select individual lines or click **Copy log** to copy all displayed diagnostics. Long output is truncated and marked. The preview keeps the log in memory until the next build or until you close the preview. Check paths and source excerpts before sharing it.

You can also check **Generate a review PDF** in **Create Revision Request**. The option starts unchecked and disabled; selecting a saved workspace original with a `.tex`, `.ltx`, or `.latex` extension enables it. Git-commit originals remain disabled. Creation saves the `.rr` first, then runs the same PDF build and trust confirmation. A cancelled or failed PDF build leaves the request available in its preview.

If an individual change cannot be rendered, the generator can rebuild the PDF from the saved source with that proposal left out. The preview lists the skipped change numbers. Their original text stays in place. Their proposed text, explanations, controls and review markers stay out of the PDF. **Accept all up to here** only affects exported entries. Import leaves every skipped change pending in the `.rr`, even if the reviewer accepts everything in the PDF.

Only entries that were pending at export receive PDF controls. The PDF is compiled from the current saved original: already accepted edits appear as ordinary text, and ignored edits retain the original wording. Only pending proposals receive red/blue comparison markup. Previously accepted or ignored entries keep their existing decisions; the printed change numbers retain their positions in the original request array. The **⋯** menu contains **Why** and **Accept all up to here**; the latter accepts still-pending entries through that change and preserves existing choices. The built-in viewer supplies its own menu. Other viewers can display the explanation as a note or tooltip.

If several changes land at the same height on a page, the margin shows their distinct positions from left to right as `1/3`, `2/3`, `3/3`, for example. Identical positions share the same fraction. Each entry keeps its own number and decision. The `TeX` cue identifies a recognized structural or layout change that may have no visible redline. Use **⋯ → Show TeX change** in the built-in viewer to inspect both source fragments, even when the author supplied no explanation.

### What the recipient can read

New PDFs attach the original and proposed fragments, line numbers and explanations for **pending changes included in the PDF**. The attachment also contains the relative source path, original change numbers and fingerprints for matching the export. Previously accepted or ignored entries, local tags and undo history stay out of the attachment. The pages still show the current manuscript, including accepted edits.

Older exports can contain every proposal and explanation. Saving a choice preserves that attachment. Before sharing an older file, import any decisions you want to keep and generate a fresh PDF. When a request has prior decisions, the new compact attachment requires an updated Revision Request viewer. Standard PDF readers can still display the pages and edit the form fields.

New PDFs omit JavaScript by default. The **⋯** menu works in Revision Request. To include the menu script for compatible external readers, enable `revisionRequest.pdf.embedMenuJavaScript` in VS Code User Settings before generating the PDF. Workspace settings cannot enable it.

Review the pending explanations before sharing. For each pending entry, the reviewer can read a supplied `reason` under **⋯ → Show change explanation** in the built-in PDF viewer. A missing or blank reason leaves that action unavailable.

## Viewer support

| Environment | Behavior |
| --- | --- |
| Windows / macOS VS Code | Generate, import, and apply reviews using the locally installed LaTeX tools. This implementation has been tested on Windows; macOS has not been device-tested. |
| Revision Request PDF viewer in VS Code | Open `.rr.pdf` with **Revision Request PDF Review**, or use **Open PDF review** in the request. Choices save automatically to the file; the **⋯** menu works without PDF JavaScript. |
| VS Code LaTeX Workshop PDF viewer | Form selections can change in memory without reaching the file, so Import cannot read them. Use **Open PDF review** to review and save with Revision Request. LaTeX Workshop also disables the PDF JavaScript menu. |
| Desktop PDF apps | Accept/Ignore use standard AcroForm fields. The app must preserve filled fields and embedded attachments when saving. The external **⋯** menu requires the optional embedded script and a viewer that supports it. |
| Android / iPhone / iPad | The PDF can be read normally. Decision editing depends on the PDF app's form-and-save support; the complete menu is not guaranteed. These devices have not been tested. |
| Overleaf internal preview | Read the rendered red/blue comparison. Uploaded PDFs are rendered to canvases, and the compiled-PDF viewer explicitly disables form input. Accept/Ignore and saving decisions inside that viewer are not supported. Use a form-enabled PDF app for decisions. |

Overleaf does not generate this review PDF. Its current [uploaded-PDF renderer](https://github.com/overleaf/overleaf/blob/main/services/web/frontend/js/features/file-view/components/file-view-pdf.tsx) and [viewer settings](https://github.com/overleaf/overleaf/blob/main/services/web/frontend/js/features/pdf-preview/util/pdf-js-wrapper.ts) explain the interaction limitation. Live Overleaf testing has not been completed.

## Generation requirements

Install a LaTeX distribution with **latexdiff**, its Perl runtime, and the project's compiler on PATH. The generator supports pdfLaTeX, XeLaTeX, and LuaLaTeX root directives; bibliography processing also requires BibTeX or Biber when used. No tools or TeX packages are downloaded automatically.

EPS figures require an existing `<name>-eps-converted-to.pdf` beside the EPS, at least as recent as the EPS file. If it is missing or older, compile the original document to update the conversion first. The review copy references that PDF directly; generation does not run an EPS converter or enable shell escape.

The generator uses the TeX distribution's fast variant of latexdiff when a compatible diff tool is available. If the fast tool cannot run diff on Windows, the generator falls back to standard latexdiff. A successful exit still requires a separate check of every review boundary and math group. It compares auxiliary files and compiler warnings between passes to determine whether the document needs a third pass.

The generator rebuilds the bibliography from the review copy when the project's bibliography database is available. When only a compiled bibliography (a `.bbl` file) is supplied, the generator uses it and reports this in the review preview.

The generator copies needed project files into temporary storage, runs [latexdiff](https://github.com/ftilmann/latexdiff) with its locally generated preamble and math-display adjustments, and compiles the review copy. Existing manuscript macros and input paths are not rewritten in the original project. The review preamble does not force-load `hyperref` or `amsmath`, preserving package ordering such as `cleveref`. It uses existing hyperlinks or native LaTeX PDF destinations to locate changes. Shell escape is disabled, best-effort engine file restrictions are requested for the child process, and both sides use the original project’s frozen dependencies. Proposals that introduce file-loading commands, executable TeX primitives, or macro definitions must use source review instead. These checks do not make TeX an operating-system sandbox: existing macros can still execute complex code and read local files. Native file restrictions must not be relied on for confinement. Root directives and literal input dependencies are resolved; complex dynamic input paths or unsupported TeX constructs can prevent generation.

Review markup protects complete citations and references, including starred forms and optional arguments. Deleted fractions keep their math size and baseline. When the comparison contains a complete supported display, theorem, proof, or list block, the renderer preserves that structure instead of passing it through a single text-strikethrough command. It preserves labels and numbering present in the comparison; latexdiff may omit deleted headings, labels, and numbers. These rules are bundled with the extension; no shared `review-macro.tex` is required or modified, and existing manuscript review commands remain intact.

Preamble, macro-definition, comment-only and whitespace-only changes need source review. The generator can skip nonprinting entries in mixed requests. Restricted commands and invalid source ranges still stop the build. Separate entries that share a physical source line must be merged before PDF generation. Every exported entry must have a verifiable position in the compiled PDF.

Complete deletions appear in red with a strikethrough even when there is no replacement. If the deleted passage was previously marked with `\reviewadd{…}`, the comparison uses the enclosed text, statement, proof or display for the deletion. Unchanged uses of `\reviewadd` keep their original formatting. If latexdiff turns an entire content deletion into comments, the generator rejects that comparison and uses the usual recovery and source-review rules.

### Labels in deleted passages

If a proposal removes one of two statements with the same label, the review PDF keeps the original key on the surviving statement. The struck-out copy and its references use a separate destination. A standalone equation or a single labeled equation in a deleted passage cited only in deleted text can receive a review-only number such as `(D1)`. This leaves the numbering of the remaining equations unchanged.

### Moving numbered items

For a move submitted as deletion and insertion of complete `\item` blocks in an `enumerate` list, the struck-out items keep their former numbers. Only the surviving and inserted items advance the list counter. A deleted reference to a moved label points to its deleted copy. When two unique label names are swapped, a deleted reference follows the original owner and a live reference uses the proposed key.

Use source preview to double-check partial list commands, custom counter changes and lists generated by macros.

### Renaming labels

An entry that renames a single literal `\label{old}` to `\label{new}` can be reviewed in the PDF, even on a line by itself. The label may follow unchanged text, `\item` or the start of an equation. Its margin row has a **TeX** cue and its own Accept and Ignore controls. Use **⋯ → Show TeX change** in the built-in viewer to see the original and proposed keys. A document containing only labels gets one page for these controls.

The disposable comparison declares the proposed key once. If a unique old name disappears, the review preamble lets references to that name use the new label's number and link, including its `cleveref` record. A name that is still defined keeps its own number. The generator warns when it detects literal references to a retired name in the proposal. Check the corresponding reference edits before import. Accepting the rename does not implicitly accept any reference edits or add aliases to the manuscript.

This rule covers literal keys made from ASCII letters, digits, underscores, periods, colons and hyphens. A fixed optional label type can be preserved. Use source review for label-only additions, removals, computed keys or several simultaneous key changes within one entry.

### Change boundaries and compiler warnings

If several formulas lose delimiters during comparison, recovery keeps their original change IDs together across retries. A complete equation body can use separate rows for the old and new formulas. For a replacement of every row inside `align*`, this requires a complete expression in each nonempty cell. Partial rows and unsupported commands stay on the normal comparison path.

When a change starts with a recognized display, its PDF destination is placed in the first row of the formula. This keeps a separate change to the preceding sentence from sharing the formula's margin cue.

For `\frac`, `\dfrac` or `\tfrac` with braced arguments on separate lines, a change can cover just the numerator or just the denominator. When both versions contain the complete argument within the entry, the surrounding material matches and the math comparison supports the argument, the generator places that entry's markers inside the argument in the temporary copies. Adjacent numerator and denominator edits keep separate controls, including in nested fractions. The saved request retains its original line ranges and IDs. An identifiable change that still splits a fraction after recovery can be left for source review.

The generator can add temporary markers to the comparison copies, even for a single change. A separator keeps a following TeX group from becoming an argument of a marker. For inline math split across lines, the generator can temporarily compare the formula as a display and then restore its original delimiters. A change to a single supported text or reference command at that boundary can be marked separately so a whole-equation retry keeps just one review destination.

When a deleted passage contains prose and a complete, supported display, the generator can keep that passage together during comparison. This prevents repeated wording in a neighboring change from swallowing its review buttons. The generator verifies both boundaries before restoring the struck-out passage.

When an edit changes the number of paired delimiters at the end of an equation or display, the renderer can put the deleted expression above its replacement. It checks both expressions for balanced groups and complete fractions before doing so. The equation number and the review controls appear once.

For a complete deleted display in a supported environment, the renderer preserves the math and removes active `\label` and `\tag` commands from the deleted copy. It uses an unnumbered environment to keep subsequent equation numbers stable. In supported `cases` blocks it strikes each expression and condition separately, keeping alignment tabs and row breaks outside the strikes.

For simple inline formulas with identical surrounding text and for supported displays with matching rows, the renderer compares complete math tokens and arguments. A changed exponent or coefficient can receive its own strike and addition while a common left-hand side appears once. An equivalent change of layout, such as moving an equality to `align*`, can use the proposed layout alone. Unknown commands, complex alignment changes and large formulas fall back to the ordinary comparison. If latexdiff comments out a recognized grouping delimiter or splits a math accent from its argument, the generator first retries with whole equations.

In the disposable comparison copies only, a paragraph starting with `{\color{red}` or `{\color{blue}` and a standalone line containing either color declaration are treated as earlier correction marks. This convention can also suppress deliberate paragraph coloring in the review PDF. Inline `\textcolor`, literal text, and colors inside recognized math, figure and table environments are preserved. When the manuscript loads `hyperref`, the review preamble requests borderless links so link frames do not cover small edits.

The temporary markers and inline delimiters must match in both comparison copies. The generator checks the returned markers and the ordered start and end of every change before compiling. If the whole-equation comparison still loses a boundary or splits a formula, **Generate PDF from RR** tries up to three recovery strategies in the same build. They isolate supported prose and complete formulas near the affected change in temporary copies. Each change keeps its own control. MCP uses the same strategies through its existing retry limit. Both paths skip previously rejected comparisons. If recovery is exhausted, a compiler error maps to one change, or a PDF destination cannot be uniquely located, the generator can exclude the affected changes and rebuild. Edits sharing a protected display or column layout may have to be excluded together to preserve valid LaTeX. Each rebuild uses fresh compiler files and rechecks all remaining destinations. The generator allows up to eight partial rebuilds. If the failure cannot be attributed, all entries would be skipped, or the limit is reached, generation stops and keeps the previous PDF.

When TeX reports an overwide display on a line tagged with a verified change, the PDF places the controls farther right on that page. The extra space is capped at ten inches. Check long equations visually, especially if TeX could not associate the overflow with a tagged line.

The preview shows the first warning and lists the rest under **Additional compiler warnings**.

- If LaTeX reports duplicate labels, you can still use **Open PDF review** once the PDF and all review positions pass validation. Check the reference numbers and links for the listed labels. Long lists appear under **Additional compiler warnings**. A `cleveref` companion ending in `@cref` is grouped with its label.
- Check unresolved references and citations even after a successful export. A reference in struck-out text can display `??` if latexdiff omitted the corresponding deleted label. Use the original source to check it.

## Keep the export and source together

If someone amends the proposal through MCP, even just a `reason`, the old PDF belongs to the previous proposal. Resolve any outstanding returned review before changing the proposal. Export the current version with **Generate PDF from RR** or ask the agent to build it. The agent runs a separate build after an amendment. Neither action imports saved choices. While a PDF build or confirmation is active, MCP writes can return `BUSY`.

Keep the exporting workspace and original `.rr`. The extension records the exported request, source fingerprint, and entry identities locally. The returned PDF must match that export exactly; modified proposals, later source changes, conflicting local decisions, missing fields, and flattened PDFs cannot authorize application. Ordinary local source tracking does not silently rebase a returned PDF onto a changed original.

**Generate PDF from RR** and **Import review from PDF** remain separate buttons, regardless of which file was edited most recently. Generate rebuilds the PDF from the current pending entries. Confirming a replacement in the manual workflow replaces the existing companion and its saved choices once the build succeeds. Automatic builds protect saved review choices. Cancellation or a failed build keeps the previous PDF. A successful partial build replaces it under the same rules as a full build. Import is disabled when no PDF exists or the workspace is untrusted. Import always checks the latest saved PDF against the local export and source before applying it. A file that arrives or changes during generation is protected, and import errors leave ordinary source review available.

Companion PDFs are limited to 50 MiB. Generation also bounds copied dependencies, compiler output, and execution time. PDF parsing runs in a separate worker with time, heap, decompression, and object-tree limits. Export removes inherited scripts, external actions, attachments and forms before adding the review controls. Internal document links are retained.

Before displaying a review, saving a choice or importing decisions, Revision Request checks the PDF objects for unexpected attachments, scripts and external actions. It accepts the single review attachment and recognizes the built-in menu script by comparing its contents and button actions with the expected code. Revision Request never runs embedded PDF scripts. A blocked review leaves the saved choices and source untouched. Request a fresh export if the file was altered.

The read-only original PDF view also checks for scripts, attachments and external actions. It permits ordinary web and email links in the document and disables interactive annotations. These checks only apply inside Revision Request. Files opened directly in another PDF app follow that app's security settings.

The returned PDF is not a digital signature. Its fields do not prove who made the decisions, and the manifest checks do not authenticate the visible page content. Use a trusted return channel and apply only reviews you trust. See the [security review](SECURITY_REVIEW.md) for verified protections and remaining limits.
