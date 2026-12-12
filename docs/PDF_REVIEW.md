# PDF review

A LaTeX request can be shared as a standalone `.tex.rr.pdf`. The PDF contains rendered removed text in red with strikethrough, added text in blue, and controls for its pending changes. The receiver does not need the original TeX project or Revision Request to read it.

## Generate, review, and return

1. Open the original `.tex.rr` in a trusted local VS Code workspace. Save the original and request, then click **Generate PDF from RR**. Confirm **Build PDF** only if you trust the source and proposed LaTeX; generation runs local compilation tools. The extension builds a separate review copy and writes the companion beside the request. Neither the original nor its decisions change.
2. Send the `.tex.rr.pdf` to the reviewer. In a PDF app that supports editable AcroForms, choose **Accept** or **Ignore** for each change, then save and return the PDF. Save the filled document itself; printing to PDF or flattening it removes the information needed for import.
3. Replace your companion with the returned file, then click **Import review from PDF**. The extension immediately applies accepted entries to the original and saves accepted/ignored statuses in `.rr`. Undecided entries remain pending; the review does not have to be complete. Import waits for any pending saves in the built-in PDF viewer.
4. Continue reviewing and import again when needed. The same choices are not applied twice. Changed PDF choices can update an earlier import while the source and request still match that import; unrelated local edits block application. When no pending entries remain, the usual completion cleanup is offered.

In VS Code, use **Open PDF review** for the built-in viewer. Use the page field or arrows to navigate. Scroll with the wheel and hold Ctrl while scrolling to zoom at the pointer. The toolbar shows the current zoom level.

- **Fit width** uses the width of the first page. Wider review pages may require horizontal scrolling.
- **Fit review** fits the widest page, including the right-hand controls and any additional space for long equations. The viewer reads the page sizes on demand and keeps this setting when you resize the pane. Zooming manually leaves either fit mode.

The viewer draws visible pages at up to twice the physical display resolution on each axis, with a limit of 12 million pixels per page. During rapid wheel zoom it scales the current image, then redraws at the new resolution. These display settings leave the exported PDF unchanged.

Each choice is saved to the PDF automatically. Wait for **Saving…** to disappear before sharing the file. If saving fails, the viewer displays an error and offers **Retry save** when recovery is possible. Accept/Ignore, explanations, and **Accept all up to here** work without executing PDF JavaScript. Saving PDF choices leaves the TeX source unchanged. **Import review from PDF** applies them. Merely opening the request or replacing its PDF never imports decisions.

The request preview shows PDF status below the buttons. If the PDF is out of date or an action fails, the error replaces the availability hint and any previous review counts. Follow the error message before importing again.

During generation, the **Generate PDF from RR** button shows a spinner. The toolbar reports the current stage and elapsed time, then shows whether the PDF was created, cancelled, or failed. It stays visible while LaTeX is compiling; generation does not have a reliable percentage estimate.

You can also check **Generate a review PDF** in **Create Revision Request**. The option starts unchecked and disabled; selecting a saved workspace original with a `.tex`, `.ltx`, or `.latex` extension enables it. Git-commit originals remain disabled. Creation saves the `.rr` first, then runs the same PDF build and trust confirmation. A cancelled or failed PDF build leaves the request available in its preview.

Only entries that were pending at export receive PDF controls. The PDF is compiled from the current saved original: already accepted edits appear as ordinary text, and ignored edits retain the original wording. Only pending proposals receive red/blue comparison markup. Previously accepted or ignored entries keep their existing decisions; the printed change numbers retain their positions in the original request array. The **⋯** menu contains **Why** and **Accept all up to here**; the latter accepts still-pending entries through that change and preserves existing choices. In external PDF apps this menu requires PDF JavaScript support. The built-in viewer supplies its own menu. The explanation is also supplied as a PDF note/tooltip for other viewers.

### What the recipient can read

A review PDF embeds the request JSON for import. The attachment can include original fragments, proposed text, decisions and reasons for **all** entries, including ones already accepted or ignored. Only pending entries get interactive controls. Inspect the entire request before sharing a PDF. For each pending entry, the reviewer can read a supplied `reason` under **⋯ → Show change explanation** in the built-in PDF viewer. A missing or blank reason leaves that action unavailable.

## Viewer support

| Environment | Behavior |
| --- | --- |
| Windows / macOS VS Code | Generate, import, and apply reviews using the locally installed LaTeX tools. This implementation has been tested on Windows; macOS has not been device-tested. |
| Revision Request PDF viewer in VS Code | Open `.rr.pdf` with **Revision Request PDF Review**, or use **Open PDF review** in the request. Choices save automatically to the file; the **⋯** menu works without PDF JavaScript. |
| VS Code LaTeX Workshop PDF viewer | Form selections can change in memory without reaching the file, so Import cannot read them. Use **Open PDF review** to review and save with Revision Request. LaTeX Workshop also disables the PDF JavaScript menu. |
| Desktop PDF apps | Accept/Ignore use standard AcroForm fields. The app must preserve filled fields and embedded attachments when saving. JavaScript support is additionally required for the **⋯** menu. |
| Android / iPhone / iPad | The PDF can be read normally. Decision editing depends on the PDF app's form-and-save support; the complete menu is not guaranteed. These devices have not been tested. |
| Overleaf internal preview | Read the rendered red/blue comparison. Uploaded PDFs are rendered to canvases, and the compiled-PDF viewer explicitly disables form input. Accept/Ignore and saving decisions inside that viewer are not supported. Use a form-enabled PDF app for decisions. |

Overleaf does not generate this review PDF. Its current [uploaded-PDF renderer](https://github.com/overleaf/overleaf/blob/main/services/web/frontend/js/features/file-view/components/file-view-pdf.tsx) and [viewer settings](https://github.com/overleaf/overleaf/blob/main/services/web/frontend/js/features/pdf-preview/util/pdf-js-wrapper.ts) explain the interaction limitation. Live Overleaf testing has not been completed.

## Generation requirements

Install a LaTeX distribution with **latexdiff**, its Perl runtime, and the project's compiler on PATH. The generator supports pdfLaTeX, XeLaTeX, and LuaLaTeX root directives; bibliography processing also requires BibTeX or Biber when used. No tools or TeX packages are downloaded automatically.

EPS figures require an existing `<name>-eps-converted-to.pdf` beside the EPS, at least as recent as the EPS file. If it is missing or older, compile the original document to update the conversion first. The review copy references that PDF directly; generation does not run an EPS converter or enable shell escape.

The generator uses the TeX distribution's fast variant of latexdiff when a compatible diff tool is available. It compares auxiliary files and compiler warnings between passes to determine whether the document needs a third pass.

The generator rebuilds the bibliography from the review copy when the project's bibliography database is available. When only a compiled bibliography (a `.bbl` file) is supplied, the generator uses it and reports this in the review preview.

The generator copies needed project files into temporary storage, runs [latexdiff](https://github.com/ftilmann/latexdiff) with its locally generated preamble and math-display adjustments, and compiles the review copy. Existing manuscript macros and input paths are not rewritten in the original project. The review preamble does not force-load `hyperref` or `amsmath`, preserving package ordering such as `cleveref`. It uses existing hyperlinks or native LaTeX PDF destinations to locate changes. Shell escape is disabled, best-effort engine file restrictions are requested for the child process, and both sides use the original project’s frozen dependencies. Proposals that introduce file-loading commands, executable TeX primitives, or macro definitions must use source review instead. These checks do not make TeX an operating-system sandbox: existing macros can still execute complex code and read local files. Native file restrictions must not be relied on for confinement. Root directives and literal input dependencies are resolved; complex dynamic input paths or unsupported TeX constructs can prevent generation.

Review markup protects complete citations and references, including starred forms and optional arguments. Deleted fractions keep their math size and baseline. When the comparison contains a complete supported display, theorem, proof, or list block, the renderer preserves that structure instead of passing it through a single text-strikethrough command. It preserves labels and numbering present in the comparison; latexdiff may omit deleted headings, labels, and numbers. These rules are bundled with the extension; no shared `review-macro.tex` is required or modified, and existing manuscript review commands remain intact. If latexdiff splits an environment or math delimiter, generation retries with whole-equation markup and reports the affected change and source line if that is still unsafe.

Preamble, macro-definition, comment-only, whitespace-only, and label-only changes need source review. Separate entries that share a physical source line must be merged before PDF generation. Every exported entry must have a verifiable position in the compiled PDF.

### Change boundaries and compiler warnings

For multiple changes in a document containing math, the generator can add temporary markers to the comparison copies. It can also compare inline math that spans changes as a display, then restore the original delimiters. Both copies must agree on the markers and delimiters. The generator checks the returned markers and the ordered start and end of every change before compiling. If a whole-equation retry still leaves ambiguous boundaries, the error identifies the change number and source line. Review that entry in the source preview.

When TeX reports an overwide display on a line tagged with a verified change, the PDF places the controls farther right on that page. The extra space is capped at ten inches. Check long equations visually, especially if TeX could not associate the overflow with a tagged line.

The preview shows the first warning and lists the rest under **Additional compiler warnings**.

- A duplicate label blocks generation unless its literal definitions are outside the changes and the counts in both copies match the compiled label records. Confirmed existing duplicates produce a warning because links may point to the wrong location. A new or ambiguous duplicate still blocks generation.
- Check unresolved references and citations even after a successful export. A reference in struck-out text can display `??` if latexdiff omitted the corresponding deleted label. Use the original source to check it.

## Keep the export and source together

If someone amends the proposal through MCP, even just a `reason`, the old PDF belongs to the previous proposal. Resolve any outstanding returned review before changing the proposal. Use **Generate PDF from RR** to export the current version for another review. An MCP amendment neither rebuilds the PDF nor imports saved choices. While a PDF build or confirmation is active, MCP writes can return `BUSY`.

Keep the exporting workspace and original `.rr`. The extension records the exported request, source fingerprint, and entry identities locally. The returned PDF must match that export exactly; modified proposals, later source changes, conflicting local decisions, missing fields, and flattened PDFs cannot authorize application. Ordinary local source tracking does not silently rebase a returned PDF onto a changed original.

**Generate PDF from RR** and **Import review from PDF** remain separate buttons, regardless of which file was edited most recently. Generate rebuilds the PDF from the current pending entries. A successful build replaces the existing companion and its saved choices at the same path. Cancelling the build or a compilation error keeps the previous PDF. Import is disabled when no PDF exists or the workspace is untrusted. Import always checks the latest saved PDF against the local export and source before applying it. A file that arrives or changes during generation is protected, and import errors leave ordinary source review available.

Companion PDFs are limited to 50 MiB. Generation also bounds copied dependencies, compiler output, and execution time. PDF parsing runs in a separate worker with time, heap, decompression, and object-tree limits. PDF scripts are never executed while importing; only the embedded request and field values are read. Export removes inherited scripts, external actions, attachments, and forms before adding the review controls. Internal document links are retained.

The returned PDF is not a digital signature. Its fields do not prove who made the decisions, and the manifest checks do not authenticate the visible page content. Use a trusted return channel and apply only reviews you trust. See the [security review](SECURITY_REVIEW.md) for verified protections and remaining limits.
