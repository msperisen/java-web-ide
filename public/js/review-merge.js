// Comparing an AI review with the last one (the MR window's AI Review). No imports: the tests load it.

/**
 * A new review's answer, set against the last review: findings the AI says are still there
 * (`previous`: the last one's id, p1…) keep their marks (dismissed, posted) and are 'still';
 * the others are 'new'. The last one's findings in `fixed` are fixed; any it did not account
 * for are listed as not mentioned again.
 */
export function mergeReview(prev, v, meta) {
  const old = new Map((prev?.findings || []).map((x, i) => [`p${i + 1}`, x]));
  const used = new Set();
  const findings = (v.findings || []).map((f) => {
    const id = f.previous != null ? String(f.previous) : null;
    const o = id && old.get(id);
    const { previous, ...rest } = f;
    if (!prev) return rest;
    if (!o) return { ...rest, since: 'new' };
    used.add(id);
    return { ...rest, since: 'still', ...(o.dismissed ? { dismissed: true } : {}), ...(o.posted ? { posted: true } : {}) };
  });
  const fixedIds = new Set((Array.isArray(v.fixed) ? v.fixed : []).map(String).filter((id) => old.has(id) && !used.has(id)));
  const strip = ({ since, ...x }) => x;
  return {
    summary: v.summary || '', verdict: v.verdict || null, findings, ...meta,
    ...(prev ? {
      compared: { at: prev.at || null, head: prev.head || null },
      fixed: [...fixedIds].map((id) => strip(old.get(id))),
      unaccounted: [...old.keys()].filter((id) => !used.has(id) && !fixedIds.has(id)).map((id) => strip(old.get(id))),
    } : {}),
  };
}
