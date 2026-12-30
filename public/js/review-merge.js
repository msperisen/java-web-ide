// An AI review's findings (the MR window's AI Review): their ids, a new review set against the
// last one, and how a finding is copied. No imports: the tests load it.

/** A finding's id, as shown and as the AI knows it: F3. */
export const findingId = (x) => `F${x.n}`;

/**
 * Gives every finding of a review a number (`n`), kept for good: the ones it has stay, the
 * others get the next free one, in their order (the first review: the most severe first).
 * `next` is where the count goes on, so a number is never used again. Reviews from before
 * there were ids get theirs here. Changes and returns the review.
 */
export function numberFindings(r) {
  if (!r) return r;
  const all = [...(r.findings || []), ...(r.fixed || []), ...(r.unaccounted || [])];
  let next = Math.max(r.next || 1, ...all.map((x) => (x.n || 0) + 1));
  for (const x of all) x.n ||= next++;
  r.next = next;
  return r;
}

/**
 * A new review's answer, set against the last review: findings the AI says are still there
 * (`previous`: the last one's id, F1…) keep their id and their marks (dismissed, posted) and
 * are 'still'; the others are 'new', with new ids. The last one's findings in `fixed` are
 * fixed; any it did not account for are listed as not mentioned again.
 */
export function mergeReview(prev, v, meta) {
  numberFindings(prev);
  const idOf = (s) => String(s).trim().toUpperCase();
  const old = new Map((prev?.findings || []).map((x) => [findingId(x), x]));
  const used = new Set();
  const findings = (v.findings || []).map((f) => {
    const id = f.previous != null ? idOf(f.previous) : null;
    const o = id && old.get(id);
    const { previous, n, ...rest } = f; // the numbers are ours, whatever the AI wrote
    if (!prev) return rest;
    if (!o) return { ...rest, since: 'new' };
    // two findings for one earlier one: the first keeps its id
    const same = used.has(id) ? {} : { n: o.n };
    used.add(id);
    return { ...rest, ...same, since: 'still', ...(o.dismissed ? { dismissed: true } : {}), ...(o.posted ? { posted: true } : {}) };
  });
  const fixedIds = new Set((Array.isArray(v.fixed) ? v.fixed : []).map(idOf).filter((id) => old.has(id) && !used.has(id)));
  const strip = ({ since, ...x }) => x;
  return numberFindings({
    summary: v.summary || '', verdict: v.verdict || null, findings, ...meta, next: prev?.next || 1,
    ...(prev ? {
      compared: { at: prev.at || null, head: prev.head || null },
      fixed: [...fixedIds].map((id) => strip(old.get(id))),
      unaccounted: [...old.keys()].filter((id) => !used.has(id) && !fixedIds.has(id)).map((id) => strip(old.get(id))),
    } : {}),
  });
}

/** Where a finding is: src/App.java:42-44, or ''. */
export function findingPlace(x) {
  return x.file ? `${x.file}${x.line ? `:${x.line}${x.endLine && x.endLine !== x.line ? '-' + x.endLine : ''}` : ''}` : '';
}
/** To name a finding elsewhere: F3 src/App.java:42. */
export function findingReference(x) { return [findingId(x), findingPlace(x)].filter(Boolean).join(' '); }
/** All of a finding as Markdown. */
export function findingMarkdown(x, severity) {
  const place = findingPlace(x);
  return [
    `**${findingId(x)} · ${severity || x.severity}: ${x.title || '(untitled)'}**${place ? `\n\`${place}\`` : ''}`,
    x.body || '',
    x.suggestion ? `\`\`\`${x.file?.split('.').pop() || ''}\n${x.suggestion}\n\`\`\`` : '',
  ].filter(Boolean).join('\n\n');
}
