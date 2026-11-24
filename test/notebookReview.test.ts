import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderAccepted } from '../src/core';
import { createRequestFromSnapshots } from '../src/createRequest';
import { buildNotebookReview, validateNotebookText } from '../src/notebookReview';
import { render } from '../src/notebookMarkdown';
import { resolveRequest } from '../src/request';

const path = 'example.ipynb';
function code(id: string, source: string[], outputs: unknown[] = []) {
  return {cell_type: 'code', id, metadata: {}, source, outputs, execution_count: null};
}
function markdown(id: string, source: string) {
  return {cell_type: 'markdown', id, metadata: {}, source};
}
function notebook(cells: unknown[]) {
  return JSON.stringify({cells, metadata: {}, nbformat: 4, nbformat_minor: 5}, null, 1) + '\n';
}
function review(before: string, after: string) {
  const resolved = resolveRequest(createRequestFromSnapshots(path, before, after), before);
  return buildNotebookReview(before, after, resolved.hunks.map(hunk => ({...hunk, decision: 'pending'})));
}

test('Separated source lines have independent decisions beneath one cell bulk action', () => {
  const before = notebook([code('code', ['a = 1\n', 'same()\n', 'b = 2']), markdown('text', 'Before')]);
  const after = notebook([code('code', ['a = 2\n', 'same()\n', 'b = 3']), markdown('text', 'After')]);
  const result = review(before, after);
  assert.equal(result.issue, undefined);
  assert.equal(result.groups.length, 2);
  assert.deepEqual(result.groups.map(group => group.hunkIds.length), [2, 1]);
  assert.equal(result.cells[0]?.after?.source, 'a = 2\nsame()\nb = 3');
  assert.notEqual(result.cells[0]?.groupId, result.cells[1]?.groupId);
  assert.deepEqual(result.cells[0]!.sourceActions!.map(action => action.kind), ['line', 'line']);
  assert.equal(result.cells[0]!.sourceRows![1]!.actionId, undefined);
  assert.equal(result.cells[0]!.sourceRows![0]!.before, 'a = 1');
  assert.equal(result.cells[0]!.sourceRows![2]!.after, 'b = 3');
  assert.equal(result.groups[0]!.pendingCount, 2);
});

test('Contiguous source-array replacements expose safe virtual line decisions without changing the request', () => {
  const before = notebook([code('code', ['a = 1\n', 'b = 2\n', 'keep()'])]);
  const after = notebook([code('code', ['a = 3\n', 'b = 4\n', 'keep()'])]);
  const raw = createRequestFromSnapshots(path, before, after);
  const saved = JSON.stringify(raw);
  assert.equal(raw.request.length, 1);
  const resolved = resolveRequest(raw, before);
  const result = buildNotebookReview(before, after, resolved.hunks.map(hunk => ({...hunk, decision: 'pending'})));
  assert.equal(result.issue, undefined);
  assert.equal(result.cells[0]!.sourceActions!.length, 2);
  assert.deepEqual(result.cells[0]!.sourceActions!.map(action => action.split?.childIndex), [0, 1]);
  assert.deepEqual(result.groups[0]!.hunkIds, [resolved.hunks[0]!.id]);
  assert.equal(JSON.stringify(raw), saved);
});

test('Single JSON strings keep a truthful block action while unchanged source lines stay neutral', () => {
  const before = notebook([markdown('text', 'Old heading\n\nSame middle\n\nOld ending')]);
  const after = notebook([markdown('text', 'New heading\n\nSame middle\n\nNew ending')]);
  const result = review(before, after);
  assert.equal(result.issue, undefined);
  assert.equal(result.cells[0]!.sourceActions!.length, 1);
  assert.equal(result.cells[0]!.sourceActions![0]!.kind, 'block');
  assert.equal(result.cells[0]!.sourceRows![2]!.actionId, undefined);
  assert.equal(result.cells[0]!.sourceRows![0]!.actionId, result.cells[0]!.sourceRows![4]!.actionId);
});

test('Mixed decisions preserve individual line state and cell pending counts', () => {
  const before = notebook([code('code', ['a = 1\n', 'keep()\n', 'b = 2'])]);
  const after = notebook([code('code', ['a = 3\n', 'keep()\n', 'b = 4'])]);
  const resolved = resolveRequest(createRequestFromSnapshots(path, before, after), before);
  const result = buildNotebookReview(before, after, resolved.hunks.map((hunk, index) =>
    ({...hunk, decision: index ? 'pending' : 'accepted'})));
  assert.equal(result.groups[0]!.decision, 'mixed');
  assert.equal(result.groups[0]!.pendingCount, 1);
  assert.equal(result.groups[0]!.reviewedCount, 1);
  assert.deepEqual(result.cells[0]!.sourceActions!.map(action => action.decision), ['accepted', 'pending']);
});

test('An accepted multiline source block still exposes each line for Undo', () => {
  const before = notebook([code('code', ['a = 1\n', 'b = 2\n'])]);
  const after = notebook([code('code', ['a = 100000\n', 'b = 20\n'])]);
  const resolved = resolveRequest(createRequestFromSnapshots(path, before, after), before);
  const result = buildNotebookReview(before, after, resolved.hunks.map(hunk => ({...hunk, decision: 'accepted'})));
  assert.equal(result.issue, undefined);
  assert.equal(result.cells[0]!.sourceActions!.length, 2);
  assert.ok(result.cells[0]!.sourceActions!.every(action => action.decision === 'accepted' && action.split));
  assert.equal(result.groups[0]!.acceptedCount, 2);
});

test('Swapped and repeated source lines keep the raw entries independently reviewable', () => {
  const before = notebook([code('code', ['a\n', 'b\n', 'c\n'])]);
  const after = notebook([code('code', ['b\n', 'a\n', 'c\n'])]);
  const resolved = resolveRequest({path, request: [
    {line: 8, before: 'a', after: 'b', status: 'pending'},
    {line: 9, before: 'b', after: 'a', status: 'pending'},
  ]}, before);
  assert.equal(resolved.file.after, after);
  const result = buildNotebookReview(before, after, resolved.hunks.map(hunk => ({...hunk, decision: 'pending'})));
  assert.equal(result.issue, undefined);
  assert.deepEqual(result.cells[0]!.sourceActions!.map(action => action.hunkIds), resolved.hunks.map(hunk => [hunk.id]));
  assert.deepEqual(result.cells[0]!.sourceRows!.map(row => [row.before, row.after, Boolean(row.actionId)]),
    [['a', 'b', true], ['b', 'a', true], ['c', 'c', false]]);
});

test('Source insertion, deletion and blank lines attach controls only to their changed rows', () => {
  for (const [oldSource, newSource] of [
    [['keep()\n', 'tail()'], ['keep()\n', '\n', 'tail()']],
    [['keep()\n', 'remove()\n', 'tail()'], ['keep()\n', 'tail()']],
  ]) {
    const result = review(notebook([code('code', oldSource!)]), notebook([code('code', newSource!)]));
    assert.equal(result.issue, undefined);
    const changed = result.cells[0]!.sourceRows!.filter(row => row.actionId);
    assert.equal(changed.length, 1);
    assert.ok(changed[0]!.beforeLine === undefined || changed[0]!.afterLine === undefined);
    assert.equal(result.cells[0]!.sourceActions!.length, 1);
  }
});

test('Cell insertions and removals retain the right sides and link their JSON syntax', () => {
  const unchanged = code('keep', ['print(42)']);
  const before = notebook([markdown('old', 'Remove this'), unchanged]);
  const after = notebook([unchanged, markdown('new', 'Insert this')]);
  const result = review(before, after);
  assert.equal(result.issue, undefined);
  assert.deepEqual(result.cells.map(cell => [cell.before?.source, cell.after?.source]), [
    ['Remove this', undefined], ['print(42)', 'print(42)'], [undefined, 'Insert this'],
  ]);
  assert.equal(result.groups.length, 2);
  assert.equal(result.cells[0]!.sourceActions, undefined);
  assert.equal(result.cells[2]!.sourceActions, undefined);
  const resolved = resolveRequest(createRequestFromSnapshots(path, before, after), before);
  for (const group of result.groups) {
    const changed = renderAccepted(before, resolved.hunks, Object.fromEntries(group.hunkIds.map(id => [id, 'accepted'])));
    validateNotebookText(changed);
  }
});

test('Notebooks retain saved vector graphs and support older cells without IDs', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><path d="M0 0L10 10"/></svg>';
  const saved = {output_type: 'display_data', data: {'image/svg+xml': svg}, metadata: {}};
  const before = notebook([{...code('old', ['plot(1)'], [saved]), id: undefined}]);
  const after = notebook([{...code('new', ['plot(2)'], [saved]), id: undefined}]);
  const result = review('\uFEFF' + before, '\uFEFF' + after);
  assert.equal(result.issue, undefined);
  assert.equal(result.cells.length, 1);
  assert.deepEqual(result.cells[0]?.after?.outputs, [
    {kind: 'image', mime: 'image/svg+xml', base64: Buffer.from(svg).toString('base64')},
  ]);
  assert.throws(() => validateNotebookText(after.replace('"outputs": [', '"outputs": {')), /valid Jupyter notebooks/);
});

test('Notebook Markdown renders math, tables and saved attachments as static content', () => {
  const html = render(String.raw`# Intro

Inline $x^2$ and \(y\).

$$
\frac{a}{b}
$$

| Key | Value |
| --- | --- |
| a | b |

![plot](attachment:plot.png)

![outside](https://example.invalid/photo.png)

<span>plain raw HTML</span>

\`$verbatim$\`
`.replaceAll('\\`', '`'), {'plot.png': {mime: 'image/png', base64: 'AA=='}});
  assert.equal((html.match(/<math\b/g) ?? []).length, 3);
  assert.match(html, /<table>/);
  assert.match(html, /src="data:image\/png;base64,AA=="/);
  assert.match(html, /<code>\$verbatim\$<\/code>/);
  assert.match(html, /&lt;span&gt;plain raw HTML/);
  assert.doesNotMatch(html, /src="https:/);
});
