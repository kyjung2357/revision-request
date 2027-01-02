import assert from 'node:assert/strict';
import test from 'node:test';
import { renderAccepted, computeHunks, type Decision } from '../src/core';
import { parseRequestDocument, resolveRequest, type RequestEntry, type RevisionRequest } from '../src/request';
import { createTrackedReview, rebaseTrackedReview, transitionTrackedReview, reconfigureTrackedReview,
  projectTrackedReview, refreshPendingOriginal, cleanPendingReview, validateTrackedReview, type TrackedReview } from '../src/reviewRebase';
const entry = (line: number, before: string | null, after: string | null, status: Decision = 'pending'): RequestEntry => ({line, before, after, status});
function fixture(text: string, entries: RequestEntry[]) {
  const request: RevisionRequest = {path: 'sample.tex', request: entries};
  const resolved = resolveRequest(request, '', text);
  const tracked = createTrackedReview(resolved.file, resolved.decisions);
  return {request, resolved, tracked, ids: tracked.entries.map(item => item.hunk.id)};
}
const accept = (review: TrackedReview, id: string) => transitionTrackedReview(review, {[id]: 'accepted'});
const undo = (review: TrackedReview, id: string) => transitionTrackedReview(review, {[id]: 'pending'});
function consistent(review: TrackedReview) {
  const projection = projectTrackedReview(review);
  assert.equal(renderAccepted(projection.file.before, projection.hunks, projection.decisions), review.text);
  assert.deepEqual(computeHunks(projection.file), projection.hunks);
  return projection;
}

test('Clean preserves insertion order when an accepted deletion merges two source positions', () => {
  const {request, resolved, tracked} = fixture('head\nremove\ntail\n', [
    entry(3, null, 'B'), entry(1, 'head', 'HEAD'), entry(2, null, 'A'), entry(2, 'remove', null, 'accepted')
  ]);
  const cleaned = cleanPendingReview(JSON.stringify(request), resolved, tracked);
  const next = parseRequestDocument(cleaned.text);
  assert.deepEqual(next.request.map(e => [e.line, e.after]), [[2, 'A'], [1, 'HEAD'], [2, 'B']]);
  assert.equal(cleaned.baseline, 'head\ntail\n');
  assert.equal(resolveRequest(next, cleaned.baseline).file.after, 'HEAD\nA\nB\ntail\n');
});

test('Clean preserves appends on either side of a new EOF separator and a pending final line edit', () => {
  for (const ending of ['\n','\r\n','\r']) {
    const {request, resolved, tracked} = fixture('a' + ending + 'b', [
      entry(2, 'b', 'B'), entry(3, null, 'before'), entry(3, null, 'middle', 'accepted'), entry(3, null, 'after')
    ]);
    const cleaned = cleanPendingReview(JSON.stringify(request), resolved, tracked);
    const next = resolveRequest(parseRequestDocument(cleaned.text), cleaned.baseline);
    assert.equal(next.file.after, ['a','B','before','middle','after'].join(ending));
    assert.equal(cleaned.baseline, ['a','b','middle'].join(ending));
  }
});

test('projected line numbers follow the proposed text across pending, resolved and rebased hunks', () => {
  const {tracked} = fixture('head\r\none\r\ntwo\r\nthree\r\nfour\r\nfive', [
    entry(2, null, 'A\nB'), entry(3, 'two', null), entry(4, 'three', 'THREE', 'ignored'),
    entry(5, 'four', 'FOUR\nmore', 'accepted'), entry(6, 'five', 'FIVE')
  ]);
  const review = rebaseTrackedReview(tracked, 'pre\r\nhead\r\none\r\ntwo\r\nthree\r\nFOUR\r\nmore\r\nfive');
  const projected = consistent(review);
  assert.deepEqual(projected.hunks.map(h => [h.oldStart, h.newStart]), [[3, 3], [4, 6], [5, 6], [6, 7], [8, 9]]);
  const append = fixture('one', [entry(2, null, 'two'), entry(2, null, 'three')]);
  assert.deepEqual(consistent(append.tracked).hunks.map(h => h.newStart), [2, 3]);
});

test('unrelated saved edits update positions and survive a later Accept without changing original hunk identity', () => {
  const {tracked, ids} = fixture('intro\nold\ntail\n', [entry(2, 'old', 'new')]);
  const rebased = rebaseTrackedReview(tracked, 'new intro\nextra\nold\nnew tail\n');
  assert.equal(rebased.entries[0]!.start, 'new intro\nextra\n'.length);
  assert.equal(rebased.entries[0]!.conflict, undefined);
  assert.deepEqual(rebased.entries[0]!.hunk, tracked.entries[0]!.hunk);
  assert.equal(consistent(rebased).hunks[0]!.oldStart, 3);
  assert.equal(accept(rebased, ids[0]!).text, 'new intro\nextra\nnew\nnew tail\n');
  assert.equal(tracked.text, 'intro\nold\ntail\n');
});

test('gray line insertion at a pending block boundary and deletion before it remain safe', () => {
  const {tracked, ids} = fixture('one\ntwo\nold\ntail\n', [entry(3, 'old', 'new')]);
  for (const text of ['one\ntwo\nadded\nold\ntail\n', 'one\nold\ntail\n', 'old\ntail\n']) {
    const result = rebaseTrackedReview(tracked, text);
    assert.equal(result.entries[0]!.conflict, undefined);
    assert.equal(accept(result, ids[0]!).text, text.replace('old\n', 'new\n'));
  }
});

test('a manual edit inside pending affects only that block and is never implicitly accepted', () => {
  const {tracked, ids} = fixture('old\ncontext\nother\n', [entry(1, 'old', 'new'), entry(3, 'other', 'OTHER')]);
  const result = rebaseTrackedReview(tracked, 'new\ncontext\nother\n');
  assert.equal(result.entries[0]!.decision, 'pending');
  assert.ok(result.entries[0]!.conflict);
  assert.equal(result.entries[1]!.conflict, undefined);
  assert.throws(() => accept(result, ids[0]!), /original changed|ambiguous/);
  const second = accept(result, ids[1]!);
  assert.equal(second.text, 'new\ncontext\nOTHER\n');
  const ignored = transitionTrackedReview(second, {[ids[0]!]: 'ignored'});
  assert.equal(ignored.text, second.text); assert.equal(ignored.entries[0]!.conflict, undefined);
  assert.ok(ignored.entries[0]!.undoBlocked); assert.throws(() => undo(ignored, ids[0]!), /Undo/);
  consistent(ignored);
});

test('unhighlighted characters inside a pending original line remain protected', () => {
  const {tracked} = fixture('let x = 1;\n', [entry(1, '1', '2')]);
  const result = rebaseTrackedReview(tracked, 'let y = 1;\n');
  assert.ok(result.entries[0]!.conflict);
});

test('direct edits to resolved content retain decisions and block only that Undo', () => {
  for (const status of ['accepted', 'ignored'] as const) {
    const {tracked, ids} = fixture('old\ncontext\nother\n', [entry(1, 'old', 'new', status), entry(3, 'other', 'OTHER')]);
    const result = rebaseTrackedReview(tracked, 'manual\ncontext\nother\n');
    assert.equal(result.entries[0]!.decision, status); assert.ok(result.entries[0]!.undoBlocked);
    assert.throws(() => undo(result, ids[0]!), /Undo/);
    assert.equal(accept(result, ids[1]!).text, 'manual\ncontext\nOTHER\n');
    const projected = consistent(result).hunks[0]!;
    assert.equal(projected.before, 'manual\n'); assert.equal(projected.after, 'manual\n');
  }
});

test('unrelated manual edits survive Undo of an untouched accepted change', () => {
  const {tracked, ids} = fixture('intro\nold\ntail\n', [entry(2, 'old', 'new', 'accepted')]);
  const result = rebaseTrackedReview(tracked, 'manual intro\nnew\nmanual tail\n');
  assert.equal(result.entries[0]!.undoBlocked, undefined);
  assert.equal(undo(result, ids[0]!).text, 'manual intro\nold\nmanual tail\n');
});

test('pending insertion anchors reject simultaneous manual insertion at the same position', () => {
  const {tracked, ids} = fixture('head\ntail\n', [entry(2, null, 'proposed')]);
  const result = rebaseTrackedReview(tracked, 'head\nmanual\ntail\n');
  assert.ok(result.entries[0]!.conflict); assert.throws(() => accept(result, ids[0]!), /original changed|ambiguous/);
  const shifted = rebaseTrackedReview(tracked, 'new head\ntail\n');
  assert.equal(shifted.entries[0]!.conflict, undefined);
  assert.equal(accept(shifted, ids[0]!).text, 'new head\nproposed\ntail\n');
});

test('a manual deletion across multiple pending blocks produces disjoint conflict ranges', () => {
  const {tracked, ids} = fixture('a\nfirst\nbetween\nsecond\nz\n', [entry(2, 'first', 'FIRST'), entry(4, 'second', 'SECOND')]);
  const result = rebaseTrackedReview(tracked, 'a\nreplacement\nz\n');
  assert.ok(result.entries.every(item => item.conflict));
  assert.ok(result.entries[0]!.end <= result.entries[1]!.start);
  consistent(result);
  const ignored = transitionTrackedReview(result, Object.fromEntries(ids.map(id => [id, 'ignored'])));
  assert.equal(ignored.text, result.text);
});

test('repeated lines with ambiguous surviving identity do not acquire approval authority', () => {
  const {tracked, ids} = fixture('same\nsame\ntail\n', [entry(2, 'same', 'changed')]);
  const result = rebaseTrackedReview(tracked, 'same\ntail\n');
  assert.ok(result.entries[0]!.conflict);
  assert.throws(() => accept(result, ids[0]!), /ambiguous|original changed/);
});

test('CRLF, UTF-8 BOM, Unicode and a nonterminated ending are preserved exactly', () => {
  const {tracked, ids} = fixture('\uFEFF머리\r\nold😀\r\n끝', [entry(2, 'old', 'new')]);
  const result = rebaseTrackedReview(tracked, '\uFEFF수정된 머리\r\n추가\r\nold😀\r\n끝');
  assert.equal(result.entries[0]!.conflict, undefined);
  assert.equal(accept(result, ids[0]!).text, '\uFEFF수정된 머리\r\n추가\r\nnew😀\r\n끝');
  assert.throws(() => rebaseTrackedReview(result, result.text.slice(1)), /BOM/);
  consistent(result);
});

test('accepted nonterminated EOF additions own their separator for Undo and display once', () => {
  const {tracked, ids} = fixture('old', [entry(2, null, 'added', 'accepted')]);
  assert.equal(tracked.text, 'old\nadded');
  const projection = consistent(tracked);
  assert.equal(projection.hunks[0]!.before, 'added'); assert.equal(projection.hunks[0]!.oldStart, 2);
  assert.equal(undo(tracked, ids[0]!).text, 'old');
});

test('an EOF append cannot reuse its separator after the last newline changes', () => {
  for (const prefix of ['', '\uFEFF']) {
    for (const [old, saved] of [['first\n', 'first'], ['first\r\n', 'first'], ['first', 'first\n'],
      ['first', 'first\r\n'], ['first', '']] as const) {
      const {tracked, ids} = fixture(prefix + old, [entry(2, null, 'add')]);
      const result = rebaseTrackedReview(tracked, prefix + saved);
      assert.ok(result.entries[0]!.conflict);
      assert.throws(() => accept(result, ids[0]!), /original changed|ambiguous/);
      assert.equal(transitionTrackedReview(result, {[ids[0]!]: 'ignored'}).text, prefix + saved);
    }
  }
  const {tracked, ids} = fixture('first', [entry(2, null, 'add')]);
  assert.equal(accept(rebaseTrackedReview(tracked, 'edited'), ids[0]!).text, 'edited\nadd');
});

test('removing a final separator blocks Undo of the removed row without blocking other decisions', () => {
  const {tracked, ids} = fixture('head\r\nfirst\r\nremoved', [entry(1, 'head', 'HEAD'), entry(3, 'removed', null, 'accepted')]);
  const result = rebaseTrackedReview(tracked, 'head\r\nfirst');
  assert.ok(result.entries[1]!.undoBlocked);
  assert.throws(() => undo(result, ids[1]!), /Undo/);
  assert.equal(accept(result, ids[0]!).text, 'HEAD\r\nfirst');
});

test('empty-source insertion conflicts if the user fills the source first', () => {
  const {tracked, ids} = fixture('', [entry(1, null, '')]);
  const result = rebaseTrackedReview(tracked, 'manual');
  assert.ok(result.entries[0]!.conflict); assert.throws(() => accept(result, ids[0]!), /original changed|ambiguous/);
});

test('edited pending proposals retain external context and can be accepted in one transition', () => {
  const {tracked, request, resolved, ids} = fixture('intro\nold\ntail\n', [entry(2, 'old', 'new')]);
  const rebased = rebaseTrackedReview(tracked, 'manual intro\nold\ntail\n');
  const next = resolveRequest({...request, request: [entry(2, 'old', 'edited', 'accepted')]}, '', resolved.baseline);
  const updated = reconfigureTrackedReview(rebased, next.file, next.decisions, {[next.hunks[0]!.id]: ids[0]!});
  assert.equal(updated.text, 'manual intro\nedited\ntail\n');
  assert.equal(updated.entries[0]!.decision, 'accepted');
  assert.equal(undo(updated, next.hunks[0]!.id).text, 'manual intro\nold\ntail\n');
});

test('removing a noop pending proposal leaves the current original and other decisions intact', () => {
  const {tracked, request, resolved} = fixture('intro\nold\nother\ntail\n', [entry(2, 'old', 'new'), entry(3, 'other', 'OTHER', 'accepted')]);
  const rebased = rebaseTrackedReview(tracked, 'manual\nold\nOTHER\ntail\n');
  const next = resolveRequest({...request, request: [request.request[1]!]}, '', resolved.baseline);
  const updated = reconfigureTrackedReview(rebased, next.file, next.decisions);
  assert.equal(updated.text, rebased.text); assert.equal(updated.entries.length, 1);
  assert.equal(updated.entries[0]!.decision, 'accepted'); consistent(updated);
});

test('proposal edits cannot erase conflicts or mutate resolved history', () => {
  const {tracked, request, resolved, ids} = fixture('old\n', [entry(1, 'old', 'new')]);
  const next = resolveRequest({...request, request: [entry(1, 'old', 'edited')]}, '', resolved.baseline);
  const mapping = {[next.hunks[0]!.id]: ids[0]!};
  assert.throws(() => reconfigureTrackedReview(rebaseTrackedReview(tracked, 'manual\n'), next.file, next.decisions, mapping), /pending original/);
  assert.throws(() => reconfigureTrackedReview(accept(tracked, ids[0]!), next.file, next.decisions, mapping), /pending original/);
  const empty = resolveRequest({...request, request: []}, '', resolved.baseline);
  assert.throws(() => reconfigureTrackedReview(rebaseTrackedReview(tracked, 'manual\n'), empty.file, empty.decisions), /conflicting/);
});

test('multiple same-anchor insertions preserve array order through independent decisions', () => {
  const {tracked, ids} = fixture('head\ntail\n', [entry(2, null, 'first'), entry(2, null, 'second'), entry(2, 'tail', 'TAIL')]);
  const rebased = rebaseTrackedReview(tracked, 'manual head\ntail\n');
  let result = accept(rebased, ids[1]!); assert.equal(result.text, 'manual head\nsecond\ntail\n');
  result = accept(result, ids[0]!); assert.equal(result.text, 'manual head\nfirst\nsecond\ntail\n');
  result = accept(result, ids[2]!); assert.equal(result.text, 'manual head\nfirst\nsecond\nTAIL\n');
  result = undo(result, ids[0]!); assert.equal(result.text, 'manual head\nsecond\nTAIL\n'); consistent(result);
});

test('repeated rebases compose and closed reviews still show the saved current source', () => {
  const {tracked, ids} = fixture('head\nold\ntail\n', [entry(2, 'old', 'new')]);
  const first = rebaseTrackedReview(tracked, 'one\nhead\nold\ntail\n');
  const second = rebaseTrackedReview(first, 'one\nhead\nold\ntail\ntwo\n');
  const accepted = accept(second, ids[0]!);
  const closed = rebaseTrackedReview(accepted, 'one\nhead\nmanual\ntail\ntwo\n');
  assert.equal(closed.entries[0]!.decision, 'accepted'); assert.ok(closed.entries[0]!.undoBlocked);
  consistent(closed);
});

test('tracking validates persisted ranges, text limits, stale decisions and bounded diff work', () => {
  const {tracked} = fixture('old\n', [entry(1, 'old', 'new')]);
  for (const text of ['\0', '\ud800', 'x'.repeat(5 * 1024 * 1024 + 1)]) assert.throws(() => rebaseTrackedReview(tracked, text), /UTF-8|limit/);
  assert.throws(() => rebaseTrackedReview(tracked, 'different\n', 0), /timed out/);
  assert.throws(() => validateTrackedReview({...tracked, text: 'different\n'}), /matches|match/);
  assert.throws(() => validateTrackedReview({...tracked, entries: [{...tracked.entries[0], start: -1}]}), /ranges/);
  assert.throws(() => transitionTrackedReview(tracked, {unknown: 'accepted'}), /Unknown/);
  const accepted = accept(tracked, tracked.entries[0]!.hunk.id);
  assert.throws(() => transitionTrackedReview(accepted, {[accepted.entries[0]!.hunk.id]: 'ignored'}), /Undo/);
});

test('bounded gray-edit scenarios never overwrite manual context when one pending block is accepted', () => {
  for (let scenario = 0; scenario < 80; scenario++) {
    const rows = Array.from({length: 24}, (_,index) => 'row-' + index + '-original');
    const lines = [4, 9, 15, 21];
    const {tracked, ids} = fixture(rows.join('\n') + '\n', lines.map((line, index) => entry(line, rows[line - 1]!, 'proposal-' + index,
      index === 0 && scenario % 2 ? 'accepted' : index === 1 && scenario % 3 ? 'ignored' : 'pending')));
    let current = tracked.text.split('\n'); current.pop();
    current[0] = 'manual-header-' + scenario;
    current.splice(1, 0, 'manual-added-' + scenario);
    current[current.indexOf('row-11-original')] = 'manual-middle-' + scenario;
    current.splice(current.indexOf('row-22-original'), 1);
    const text = current.join('\n') + '\n';
    const rebased = rebaseTrackedReview(tracked, text);
    assert.ok(rebased.entries.every(item => !item.conflict && !item.undoBlocked));
    const accepted = accept(rebased, ids[2]!);
    assert.equal(accepted.text, text.replace('row-14-original\n', 'proposal-2\n'));
    assert.equal(undo(accepted, ids[2]!).text, text);
    consistent(accepted);
  }
});

test('all decision subsets agree with immutable rendering before external edits', () => {
  const baseline = 'first\nsecond\nthird';
  const proposals = [entry(1, null, 'head'), entry(1, 'first', 'FIRST'), entry(2, 'second', null), entry(4, null, 'tail')];
  const initial = fixture(baseline, proposals);
  for (let mask = 0; mask < 16; mask++) {
    const changes = Object.fromEntries(initial.ids.map((id, index) => [id, mask & (1 << index) ? 'accepted' as const : 'ignored' as const]));
    const result = transitionTrackedReview(initial.tracked, changes);
    assert.equal(result.text, renderAccepted(baseline, initial.resolved.hunks, changes));
    consistent(result);
    const restored = transitionTrackedReview(result, Object.fromEntries(initial.ids.map(id => [id, 'pending' as const])));
    assert.equal(restored.text, baseline);
  }
});

test('a large review maps many gray edits without scanning the whole source for every block', () => {
  const rows = Array.from({length: 3000}, (_, index) => 'Unique source row ' + index + '.');
  const requests = Array.from({length: 1000}, (_, index) => entry(index * 3 + 2, rows[index * 3 + 1]!, 'Proposed row ' + index + '.'));
  const {tracked, ids} = fixture(rows.join('\n') + '\n', requests);
  const current = rows.map((line, index) => index % 6 === 0 ? 'Manual context ' + index + '.' : line);
  current.unshift('Manual introduction.');
  const saved = current.join('\n') + '\n', rebased = rebaseTrackedReview(tracked, saved, 2000);
  const projection = consistent(rebased);
  assert.equal(projection.hunks.length, 1000);
  projection.hunks.forEach((hunk, index) => {
    assert.equal(hunk.oldStart, index * 3 + 3);
    assert.equal(hunk.conflict, undefined);
    assert.equal(hunk.before, rows[index * 3 + 1] + '\n');
  });
  assert.equal(accept(rebased, ids[499]!).text, saved.replace(rows[1498]! + '\n', 'Proposed row 499.\n'));
});


test('refreshing a pending original keeps the displayed proposal, current source and other decisions', () => {
  const baseline = '\uFEFFIntro\r\noriginal = old;\r\nContext\r\nsecond old\r\nContext two\r\naccepted old';
  const {tracked, request, ids} = fixture(baseline, [
    {...entry(2, 'old', 'new'), reason: 'Keep this reason.'},
    entry(4, 'second old', 'second proposal'),
    entry(6, 'accepted old', 'accepted result', 'accepted')
  ]);
  const source = '\uFEFFIntro\r\nmanual original = edited;\r\nContext\r\nsecond manual\r\nManual context two\r\naccepted result';
  const conflicted = rebaseTrackedReview(tracked, source);
  const raw = JSON.stringify(request, null, 2).replace(/\n/g, '\r\n');
  const result = refreshPendingOriginal(raw, baseline, conflicted, ids[0]!);
  const saved = parseRequestDocument(result.text);
  assert.equal(result.tracking.text, source);
  assert.equal(result.baseline, baseline.replace('original = old;', 'manual original = edited;'));
  assert.deepEqual(saved.request[0], {...entry(2, 'manual original = edited;', 'original = new;'), reason: 'Keep this reason.'});
  assert.deepEqual(saved.request.slice(1), request.request.slice(1));
  assert.ok(!/[^\r]\n/.test(result.text), 'The request keeps its CRLF layout.');
  assert.equal(result.tracking.entries[0]!.conflict, undefined);
  assert.equal(result.tracking.entries[1]!.conflict, conflicted.entries[1]!.conflict);
  assert.equal(result.tracking.entries[2]!.decision, 'accepted');
  const accepted = accept(result.tracking, result.tracking.entries[0]!.hunk.id);
  assert.equal(accepted.text, source.replace('manual original = edited;', 'original = new;'));
  const reverted = undo(accepted, result.tracking.entries[0]!.hunk.id);
  assert.equal(reverted.text, source, 'Undo restores the manually updated original.');
  assert.equal(undo(reverted, result.tracking.entries[2]!.hunk.id).text, source.replace('accepted result', 'accepted old'));
});

test('refresh can expand a precisely located original block and shifts the later stored line numbers', () => {
  const baseline = 'intro\nold\nseparator\nother\n';
  const {tracked, request, ids} = fixture(baseline, [entry(4, 'other', 'OTHER', 'accepted'), entry(2, 'old', 'proposal')]);
  const source = 'intro\nmanual one\nmanual two\nseparator\nOTHER\n';
  const result = refreshPendingOriginal(JSON.stringify(request), baseline, rebaseTrackedReview(tracked, source), ids[0]!);
  assert.deepEqual(parseRequestDocument(result.text).request, [
    entry(5, 'other', 'OTHER', 'accepted'), entry(2, 'manual one\nmanual two', 'proposal')
  ]);
  assert.equal(accept(result.tracking, result.tracking.entries[0]!.hunk.id).text, 'intro\nproposal\nseparator\nOTHER\n');
});

test('refresh removes a proposal already present in the source without accepting it', () => {
  const baseline = 'intro\nold\nseparator\nother\n';
  const {tracked, request, ids} = fixture(baseline, [entry(4, 'other', 'OTHER', 'ignored'), entry(2, 'old', 'proposal')]);
  const source = 'intro\nproposal\nseparator\nother\n';
  const result = refreshPendingOriginal(JSON.stringify(request), baseline, rebaseTrackedReview(tracked, source), ids[0]!);
  assert.deepEqual(parseRequestDocument(result.text).request, [request.request[0]]);
  assert.equal(result.tracking.text, source);
  assert.equal(result.tracking.entries[0]!.decision, 'ignored');
});

test('refresh keeps a deletion and rejects an ambiguous or cross-block source edit', () => {
  const baseline = 'head\nfirst\nsecond\ntail\n';
  const {tracked, request, ids} = fixture(baseline, [entry(2, 'first', null), entry(3, 'second', 'SECOND')]);
  const before = 'head\nfirst manual\nsecond\ntail\n';
  const updated = refreshPendingOriginal(JSON.stringify(request), baseline, rebaseTrackedReview(tracked, before), ids[0]!);
  assert.deepEqual(parseRequestDocument(updated.text).request[0], entry(2, 'first manual', null));
  assert.equal(accept(updated.tracking, updated.tracking.entries[0]!.hunk.id).text, 'head\nsecond\ntail\n');
  const crossed = rebaseTrackedReview(tracked, 'head\ncombined\ntail\n');
  for (const id of ids) assert.throws(() => refreshPendingOriginal(JSON.stringify(request), baseline, crossed, id), /cannot be located safely/);

  const repeated = 'same\nsame\ntail\n';
  const ambiguous = fixture(repeated, [entry(1, 'same', 'new')]);
  const conflicting = rebaseTrackedReview(ambiguous.tracked, 'same\ntail\n');
  assert.throws(() => refreshPendingOriginal(JSON.stringify(ambiguous.request), repeated, conflicting, ambiguous.ids[0]!), /cannot be located safely/);
});

test('file refresh batches unsorted edits, adjacent removals, line shifts and anchored insertions', () => {
  const baseline = '\uFEFFintro\r\nA\r\none\r\nB\r\ntwo\r\nC\r\nthree\r\nD\r\nfour\r\nE\r\nend';
  const {tracked, request} = fixture(baseline, [
    entry(4, 'B', 'B done'), entry(6, 'C', 'C done'),
    {...entry(10, 'E', 'new E', 'ignored'), reason: 'Kept as written.'},
    entry(8, 'D', null), entry(2, null, 'insert'), entry(2, 'A', 'NEW A'),
    entry(7, 'three', 'changed\nthree', 'accepted')
  ]);
  const source = '\uFEFFintro\r\nfirst\r\nsecond\r\none\r\nB done\r\ntwo\r\nC done\r\nchanged\r\nthree\r\nmanual D\r\nfour\r\nE\r\nend';
  const raw = '\uFEFF' + JSON.stringify(request, null, 2).replace(/\n/g, '\r\n').replace('Kept', '\\u004bept');
  const current = rebaseTrackedReview(tracked, source);
  current.entries.find(item => item.hunk.oldStart === 8)!.editedInReview = true;
  const result = refreshPendingOriginal(raw, baseline, current);
  assert.equal(result.skipped, 0);
  assert.equal(result.baseline, source.replace('changed\r\nthree', 'three'));
  assert.equal(result.tracking.text, source);
  assert.ok(result.text.startsWith('\uFEFF'));
  assert.ok(result.text.includes('\\u004bept'));
  assert.ok(!/[^\r]\n/.test(result.text));
  assert.deepEqual(parseRequestDocument(result.text).request, [
    {...request.request[2]!, line: 11}, entry(9, 'manual D', null), entry(2, null, 'insert'),
    entry(2, 'first\nsecond', 'NEW A'), entry(8, 'three', 'changed\nthree', 'accepted')
  ]);
  const deletion = result.tracking.entries.find(item => item.hunk.oldStart === 9)!;
  assert.ok(deletion.editedInReview);
  assert.equal(undo(accept(result.tracking, deletion.hunk.id), deletion.hunk.id).text, source);
  consistent(result.tracking);
});

test('file refresh keeps crossed ranges in conflict while refreshing safe blocks', () => {
  const baseline = 'first\nsecond\nseparator\nthird\n';
  const {tracked, request} = fixture(baseline, [
    entry(1, 'first', 'FIRST'), entry(2, 'second', 'SECOND'), entry(4, 'third', 'THIRD')
  ]);
  const source = 'merged\nseparator\nmanual third\n';
  const current = rebaseTrackedReview(tracked, source);
  const result = refreshPendingOriginal(JSON.stringify(request), baseline, current);
  assert.equal(result.skipped, 2);
  assert.deepEqual(parseRequestDocument(result.text).request, [
    ...request.request.slice(0, 2), entry(4, 'manual third', 'THIRD')
  ]);
  assert.deepEqual(result.tracking.entries.map(item => !!item.conflict), [true, true, false]);
  assert.equal(result.tracking.text, source);
  const again = refreshPendingOriginal(result.text, result.baseline, result.tracking);
  assert.equal(again.skipped, 2);
  assert.equal(again.tracking, result.tracking);
});

test('file refresh keeps all tags when a multiline original becomes one line', () => {
  const baseline = 'a\nb\nkeep\nc\n';
  const {tracked, request} = fixture(baseline, [
    {...entry(1, 'a\nb', 'new'), tags: ['move-1', 'add']}, entry(4, 'c', 'C')
  ]);
  const current = rebaseTrackedReview(tracked, 'ab\nkeep\nmanual\n');
  const result = refreshPendingOriginal(JSON.stringify(request), baseline, current);
  assert.equal(result.skipped, 1);
  assert.deepEqual(parseRequestDocument(result.text).request, [request.request[0], entry(4, 'manual', 'C')]);
  assert.deepEqual(result.tracking.entries.map(e => !!e.conflict), [true, false]);
});

test('file refresh can drop every already-applied proposal and keep a valid empty request', () => {
  const {tracked, request} = fixture('a\nkeep\nb\n', [entry(1, 'a', 'A'), entry(3, 'b', 'B')]);
  const result = refreshPendingOriginal(JSON.stringify(request), tracked.text, rebaseTrackedReview(tracked, 'A\nkeep\nB\n'));
  assert.deepEqual(parseRequestDocument(result.text).request, []);
  assert.equal(result.tracking.entries.length, 0);
  assert.equal(result.baseline, 'A\nkeep\nB\n');
});

test('refresh can clear a sticky conflict when the original bytes were restored', () => {
  const baseline = 'head\nold\ntail\n';
  const {tracked, request, ids} = fixture(baseline, [entry(2, 'old', 'proposal')]);
  const raw = JSON.stringify(request);
  assert.equal(refreshPendingOriginal(raw, baseline, tracked, ids[0]!).tracking, tracked);
  const conflicting = rebaseTrackedReview(tracked, 'head\nchanged\ntail\n');
  const restored = rebaseTrackedReview(conflicting, baseline);
  assert.ok(restored.entries[0]!.conflict);
  const result = refreshPendingOriginal(raw, baseline, restored, ids[0]!);
  assert.equal(result.text, raw);
  assert.equal(result.baseline, baseline);
  assert.equal(result.tracking.text, baseline);
  assert.equal(result.tracking.entries[0]!.conflict, undefined);
});
